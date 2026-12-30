import { manifest } from '../manifest.gen.ts';
import { mutations } from './contract.ts';
// Blob and raw must apply the same hub-state exclusions as the file explorer.
import { declarations } from './declarations.ts';
import { posix } from 'node:path';
import { z } from '../../../backend/plugin-api/schema.ts';
import { defineHubPlugin } from '../../../backend/plugin-api/plugin.ts';
import { Fail, forbidden } from '../../../backend/plugin-api/errors.ts';
import { HubFileAction, isLocalHubPathDenied } from '../../../backend/plugin-api/access.ts';
import { jsonBody, readBody } from '../../../backend/plugin-api/http.ts';
import { agentBody } from '../../../backend/plugin-api/transfer.ts';
import { FILE_CSP, contentType } from '../../../backend/plugin-api/transfer.ts';
import type { Ctx } from '../../../backend/plugin-api/http.ts';
import { closeStream } from '../../../backend/plugin-api/machines.ts';
import { CoalesceCache } from '../../../backend/plugin-api/async.ts';
import { hubDBBeside } from '../../../backend/plugin-api/store.ts';
import { BODY_READS, gitProtocol, params, rawFollows, READS, WRITES, type BodyRead, type Params, type Read } from '../protocol.ts';
import { watchPaths } from '../../../backend/plugin-api/watches.ts';
import { ReviewMarks, type MarkScope } from './reviewed.ts';
import { GitWatches } from './watch.ts';

/** Bounds a change's JSON (a patch or a commit message with the rest). */
export const MAX_BODY = 5 << 20;
/** Bounds writeIndex's JSON body (above MAX_BLOB = 8 MiB to allow JSON overhead). */
export const MAX_WRITE_INDEX_BODY = 10 << 20;

const WRITE_INDEX_STATUS_BY_CODE: Readonly<Record<string, number>> = {
  index_conflict: 409,
  index_busy: 409,
  conflicts: 409,
  too_large: 413,
  no_space: 507,
  read_only_fs: 403,
  denied: 403,
};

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
 * most limit bytes; anything else fails with bad_request. */
