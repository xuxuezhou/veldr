// Git hunk-by-hunk review task with persistent SQLite caching, in-flight
// coalescing by composite key, epoch fencing against pre-clear write-back,
// binary/oversized hunk rejection, and structured hunkId output mapping.
//
// A hunk's cache identity is its file's path and its normalized changed
// lines (contentHash, web/src/plugins/ai/hunks.ts): the same change keeps
// its explanation when it is staged or its lines move, and gets a new one
// in another file. Its surroundings (contextBefore/After) go into the
// prompt only; neither they nor the diff's mode are part of the key.
//
// An explanation names the model that wrote it: the one the provider
// reported (an agent on its own default model names it only then), else
// the one the purpose chose. The cache key keeps the purpose's choice.
import { createHash } from 'node:crypto';
import { Fail } from '#kernel/fail.ts';
import {
  MAX_REVIEW_HUNK_BYTES,
  MAX_REVIEW_HUNK_LINES,
  type ClearCacheRequest,
  type ReviewItemResult,
  type ReviewRunRequest,
  type ReviewRunResponse,
} from '../protocol.ts';
import { buildReviewPrompt, PROMPT_VERSION, stripThinkingBlocks } from '../prompts.ts';
import type { ReviewExecContext } from '../routes.ts';
import type { AiPersistence, ReviewCacheEntry } from '../store.ts';

const REVIEW_JSON_SCHEMA = {
  name: 'git_hunk_review',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['hunkId', 'summary'],
          properties: {
            hunkId: { type: 'string' },
            summary: { type: 'string' },
          },
        },
      },
    },
  },
};

/** Max uncached hunks sent in one LLM prompt batch to keep outputs crisp and
 * stay within token budgets. */
const MAX_HUNKS_PER_LLM_BATCH = 12;

/** The version of the hunk identity rule (hunks.ts) the cache key follows. */
export const REVIEW_HASH_VERSION = 2;

export function computeReviewCacheKey(o: {
  machine: string;
  repo: string;
  path: string;
  hunkDigest: string;
  language: string;
  provider: string;
  model: string;
  promptVersion: string;
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify([o.machine, o.repo, o.path, o.hunkDigest, o.language, o.provider, o.model, o.promptVersion, REVIEW_HASH_VERSION]),
    )
    .digest('hex');
}

interface EpochSnapshot {
  global: number;
  machine: number;
  repo: number;
  file: number;
  hunk: number;
}

/** A hunk's explanation and the model that wrote it. */
interface Explained {
  summary: string;
  model: string;
}

interface InFlightEntry {
  promise: Promise<Explained>;
  machine: string;
  repo: string;
  path: string;
  hunkDigest: string;
}

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** Scans text for balanced top-level JSON object/array slices while respecting
 * JSON string escapes (so embedded code fences or trailing prose braces do not
 * break extraction from ACP / local / compatible providers). */
function balancedJsonCandidates(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') continue;
    const stack: string[] = [ch === '{' ? '}' : ']'];
    let inString = false;
    let escaped = false;
    for (let j = i + 1; j < text.length; j++) {
      const c = text[j]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === '{') {
        stack.push('}');
      } else if (c === '[') {
        stack.push(']');
      } else if (c === '}' || c === ']') {
        if (stack.at(-1) !== c) break;
        stack.pop();
        if (stack.length === 0) {
          out.push(text.slice(i, j + 1));
          i = j;
          break;
        }
      }
    }
  }
  return out;
}

/** Parses structured {"items":[{"hunkId","summary"}]} from model output,
 * tolerating BOMs, reasoning blocks (<think>...</think>), outer and multiple
 * markdown code fences (backtick or tilde, even with nested backticks inside
 * summary strings), surrounding prose with braces, and bare array or
 * single-item JSON fallbacks from ACP/compatible/local models. */
