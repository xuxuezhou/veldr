// The Git feature's hub side (docs/features/31-git.md): routes below
// /api/m/:id/p/git/ that run the actions of its machine side (protocol.ts).
// Reads are GETs with their parameters in the query (summaries, whose list
// of repositories would not fit one, a POST with a JSON body, open to
// viewers as the other reads are); changes are POSTs with a JSON body,
// refused below operate and audited as git.<action> and, with what they
// acted on and how they ended, git.<action>.done. What the machine
// answers passes to the page as it is, and so do its failures' codes
// (not_a_repo, auth_required, conflicts, diverged, git_failed, bad_ref,
// busy, timeout…). raw answers with a file's bytes of the index, HEAD or a
// revision (the diff pane's previews of images and PDFs), as the file
// route answers with the working tree's: typed by its name, never sniffed,
// its ETag its object id. A file of the hub's own state on its host is
// refused to blob and raw as the file routes refuse it (files/guard.ts).
// reviewed keeps the calling user's marks of the review queue on the hub
// (reviewed.ts): they never reach the machine.
import { posix } from 'node:path';
import { z } from 'zod';
import { atLeast } from '#kernel/access/index.ts';
import { open } from '#kernel/agent.ts';
import { defineFeature } from '#kernel/feature.ts';
import { Fail, forbidden } from '#kernel/fail.ts';
import { jsonBody, readBody } from '#kernel/http/app.ts';
import { breakableResponse } from '#kernel/http/breakable.ts';
import type { Ctx } from '#kernel/http/env.ts';
import { closeStream } from '#kernel/machines/transport/session.ts';
import type { Page } from '#kernel/pages.ts';
import { CoalesceCache } from '#shared/lib/cache.ts';
import { hubDBBeside } from '#shared/store/index.ts';
import { agentBody } from '#features/files/body.ts';
import { HubFileAction, isLocalHubPathDenied } from '#features/files/guard.ts';
import { FILE_CSP, contentType } from '#features/files/serve.ts';
import { BODY_READS, gitProtocol, params, rawFollows, READS, WRITES, type BodyRead, type Params, type Read } from './protocol.ts';
import { ReviewMarks, type MarkScope } from './reviewed.ts';
import { settings } from './settings.ts';
import { GitWatches, GitWatchUnsupported, type GitWatcher, type GitWatchMessage } from './watch.ts';

/** Bounds a change's JSON (a patch or a commit message with the rest). */
export const MAX_BODY = 5 << 20;

/** Short hub-side TTLs per git read action, in ms. Coalesces concurrent
 * multi-tab / focus / tree-expand bursts and avoids hammering the machine's
 * MAX_RUNS semaphore; invalidated immediately on any write to that machine. */
export const GIT_CACHE_TTL: Record<Read | BodyRead, number> = {
  repo: 5_000,
  repos: 10_000,
  summaries: 5_000,
  watch: 500,
  status: 1_000,
  log: 2_000,
  show: 5_000,
  blob: 2_000,
  branches: 2_000,
  tags: 2_000,
  stashes: 2_000,
  diffStat: 1_000,
};

const GIT_CACHE_MAX = 512;
/** Total estimated heap bytes kept in Git's hub-side read cache (prevents
 * large git.blob text responses from bloating Hub RAM). */
export const GIT_CACHE_MAX_BYTES = 64 << 20;

/** Rough heap-byte estimate for a cached JSON-like git read result, O(nodes)
 * without re-serializing large strings. */
export function estimateCacheBytes(v: unknown, depth = 0): number {
  if (v === null || v === undefined) return 0;
  switch (typeof v) {
    case 'string':
      return v.length * 2;
    case 'number':
    case 'boolean':
      return 8;
    case 'object': {
      if (v instanceof Uint8Array) return v.byteLength;
      if (depth >= 16) return 64;
      if (Array.isArray(v)) {
        let n = 32;
        for (let i = 0; i < v.length; i++) n += estimateCacheBytes(v[i], depth + 1);
        return n;
      }
      let n = 64;
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        n += k.length * 2 + estimateCacheBytes(val, depth + 1);
      }
      return n;
    }
    default:
      return 0;
  }
}

export interface GitOptions {
  /** Clock function for the hub-side read cache (tests). */
  now?: () => number;
  /** Byte budget for the hub-side read cache (defaults to GIT_CACHE_MAX_BYTES; tests). */
  cacheMaxBytes?: number;
  /** Where the review queue's marks are kept (the hub's database beside
   * its settings file; tests). */
  reviewed?: ReviewMarks;
}

/** The most hunks one request marks or unmarks. */
export const MAX_MARKS_PER_REQUEST = 1000;