async function changeBody(c: Ctx, limit = MAX_BODY): Promise<Record<string, unknown>> {
  let bytes: Uint8Array;
  try {
    bytes = await readBody(c.req.raw, limit);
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

export const gitPlugin = (o: GitOptions = {}) =>
  defineHubPlugin(manifest, declarations, (ctx) => {
    const cache = new CoalesceCache<unknown>({
      ttlMs: 0,
      maxEntries: GIT_CACHE_MAX,
      maxBytes: o.cacheMaxBytes ?? GIT_CACHE_MAX_BYTES,
      now: o.now,
    });
    const marks = o.reviewed ?? new ReviewMarks(hubDBBeside(ctx.settings.path ?? '', 'settings'), ctx.logger);
    watchPaths(ctx, 'repos', GitWatches, (m, signal) => ctx.open(m, gitProtocol, 'watchStream', {}, { signal }));
    ctx.machines.onForget((m) => {
      cache.invalidatePrefix(`${m}\0`, { abort: true });
      marks.forgetMachine(m);
    });
    ctx.dispose(() => cache.clear({ abort: true }));
    ctx.provide(mutations, (machineId, paths) => {
      if (!paths.length) return;
      cache.invalidatePrefix(`${machineId}\0status\0`);
      cache.invalidatePrefix(`${machineId}\0diffStat\0`);
      cache.invalidatePrefix(`${machineId}\0summaries\0`);
      cache.invalidatePrefix(`${machineId}\0blob\0`);
      ctx.broadcast({ t: 'files_mutated', paths: paths.slice(0, 32) }, machineId);
    });

    /** Refuses a file of the hub's own state on its host (its path from
     * the repository's top level), as the file routes do. */
    const hubState = (c: Ctx, p: Params, action: HubFileAction = HubFileAction.Read) => {
      if (!p.repo || !p.path) return;
      const path = posix.join(p.repo, p.path);
      const paths = p.path.startsWith('/') ? [path, p.path] : [path];
      const m = c.var.machine;
      if (
        isLocalHubPathDenied({
          machine: m,

          action,
          paths,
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
      ctx.http.machine.get(`/${action}`, async (c) => {
        const query = new URL(c.req.url).searchParams;
        const p = queryParams(query);
        if (action === 'blob') {
          hubState(c, p);
          if (p.source === 'index' && query.get('verify') === '1') {
            // Never join a read started before the write. Older hubs return a bare blob.
            const m = c.var.machine;
            cache.invalidatePrefix(`${m.id}\0blob\0`);
            const blob = await ctx.call(m, gitProtocol, action, p, { signal: c.req.raw.signal });
            return answer(c, { verifiedIndex: true, blob });
          }
        }
        return cached(c, action, p);
      });

    // A file's bytes of the index, HEAD or a revision, streamed directly
    // without buffering or a Hub-side size cap: 304 when the client holds
    // that blob. Older nodes that still enforce a size cap reply with
    // tooLarge: true and send no body, which surfaces as 413.
    ctx.http.machine.get('/raw', async (c) => {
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
      return new Response(agentBody(conn, { length: result.size }, { request: signal }), { status: 200, headers });
    });

    // The review queue's marks: the caller's own (a paired device's user,
    // "" for the desktop app's windows), of one repository of the machine.
    const scope = (c: Ctx, repo: string): MarkScope => ({ user: c.var.who?.user ?? '', machine: c.var.machine.id, repo });
    ctx.http.machine.get('/reviewed', (c) => {
      const repo = repoParam.safeParse(new URL(c.req.url).searchParams.get('repo') ?? '');
      if (!repo.success) throw new Fail('bad_params', 400, 'repo: a repository');
      return answer(c, { marks: marks.list(scope(c, repo.data)) });
    });
    ctx.http.machine.post('/reviewed', jsonBody(markSchema, { limit: MARK_BODY, code: 'bad_params' }), (c) => {
      const body = c.req.valid('json');
      marks.mark(scope(c, body.repo), body.marks);
      return answer(c, { ok: true });
    });
    ctx.http.machine.delete('/reviewed', jsonBody(unmarkSchema, { limit: MARK_BODY, code: 'bad_params' }), (c) => {
      const body = c.req.valid('json');
      return answer(c, { removed: marks.unmark(scope(c, body.repo), body.marks) });
    });

    for (const action of BODY_READS) ctx.http.machine.post(`/${action}`, async (c) => cached(c, action, changeParams(await changeBody(c))));

    for (const action of WRITES)
      ctx.http.machine.post(`/${action}`, async (c) => {
        const body = await changeBody(c, action === 'writeIndex' ? MAX_WRITE_INDEX_BODY : MAX_BODY);
        const m = c.var.machine;
        // The route's own record (git.<action>) says how the request
        // ended; this one also what it changed.
        const done = (ok: boolean, code?: string) =>
          ctx.audit.log(c.var.who, `git.${action}.done`, { ...auditFields(body), machine: m.id, ok, ...(code ? { code } : {}) });
        try {
          const p = changeParams(body);
          if (action === 'writeIndex') hubState(c, p, HubFileAction.Write);
          const op = action === 'writeIndex' && p.expectedMode && !p.force ? 'writeIndexChecked' : action;
          const r = await ctx.call(m, gitProtocol, op, p, { signal: c.req.raw.signal });
          cache.invalidatePrefix(`${m.id}\0`);
          ctx.broadcast({ t: 'mutated', repo: typeof body.repo === 'string' ? body.repo : undefined, action }, m.id);
          done(true);
          return answer(c, r);
        } catch (e) {
          cache.invalidatePrefix(`${m.id}\0`);
          if (action === 'writeIndex' && e instanceof Fail && e.code === 'bad_params' && /unknown action/.test(e.message)) {
            done(false, 'outdated');
            throw new Fail('outdated', 400, "the machine's node cannot verify the index mode");
          }
          const remappedStatus = action === 'writeIndex' && e instanceof Fail ? WRITE_INDEX_STATUS_BY_CODE[e.code] : undefined;
          const err =
            remappedStatus !== undefined && e instanceof Fail ? new Fail(e.code, remappedStatus, e.message, { detail: e.detail }) : e;
          done(false, codeOf(err));
          throw err;
        }
      });
  });