export function parseReviewOutput(raw: string): Map<string, string> {
  const cleaned = stripThinkingBlocks(raw.replace(/^\uFEFF/, ''));
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (s: string) => {
    const trimmed = s.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      candidates.push(trimmed);
    }
  };

  add(cleaned);
  // Unwrap a single outer fence first so inner code blocks in summaries stay intact.
  const outerFence = /^\s*(```|~~~)(?:json[c5]?|js|javascript)?[ \t]*\r?\n([\s\S]*?)\r?\n\1\s*$/i.exec(cleaned);
  if (outerFence?.[2]) add(outerFence[2]);
  for (const m of cleaned.matchAll(/(```|~~~)(?:json[c5]?|js|javascript)?[ \t]*\r?\n?([\s\S]*?)\1/gi)) {
    if (m[2]) add(m[2]);
  }
  for (const slice of balancedJsonCandidates(cleaned)) {
    add(slice);
  }
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) add(cleaned.slice(firstBrace, lastBrace + 1));
  const firstBracket = cleaned.indexOf('[');
  const lastBracket = cleaned.lastIndexOf(']');
  if (firstBracket >= 0 && lastBracket > firstBracket) add(cleaned.slice(firstBracket, lastBracket + 1));

  for (const text of candidates) {
    try {
      const parsed = JSON.parse(text) as
        | { items?: Array<{ hunkId?: unknown; summary?: unknown }>; hunkId?: unknown; summary?: unknown }
        | Array<{ hunkId?: unknown; summary?: unknown }>;
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray(parsed.items)
          ? parsed.items
          : parsed && typeof parsed === 'object' && typeof parsed.hunkId === 'string' && typeof parsed.summary === 'string'
            ? [parsed]
            : undefined;
      if (!list) continue;
      const out = new Map<string, string>();
      for (const item of list) {
        if (typeof item?.hunkId === 'string' && typeof item?.summary === 'string' && item.summary.trim()) {
          out.set(item.hunkId, item.summary.trim());
        }
      }
      if (out.size > 0) return out;
    } catch {
      // Try next candidate
    }
  }
  return new Map();
}

export class ReviewService {
  private readonly store: AiPersistence;
  private readonly now: () => number;
  private readonly maxOutputTokens: number;

  /** In-flight hunk computations keyed by composite cacheKey for coalescing. */
  private readonly inFlight = new Map<string, InFlightEntry>();

  /** Monotonic clear epochs preventing pre-clear in-flight requests from
   * writing stale results back into SQLite after a user clears cache. */
  private globalEpoch = 0;
  private readonly machineEpoch = new Map<string, number>();
  private readonly repoEpoch = new Map<string, number>();
  private readonly fileEpoch = new Map<string, number>();
  private readonly hunkEpoch = new Map<string, number>();

  constructor(store: AiPersistence, o: { now?: () => number; maxOutputTokens?: number } = {}) {
    this.store = store;
    this.now = o.now ?? Date.now;
    this.maxOutputTokens = o.maxOutputTokens ?? 2048;
  }

  onCacheCleared(req: Pick<ClearCacheRequest, 'scope' | 'machine' | 'repo' | 'path' | 'hunkDigest'>): void {
    const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
    if (req.scope === 'all') {
      this.globalEpoch++;
    } else if (req.scope === 'machine' && req.machine) {
      bump(this.machineEpoch, req.machine);
    } else if (req.scope === 'repo' && req.machine && req.repo) {
      bump(this.repoEpoch, `${req.machine}\0${req.repo}`);
    } else if (req.scope === 'file' && req.machine && req.repo && req.path) {
      bump(this.fileEpoch, `${req.machine}\0${req.repo}\0${req.path}`);
    } else if (req.scope === 'hunk' && req.machine && req.repo && req.path && req.hunkDigest) {
      bump(this.hunkEpoch, `${req.machine}\0${req.repo}\0${req.path}\0${req.hunkDigest}`);
    }
    // Detach matching pre-clear in-flight promises so a post-clear regenerate
    // request never coalesces onto a pre-clear computation.
    for (const [k, entry] of this.inFlight) {
      const match =
        req.scope === 'all' ||
        (req.scope === 'machine' && entry.machine === req.machine) ||
        (req.scope === 'repo' && entry.machine === req.machine && entry.repo === req.repo) ||
        (req.scope === 'file' && entry.machine === req.machine && entry.repo === req.repo && entry.path === req.path) ||
        (req.scope === 'hunk' &&
          entry.machine === req.machine &&
          entry.repo === req.repo &&
          entry.path === req.path &&
          entry.hunkDigest === req.hunkDigest);
      if (match) this.inFlight.delete(k);
    }
  }