const HEX64 = /^[0-9a-f]{64}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const repoParam = z.string().min(1).max(4096);
const hunkRef = z.object({ path: z.string().min(1).max(1024), contentHash: z.string().regex(HEX64, 'not a content hash') });
export const markSchema = z.object({
  repo: repoParam,
  marks: z
    .array(hunkRef.extend({ commit: z.string().regex(COMMIT, 'not a commit hash') }))
    .min(1)
    .max(MAX_MARKS_PER_REQUEST),
});
export const unmarkSchema = z.object({ repo: repoParam, marks: z.array(hunkRef).min(1).max(MAX_MARKS_PER_REQUEST) });
/** Bounds a mark request's JSON (its paths at most 1 KiB each). */
const MARK_BODY = MAX_MARKS_PER_REQUEST * 1300;

const canonicalParams = (p: Params): string => {
  const keys = Object.keys(p).sort();
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = p[k as keyof Params];
  return JSON.stringify(out);
};

const readTtl = (action: Read | BodyRead, p: Params): number => {
  if (action === 'blob' && p.source && p.source !== 'worktree' && p.source !== 'index' && p.source !== 'head') {
    return 10_000;
  }
  return GIT_CACHE_TTL[action];
};

const queryStrings = ['repo', 'path', 'rev', 'rev2', 'source', 'dir'] as const;
const queryNumbers = ['skip', 'limit', 'parent', 'depth', 'maxBytes'] as const;
const queryFlags = ['remotes', 'noFiles', 'hidden', 'stagedOnly'] as const;

/** A read's parameters from its query: strings, whole numbers, booleans
 * ("1" or "true") and the repeated branch; empty values are left out. */
export function queryParams(q: URLSearchParams): Params {
  const p: Record<string, unknown> = {};
  for (const k of queryStrings) {
    const v = q.get(k);
    if (v) p[k] = v;
  }
  for (const k of queryNumbers) {
    const v = q.get(k);
    if (!v) continue;
    const n = Number(v);
    if (!/^\d+$/.test(v) || !Number.isSafeInteger(n)) throw new Fail('bad_request', 400, `${k} is not a number`);
    p[k] = n;
  }
  for (const k of queryFlags) {
    const v = q.get(k);
    if (v === '1' || v === 'true') p[k] = true;
  }
  const branches = q.getAll('branch');
  if (branches.length > 0) p.branches = branches;
  return p as Params;
}

/** The members of a change an audit record holds (what it acted on), and
 * its switches. Patches and messages are never recorded; paths only by
 * their number. */
const AUDIT_NAMES = ['repo', 'rev', 'rev2', 'ref', 'onto', 'name', 'to', 'at', 'remote', 'branch', 'tag', 'mode', 'op', 'hash'];
const AUDIT_FLAGS = ['force', 'forceWithLease', 'amend', 'all'];

/** The fields of a change's audit record: its names (at most 512 bytes
 * each), its switches that are on, and how many paths it names. */
export function auditFields(p: Record<string, unknown>): Record<string, unknown> {
  const f: Record<string, unknown> = {};
  for (const k of AUDIT_NAMES) {
    const v = p[k];
    if (typeof v === 'string' && v) f[k] = Buffer.byteLength(v) > 512 ? Buffer.from(v).subarray(0, 512).toString() : v;
  }
  for (const k of AUDIT_FLAGS) if (p[k] === true) f[k] = true;
  let n = 0;
  for (const k of ['paths', 'untracked']) {
    const v = p[k];
    if (Array.isArray(v)) n += v.length;
  }
  if (n > 0) f.paths = n;
  return f;
}

/** A change's (or a body read's) JSON body: an object (null is none), at
 * most MAX_BODY bytes; anything else fails with bad_request. */