  private snapshotEpoch(machine: string, repo: string, path: string, hunkDigest: string): EpochSnapshot {
    return {
      global: this.globalEpoch,
      machine: this.machineEpoch.get(machine) ?? 0,
      repo: this.repoEpoch.get(`${machine}\0${repo}`) ?? 0,
      file: this.fileEpoch.get(`${machine}\0${repo}\0${path}`) ?? 0,
      hunk: this.hunkEpoch.get(`${machine}\0${repo}\0${path}\0${hunkDigest}`) ?? 0,
    };
  }

  private wasClearedSince(snap: EpochSnapshot, machine: string, repo: string, path: string, hunkDigest: string): boolean {
    const cur = this.snapshotEpoch(machine, repo, path, hunkDigest);
    return (
      cur.global !== snap.global ||
      cur.machine !== snap.machine ||
      cur.repo !== snap.repo ||
      cur.file !== snap.file ||
      cur.hunk !== snap.hunk
    );
  }

  async run(req: ReviewRunRequest, exec: ReviewExecContext): Promise<ReviewRunResponse> {
    const started = this.now();
    const language = req.language ?? 'en';
    // A brief sentence is cached under its own prompt version, so a hunk's
    // sentence and its full explanation never stand in for each other.
    const promptVersion = req.brief ? PROMPT_VERSION.reviewBrief : PROMPT_VERSION.review;

    interface PlannedHunk {
      index: number;
      path: string;
      hunkId: string;
      contentHash: string;
      cacheKey: string;
      oldStart: number;
      oldLines: number;
      newStart: number;
      newLines: number;
      diffText: string;
      contextBefore?: string;
      contextAfter?: string;
      epoch: EpochSnapshot;
    }

    const results: ReviewItemResult[] = [];
    const candidates: PlannedHunk[] = [];

    for (const file of req.files) {
      if (file.binary || file.tooLarge) {
        const reason = file.binary ? 'binary' : 'too_large';
        if (file.hunks.length === 0) {
          results.push({ path: file.path, hunkId: 'file', contentHash: '', status: 'unavailable', reason });
        } else {
          for (const h of file.hunks) {
            results.push({ path: file.path, hunkId: h.hunkId, contentHash: h.contentHash, status: 'unavailable', reason });
          }
        }
        continue;
      }

      for (const h of file.hunks) {
        const idx = results.length;
        if (h.binary || h.tooLarge) {
          results.push({
            path: file.path,
            hunkId: h.hunkId,
            contentHash: h.contentHash,
            status: 'unavailable',
            reason: h.binary ? 'binary' : 'too_large',
          });
          continue;
        }
        const bytes = Buffer.byteLength(h.diffText, 'utf8');
        const diffLines = h.diffText === '' ? 0 : h.diffText.split('\n').length;
        const changedLines = Math.max(h.oldLines + h.newLines, diffLines);
        if (bytes > MAX_REVIEW_HUNK_BYTES || changedLines > MAX_REVIEW_HUNK_LINES) {
          results.push({
            path: file.path,
            hunkId: h.hunkId,
            contentHash: h.contentHash,
            status: 'unavailable',
            reason: 'too_large',
          });
          continue;
        }
        const cacheKey = computeReviewCacheKey({
          machine: req.machine,
          repo: req.repo,
          path: file.path,
          hunkDigest: h.contentHash,
          language,
          provider: exec.provider,
          model: exec.model,
          promptVersion,
        });
        results.push({ path: file.path, hunkId: h.hunkId, contentHash: h.contentHash, status: 'error', reason: 'not_found' });
        candidates.push({
          index: idx,
          path: file.path,
          hunkId: h.hunkId,
          contentHash: h.contentHash,
          cacheKey,
          oldStart: h.oldStart,
          oldLines: h.oldLines,
          newStart: h.newStart,
          newLines: h.newLines,
          diffText: h.diffText,
          contextBefore: h.contextBefore,
          contextAfter: h.contextAfter,
          epoch: this.snapshotEpoch(req.machine, req.repo, file.path, h.contentHash),
        });
      }
    }

    if (candidates.length === 0) {
      return {
        task: 'review',
        provider: exec.provider,
        model: exec.model,
        promptVersion,
        items: results,
        durationMs: Math.max(0, this.now() - started),
      };
    }

    // Step 1: Read cache hits first.
    const cachedMap = await this.store.getReviewBatch(
      candidates.map((c) => c.cacheKey),
      this.now(),
    );

    const misses: PlannedHunk[] = [];
    for (const c of candidates) {
      const hit = cachedMap[c.cacheKey];
      if (hit !== undefined) {
        results[c.index] = {
          path: c.path,
          hunkId: c.hunkId,
          contentHash: c.contentHash,
          status: 'cached',
          summary: hit.explanation,
          model: hit.model,
          createdAt: hit.createdAt,
        };
      } else if (req.cacheOnly) {
        results[c.index] = {
          path: c.path,
          hunkId: c.hunkId,
          contentHash: c.contentHash,
          status: 'unavailable',
          reason: 'cache_miss',
        };
      } else {
        misses.push(c);
      }
    }

    if (misses.length === 0 || req.cacheOnly) {
      return {
        task: 'review',
        provider: exec.provider,
        model: exec.model,
        promptVersion,
        items: results,
        durationMs: Math.max(0, this.now() - started),
      };
    }

    // Step 2: Coalesce against already in-flight keys, and deduplicate within
    // this request (identical hunks of one file, `~2` ids, share a key).
    const joinExisting: Array<{ item: PlannedHunk; promise: Promise<Explained> }> = [];
    const toCompute: PlannedHunk[] = [];
    const localResolvers = new Map<
      string,
      { promise: Promise<Explained>; resolve: (e: Explained) => void; reject: (e: unknown) => void }
    >();
    const firstOfKey = new Map<string, PlannedHunk>();
    const duplicates: Array<{ item: PlannedHunk; of: PlannedHunk }> = [];

    for (const item of misses) {
      const first = firstOfKey.get(item.cacheKey);
      if (first) {
        duplicates.push({ item, of: first });
        continue;
      }
      firstOfKey.set(item.cacheKey, item);
      const existing = this.inFlight.get(item.cacheKey);
      if (existing) {
        joinExisting.push({ item, promise: existing.promise });
        continue;
      }
      let resolve!: (e: Explained) => void;
      let reject!: (e: unknown) => void;
      const p = new Promise<Explained>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      // Prevent unhandled rejection if caller aborts before awaiting p.
      p.catch(() => {});
      // Do not publish into inFlight if a clear already invalidated this item's
      // epoch while awaiting cache lookup; post-clear callers must run fresh.
      if (!this.wasClearedSince(item.epoch, req.machine, req.repo, item.path, item.contentHash)) {
        this.inFlight.set(item.cacheKey, {
          promise: p,
          machine: req.machine,
          repo: req.repo,
          path: item.path,
          hunkDigest: item.contentHash,
        });
      }
      localResolvers.set(item.cacheKey, { promise: p, resolve, reject });
      toCompute.push(item);
    }

    const releaseInFlight = (key: string, ownPromise: Promise<Explained>) => {
      if (this.inFlight.get(key)?.promise === ownPromise) {
        this.inFlight.delete(key);
      }
    };

    const fileManifest = req.files.length > 1 ? req.files.map((f) => f.path).join('\n') : undefined;
    /** The model the provider reported last (the response's model). */
    let reportedModel = exec.model;

    try {
      // Step 3: Batch uncached hunks into structured LLM prompts.
      for (let off = 0; off < toCompute.length; off += MAX_HUNKS_PER_LLM_BATCH) {
        exec.signal.throwIfAborted();
        const slice = toCompute.slice(off, off + MAX_HUNKS_PER_LLM_BATCH);
        const hunkIdCounts = new Map<string, number>();
        for (const h of slice) hunkIdCounts.set(h.hunkId, (hunkIdCounts.get(h.hunkId) ?? 0) + 1);

        // Assign unique prompt-local IDs so duplicate client hunkIds across files never collide.
        const promptIds = new Map<string, PlannedHunk>();
        const promptItems = slice.map((h, i) => {
          const pid = `p${off + i}_${h.hunkId}`;
          promptIds.set(pid, h);
          return {
            hunkId: pid,
            path: h.path,
            oldStart: h.oldStart,
            oldLines: h.oldLines,
            newStart: h.newStart,
            newLines: h.newLines,
            diffText: h.diffText,
            contextBefore: h.contextBefore,
            contextAfter: h.contextAfter,
          };
        });

        const prompt = buildReviewPrompt({
          scope: req.scope,
          language,
          brief: req.brief,
          fileManifest,
          items: promptItems,
        });

        const gen = await exec.generate({
          task: 'review',
          model: exec.model,
          system: prompt.system,
          user: prompt.user,
          maxOutputTokens: this.maxOutputTokens,
          jsonSchema: REVIEW_JSON_SCHEMA,
          signal: exec.signal,
        });

        const parsed = parseReviewOutput(gen.text);
        const model = gen.model || exec.model;
        reportedModel = model;
        const toPersist: ReviewCacheEntry[] = [];

        for (const [pid, item] of promptIds) {
          const bareFallback = hunkIdCounts.get(item.hunkId) === 1 ? parsed.get(item.hunkId) : undefined;
          const summary = parsed.get(pid) ?? bareFallback;
          const ctl = localResolvers.get(item.cacheKey);
          if (summary) {
            results[item.index] = {
              path: item.path,
              hunkId: item.hunkId,
              contentHash: item.contentHash,
              status: 'ok',
              summary,
              model,
            };
            ctl?.resolve({ summary, model });
            // Persist only if no matching clear occurred since start.
            if (!this.wasClearedSince(item.epoch, req.machine, req.repo, item.path, item.contentHash)) {
              toPersist.push({
                cacheKey: item.cacheKey,
                machine: req.machine,
                repo: req.repo,
                path: item.path,
                hunkDigest: item.contentHash,
                language,
                provider: exec.provider,
                model,
                promptVersion,
                explanation: summary,
              });
            }
          } else {
            const err = new Fail('provider_error', 502, 'model omitted review hunk');
            results[item.index] = {
              path: item.path,
              hunkId: item.hunkId,
              contentHash: item.contentHash,
              status: 'error',
              reason: 'provider_error',
            };
            ctl?.reject(err);
          }
          if (ctl) releaseInFlight(item.cacheKey, ctl.promise);
          localResolvers.delete(item.cacheKey);
        }

        if (toPersist.length > 0) {
          await this.store.putReviewBatch(toPersist, this.now());
        }
      }
    } catch (e) {
      // Reject any remaining in-flight promises owned by this call so waiters fail cleanly (never cached).
      for (const [k, ctl] of localResolvers) {
        ctl.reject(e);
        releaseInFlight(k, ctl.promise);
      }
      localResolvers.clear();
      throw e;
    }

    // Step 4: Collect results for hunks coalesced onto concurrent requests
    // (`joined`: computed for another request, not read from the cache),
    // respecting this request's own abort signal so disconnected waiters unblock immediately.
    if (joinExisting.length > 0) {
      await Promise.all(
        joinExisting.map(async ({ item, promise }) => {
          try {
            const { summary, model } = await raceSignal(promise, exec.signal);
            results[item.index] = {
              path: item.path,
              hunkId: item.hunkId,
              contentHash: item.contentHash,
              status: 'joined',
              summary,
              model,
            };
          } catch (e) {
            if (exec.signal.aborted) throw e;
            // The other request's failure, as it was.
            results[item.index] = {
              path: item.path,
              hunkId: item.hunkId,
              contentHash: item.contentHash,
              status: 'error',
              reason: e instanceof Fail ? e.code : 'provider_error',
              ...(e instanceof Fail && e.detail ? { detail: e.detail } : {}),
            };
          }
        }),
      );
    }

    // Step 5: A duplicate within this request answers as its first occurrence did.
    for (const { item, of } of duplicates) {
      results[item.index] = { ...results[of.index]!, hunkId: item.hunkId };
    }

    return {
      task: 'review',
      provider: exec.provider,
      model: reportedModel,
      promptVersion,
      items: results,
      durationMs: Math.max(0, this.now() - started),
    };
  }
}