async function changeBody(c: Ctx): Promise<Record<string, unknown>> {
  let bytes: Uint8Array;
  try {
    bytes = await readBody(c.req.raw, MAX_BODY);
  } catch (e) {
    if (e instanceof Fail && e.code === 'too_large') throw new Fail('bad_request', 400, e.message);
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch (e) {
    throw new Fail('bad_request', 400, (e as Error).message);
  }
  if (raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Fail('bad_request', 400, 'the body is not an object');
  return raw as Record<string, unknown>;
}

/** A change's (or a body read's) parameters as the agent reads them: a
 * member that is null is none; one of another type fails with bad_params,
 * the agent's code. */
function changeParams(body: Record<string, unknown>): Params {
  const r = params.safeParse(Object.fromEntries(Object.entries(body).filter(([, v]) => v !== null)));
  if (!r.success) throw new Fail('bad_params', 400, r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  return r.data;
}

/** The code of a failed change, for its record. */
const codeOf = (e: unknown): string =>
  e instanceof Fail ? e.code : e instanceof Error && e.name === 'AbortError' ? 'transport' : 'failed';

const answer = (c: Ctx, result: unknown) => {
  c.header('Cache-Control', 'no-store');
  return c.json(result as object);
};

/** A blob's ETag: its object id, which names its contents. */
export const blobTag = (oid: string): string => `"${oid}"`;
/** The object id an If-None-Match names (one blobTag). */
const TAG = /^"([0-9a-f]{40}|[0-9a-f]{64})"$/;

export interface GitFeature extends ReturnType<typeof defineFeature> {
  /** Invalidates cached working-tree git reads and notifies watchers after Hub file mutations. */
  notifyFilesMutated(machineId: string, paths: readonly string[]): void;
}

export const gitFeature = (o: GitOptions = {}): GitFeature => {
  let onFilesMutated: ((machineId: string, paths: readonly string[]) => void) | undefined;
  const def = defineFeature({
    id: 'git',
    settings,
    setup(ctx) {
      const cache = new CoalesceCache<unknown>({
        ttlMs: 0,
        maxEntries: GIT_CACHE_MAX,
        maxBytes: o.cacheMaxBytes ?? GIT_CACHE_MAX_BYTES,
        sizeOf: estimateCacheBytes,
        now: o.now,
      });
      const watches = new GitWatches({
        ready: (id) => ctx.machines.get(id)?.ready ?? false,
        open: async (id, signal) => {
          const m = ctx.machines.get(id);
          if (!m) throw new Error('unknown machine');
          try {
            return (await open(m, gitProtocol, 'watchStream', {}, { signal })).conn;
          } catch (e) {
            if (e instanceof Fail && e.code === 'bad_params' && e.message.includes('unknown action'))
              throw new GitWatchUnsupported(e.message);
            throw e;
          }
        },
      });
      const watchers = new WeakMap<Page, GitWatcher>();
      const watcherOf = (p: Page): GitWatcher => {
        let w = watchers.get(p);
        if (!w)
          watchers.set(
            p,
            (w = {
              send: (m: string, data: GitWatchMessage) => p.send({ t: 'plugin', plugin: 'git', m, data }),
              may: (m: string, repo?: string) => {
                const machine = ctx.machines.get(m);
                if (!machine || !p.caller || !ctx.enabledFor(p.client)) return false;
                const level = p.caller.machineLevel(m, 'git', 'git');
                if (!level || !atLeast(level, 'view')) return false;
                return (
                  repo === undefined ||
                  !isLocalHubPathDenied({ machine, level, action: HubFileAction.Read, paths: [repo], settingsPath: ctx.settings.path })
                );
              },
            }),
          );
        return w;
      };
      ctx.pages.on('git.watch', (p, msg) => {
        if (typeof msg.m !== 'string' || !Array.isArray(msg.repos)) return;
        watches.set(watcherOf(p), msg.m, msg.repos);
      });
      ctx.pages.onOpen((p) => () => {
        const w = watchers.get(p);
        if (w) watches.drop(w);
      });
      ctx.machines.subscribe({ state: (st) => watches.machineChanged(st.id) });
      const marks = o.reviewed ?? new ReviewMarks(hubDBBeside(ctx.settings.path ?? '', 'settings'), ctx.logger);
      ctx.onForget((m) => {
        cache.invalidatePrefix(`${m}\0`, { abort: true });
        watches.forget(m);
        marks.forgetMachine(m);
      });
      ctx.service('watches', async (signal) => {
        await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
        watches.close();
      });
      onFilesMutated = (machineId, paths) => {
        if (!paths.length) return;
        cache.invalidatePrefix(`${machineId}\0status\0`);
        cache.invalidatePrefix(`${machineId}\0diffStat\0`);
        cache.invalidatePrefix(`${machineId}\0summaries\0`);
        cache.invalidatePrefix(`${machineId}\0blob\0`);
        ctx.broadcast({ t: 'files_mutated', paths: paths.slice(0, 32) }, machineId);
      };

      /** Refuses a file of the hub's own state on its host (its path from
       * the repository's top level), as the file routes do. */
      const hubState = (c: Ctx, p: Params) => {
        if (!p.repo || !p.path) return;
        const path = posix.join(p.repo, p.path);
        const m = c.var.machine;
        if (
          isLocalHubPathDenied({
            machine: m,
            level: c.var.level,
            action: HubFileAction.Read,
            paths: [path],
            settingsPath: ctx.settings.path,
          })
        ) {
          ctx.audit.log(c.var.who, 'denied.hub_file', { machine: m.id, path });
          throw forbidden();
        }
      };

      /** A read, shared with the same read within its TTL. */
      const cached = async (c: Ctx, action: Read | BodyRead, p: Params) => {
        const m = c.var.machine;
        const key = `${m.id}\0${action}\0${canonicalParams(p)}`;
        const res = await cache.get(key, { signal: c.req.raw.signal, ttlMs: readTtl(action, p) }, (signal) =>
          ctx.call(m, gitProtocol, action, p, { signal }),
        );
        return answer(c, res);
      };
      for (const action of READS)
        ctx.machineApi.get(`/${action}`, (c) => {
          const p = queryParams(new URL(c.req.url).searchParams);
          if (action === 'blob') hubState(c, p);
          return cached(c, action, p);
        });

      // A file's bytes of the index, HEAD or a revision, streamed directly
      // without buffering or a Hub-side size cap: 304 when the client holds
      // that blob. Older nodes that still enforce a size cap reply with
      // tooLarge: true and send no body, which surfaces as 413.
      ctx.machineApi.get('/raw', async (c) => {
        const p = queryParams(new URL(c.req.url).searchParams);
        hubState(c, p);
        const known = TAG.exec(c.req.header('If-None-Match') ?? '')?.[1];
        const signal = c.req.raw.signal;
        const { result, conn } = await ctx.open(
          c.var.machine,
          gitProtocol,
          'raw',
          { repo: p.repo, path: p.path, source: p.source, parent: p.parent, ...(known ? { hash: known } : {}) },
          { signal },
        );
        const follows = rawFollows(result, known);
        if (!follows) {
          conn.reader.release();
          closeStream(conn.stream);
        }
        if (!result.exists || !result.oid) throw new Fail('not_found', 404, 'the file is not in this version');
        if (result.tooLarge) throw new Fail('too_large', 413, 'the node refused to stream a file of this size');
        const type = contentType(p.path ?? '');
        const headers = new Headers({
          ETag: blobTag(result.oid),
          'Cache-Control': 'no-cache',
          'Content-Type': type,
          'X-Content-Type-Options': 'nosniff',
        });
        // The browser's PDF viewer refuses sandboxed documents.
        if (type !== 'application/pdf') headers.set('Content-Security-Policy', FILE_CSP);
        if (known && result.oid === known) return new Response(null, { status: 304, headers });
        headers.set('Content-Length', String(result.size));
        return breakableResponse(agentBody(conn, { length: result.size }, { request: signal }), { status: 200, headers });
      });
      // The review queue's marks: the caller's own (a paired device's user,
      // "" for the desktop app's windows), of one repository of the machine.
      const scope = (c: Ctx, repo: string): MarkScope => ({ user: c.var.who?.user ?? '', machine: c.var.machine.id, repo });
      ctx.machineApi.get('/reviewed', (c) => {
        const repo = repoParam.safeParse(new URL(c.req.url).searchParams.get('repo') ?? '');
        if (!repo.success) throw new Fail('bad_params', 400, 'repo: a repository');
        return answer(c, { marks: marks.list(scope(c, repo.data)) });
      });
      ctx.machineApi.post('/reviewed', ctx.writable, jsonBody(markSchema, { limit: MARK_BODY, code: 'bad_params' }), (c) => {
        const body = c.req.valid('json');
        marks.mark(scope(c, body.repo), body.marks);
        return answer(c, { ok: true });
      });
      ctx.machineApi.delete('/reviewed', ctx.writable, jsonBody(unmarkSchema, { limit: MARK_BODY, code: 'bad_params' }), (c) => {
        const body = c.req.valid('json');
        return answer(c, { removed: marks.unmark(scope(c, body.repo), body.marks) });
      });

      for (const action of BODY_READS) ctx.machineApi.post(`/${action}`, async (c) => cached(c, action, changeParams(await changeBody(c))));

      for (const action of WRITES)
        ctx.machineApi.post(`/${action}`, ctx.mutating(action), async (c) => {
          const body = await changeBody(c);
          const m = c.var.machine;
          // The route's own record (git.<action>) says how the request
          // ended; this one also what it changed.
          const done = (ok: boolean, code?: string) =>
            ctx.audit.log(c.var.who, `git.${action}.done`, { ...auditFields(body), machine: m.id, ok, ...(code ? { code } : {}) });
          try {
            const r = await ctx.call(m, gitProtocol, action, changeParams(body), { signal: c.req.raw.signal });
            cache.invalidatePrefix(`${m.id}\0`);
            ctx.broadcast({ t: 'mutated', repo: typeof body.repo === 'string' ? body.repo : undefined, action }, m.id);
            done(true);
            return answer(c, r);
          } catch (e) {
            cache.invalidatePrefix(`${m.id}\0`);
            done(false, codeOf(e));
            throw e;
          }
        });
    },
  });
  return {
    ...def,
    notifyFilesMutated: (machineId, paths) => onFilesMutated?.(machineId, paths),
  };
};
