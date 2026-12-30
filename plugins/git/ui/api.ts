// The Git plugin's requests to the hub (plugins/git): reads are
// GETs with their parameters in the query, changes POSTs with a JSON body.
// The types are those of the machine side (plugins/git/protocol.ts).
import type { GitBlob } from '@host/services';
import { answer, ApiError, failureOf, httpCode, jsonInit, makeErrorText, request } from '@host/http';

/** A nested repository's own .git directory, a linked worktree, or a
 * submodule in its parent's .git/modules. */
export type NestedKind = 'repo' | 'worktree' | 'submodule';

/** A worktree reported by `git worktree list --porcelain`. */
export interface WorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
  bare?: boolean;
  main?: boolean;
}

export interface RepoInfo {
  root: string;
  gitDir: string;
  commonDir: string;
  branch?: string;
  head?: string;
  detached?: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  /** An operation in progress. */
  state?: 'merge' | 'rebase' | 'cherryPick' | 'revert';
  remotes: string[];
  /** The remotes' fetch URLs, without what could be a credential. */
  remoteUrls?: Record<string, string>;
  /** Repositories this one is nested in, innermost first. */
  parents?: string[];
  /** Repositories nested inside this one (submodules and nested repos). */
  nested?: string[];
  /** What each nested one's .git is (a node of an earlier release says nothing). */
  nestedKinds?: Record<string, NestedKind>;
  /** The search for them stopped at its bounds: there may be more. */
  nestedTruncated?: boolean;
  /** Worktrees of this repository (main first, including external/sibling
   * linked worktrees), present when linked worktrees exist. */
  worktrees?: WorktreeInfo[];
}

/** The repositories below a directory that is in none (repos);
 * truncated: the search stopped at its bounds. */
export interface ReposBelow {
  repos: string[];
  truncated?: boolean;
}

/** A repository's changes counted (summaries): files changed in the
 * index, in the working tree, untracked and in conflict; error: the code
 * of why they could not be counted. */
export interface Summary {
  repo: string;
  branch?: string;
  ahead?: number;
  behind?: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  error?: string;
}

export interface StatusFile {
  path: string;
  orig?: string;
  /** The index's letter, the working tree's ("." unchanged, "?"
   * untracked, "!" ignored). */
  x: string;
  y: string;
  kind: 'changed' | 'renamed' | 'unmerged' | 'untracked' | 'ignored';
  submodule?: boolean;
  /** The working tree's file when it differs from the index: its
   * modification time (unix milliseconds) and size, which move when it is
   * edited again. */
  mtime?: number;
  size?: number;
  /** Worktree file identity stamp (omitted by older nodes). */
  stamp?: string;
}

export interface Status {
  branch?: string;
  head?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  state?: RepoInfo['state'];
  files: StatusFile[];
  truncated?: boolean;
  /** What git ignores, relative to the top level (git status
   * --ignored=matching): a directory an ignore pattern matches with a
   * trailing "/" (its contents are not listed), else each file; cut at
   * 20 000 paths (ignoredTruncated). */
  ignored?: string[];
  ignoredTruncated?: boolean;
}

export interface Commit {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  /** Unix seconds. */
  date: number;
  subject: string;
}

export interface Ref {
  name: string;
  hash: string;
}

export interface Stash {
  index: number;
  hash: string;
  base: string;
  date: number;
  message: string;
}

export interface LogPage {
  commits: Commit[];
  more: boolean;
  refs?: Ref[];
  stashes?: Stash[];
  head?: string;
  branch?: string;
}

export interface Detail extends Commit {
  committer: string;
  committerEmail: string;
  commitDate: number;
  message: string;
}

export interface Change {
  path: string;
  orig?: string;
  status: string;
  added: number;
  deleted: number;
  binary?: boolean;
  submodule?: boolean;
  oldSha?: string;
  newSha?: string;
}

export interface Shown {
  commit?: Detail;
  base: string;
  target: string;
  files: Change[];
}

export interface Blob extends GitBlob {
  mtime?: number;
  /** Worktree file identity stamp (omitted by older nodes). */
  stamp?: string;
  /** A binary file's contents' SHA-256 (a node of an earlier release says
   * nothing). */
  digest?: string;
  /** True when the entry is a gitlink submodule (mode 160000). */
  submodule?: boolean;
  /** Submodule commit SHA when submodule is true. */
  commit?: string;
  /** Index/HEAD blob OID (40/64-hex, or '' when absent) for optimistic concurrency. */
  oid?: string;
  /** Entry mode in index/HEAD ('100644', '100755', or '120000' symlink). */
  mode?: '100644' | '100755' | '120000';
}

export type WorktreeSync = 'synced_equal' | 'synced_merged' | 'index_only_overlap' | 'index_only_missing' | 'index_only_changed';

export interface WriteIndexParams {
  text: string;
  expectedOid?: string;
  expectedMode?: '100644' | '100755';
  mode?: '100644' | '100755';
  force?: boolean;
}

export interface WriteIndexResult {
  oid: string;
  mode: '100644' | '100755';
  worktreeSync: WorktreeSync;
  worktreeStat?: { size: number; mtime: number; stamp?: string };
}

export interface Branch {
  name: string;
  full: string;
  hash: string;
  remote?: boolean;
  current?: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  gone?: boolean;
  date: number;
  subject: string;
}

export interface Tag {
  name: string;
  hash: string;
  annotated?: boolean;
  date: number;
  subject?: string;
}

/** Tokens of a repository's files: token moves with the index, HEAD, the
 * refs, the configuration and an operation in progress; refs only with
 * HEAD, the refs and the stashes; config with the configuration. */
export interface Watch {
  token: string;
  refs?: string;
  config?: string;
}

/** A failure with the code the hub or the machine gave, and what git said
 * (detail). */
export class GitError extends ApiError {
  constructor(code: string, message: string, detail?: string) {
    super(code, message, 0, detail);
    this.name = 'GitError';
  }
}

/** Whether a failure of repo says the directory is in no repository (or
 * is gone). Others (offline, busy, timeout…) say nothing about it: a later
 * request may succeed, so they are not remembered as answers. */
export function noRepo(e: unknown): boolean {
  return e instanceof GitError && (e.code === 'not_a_repo' || e.code === 'not_found');
}

/** Whether a failure says the machine's agent does not have the action:
 * one of an earlier release answers bad_params "unknown action", a hub
 * without the route not_found. */
export function unknownAction(e: unknown): boolean {
  if (!(e instanceof GitError)) return false;
  if (e.code === 'bad_params') return /unknown action/i.test(e.message);
  if (e.code === 'not_found') return /no route/i.test(e.message);
  return e.code === 'unknown_action' || e.code === httpCode(404) || e.code === httpCode(405);
}

export function isIndexConflict(e: unknown): e is GitError {
  return e instanceof GitError && e.code === 'index_conflict';
}

export function isIndexBusy(e: unknown): e is GitError {
  return e instanceof GitError && e.code === 'index_busy';
}

export const INDEX_BUSY_DELAYS_MS = [120, 250, 500] as const;

/** Calls writeIndex, briefly backing off and retrying on 409 index_busy
 * (e.g. a concurrent `git add` holding `.git/index.lock`). */
export async function writeIndexWithRetry(
  m: string,
  repo: string,
  path: string,
  body: WriteIndexParams,
  opts?: { signal?: AbortSignal; delaysMs?: readonly number[]; current?: () => boolean },
): Promise<WriteIndexResult> {
  const delays = opts?.delaysMs ?? INDEX_BUSY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await gitApi.writeIndex(m, repo, path, body, opts?.signal);
    } catch (e) {
      if (body.force || !isIndexBusy(e) || attempt >= delays.length || opts?.signal?.aborted) throw e;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(opts?.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        const timer = setTimeout(() => {
          opts?.signal?.removeEventListener('abort', onAbort);
          resolve();
        }, delays[attempt]);
        opts?.signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (opts?.current && !opts.current()) throw e;
    }
  }
}

/** A failure as the user reads it: the code's text, with what git said
 * (the failure's detail: a refusal, the conflicts, a sign-in it could not
 * do). */
export const errorText = makeErrorText(GitError, 'git.error');

const base = (m: string) => `/api/m/${encodeURIComponent(m)}/p/git`;

const failure = failureOf((code, message, _status, detail) => new GitError(code, message, detail));

/** Whether e is a fetch AbortError from a cancelled request. */
export const isAbortError = (e: unknown): boolean => e instanceof Error && e.name === 'AbortError';

/** Maximum concurrent background git reads per machine (half of the machine's
 * MAX_RUNS = 8 so interactive diffs, logs and writes retain headroom). */
export const MAX_CONCURRENT_GIT_READS = 4;

interface MachineGate {
  active: number;
  queue: Array<() => void>;
}
const machineGates = new Map<string, MachineGate>();

/** Runs fn within machine m's client-side read concurrency cap, cancelling
 * cleanly if signal aborts while queued. */
export async function limitGitRead<T>(m: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  let gate = machineGates.get(m);
  if (!gate) {
    gate = { active: 0, queue: [] };
    machineGates.set(m, gate);
  }
  if (gate.active < MAX_CONCURRENT_GIT_READS) {
    gate.active++;
  } else {
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const i = gate!.queue.indexOf(wake);
        if (i >= 0) gate!.queue.splice(i, 1);
        reject(signal!.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      gate!.queue.push(wake);
    });
  }
  try {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    return await fn();
  } finally {
    const next = gate.queue.shift();
    if (next) next();
    else {
      gate.active--;
      if (gate.active === 0 && machineGates.get(m) === gate) machineGates.delete(m);
    }
  }
}

type Query = Record<string, string | number | boolean | string[] | undefined>;

async function get<T>(m: string, action: string, q: Query, signal?: AbortSignal): Promise<T> {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === false || v === '') continue;
    if (Array.isArray(v)) for (const x of v) p.append(k, x);
    else p.set(k, v === true ? '1' : String(v));
  }
  return answer<T>(await request(`${base(m)}/${action}?${p}`, signal ? { cache: 'no-store', signal } : { cache: 'no-store' }), failure);
}

async function post<T = { output?: string }>(m: string, action: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const init = jsonInit('POST', body);
  return answer<T>(await request(`${base(m)}/${action}`, signal ? { ...init, cache: 'no-store', signal } : init), failure);
}

/** Where a blob comes from: the working tree, the index, HEAD or a
 * revision (with parent: its parent's). */
export type Source = 'worktree' | 'index' | 'head' | string;

export const gitApi = {
  repo: (m: string, path: string, signal?: AbortSignal) => get<RepoInfo>(m, 'repo', { path }, signal),
  status: (m: string, repo: string, signal?: AbortSignal) => get<Status>(m, 'status', { repo }, signal),
  log: (m: string, repo: string, o: { skip?: number; limit?: number; branches?: string[]; remotes?: boolean; signal?: AbortSignal } = {}) =>
    get<LogPage>(m, 'log', { repo, skip: o.skip, limit: o.limit, branch: o.branches, remotes: o.remotes }, o.signal),
  show: (m: string, repo: string, rev: string, o: { parent?: number; rev2?: string; noFiles?: boolean; signal?: AbortSignal } = {}) =>
    get<Shown>(m, 'show', { repo, rev, parent: o.parent, rev2: o.rev2, noFiles: o.noFiles }, o.signal),
  verifyIndex: (m: string, repo: string, path: string, signal: AbortSignal) =>
    get<{ verifiedIndex: true; blob: Blob }>(m, 'blob', { repo, path, source: 'index', verify: 1 }, signal),
  blob: (m: string, repo: string, path: string, source: Source, parent?: number, signal?: AbortSignal, maxBytes?: number) =>
    get<Blob>(m, 'blob', { repo, path, source, parent, maxBytes }, signal),
  /** The URL of a file's bytes in the index, HEAD or a revision (not the
   * working tree: the file route), typed by its name, its ETag the blob's
   * id; the hub refuses one over 64 MiB (413). */
  rawUrl: (m: string, repo: string, path: string, source: Exclude<Source, 'worktree'>, parent?: number) => {
    const q = new URLSearchParams({ repo, path, source });
    if (parent) q.set('parent', String(parent));
    return `${base(m)}/raw?${q}`;
  },
  branches: (m: string, repo: string, signal?: AbortSignal) => get<Branch[]>(m, 'branches', { repo }, signal),
  tags: (m: string, repo: string, signal?: AbortSignal) => get<Tag[]>(m, 'tags', { repo }, signal),
  stashes: (m: string, repo: string, signal?: AbortSignal) => get<Stash[]>(m, 'stashes', { repo }, signal),
  watch: (m: string, repo: string, signal?: AbortSignal) => get<Watch>(m, 'watch', { repo }, signal),
  /** The repositories below dir, a directory in none (with hidden: also
   * below directories named with a leading "."). */
  repos: (m: string, dir: string, o: { hidden?: boolean; signal?: AbortSignal } = {}) =>
    get<ReposBelow>(m, 'repos', { dir, hidden: o.hidden }, o.signal),
  /** The changes of repositories counted (at most 64; a read with a body). */
  summaries: (m: string, repos: string[], signal?: AbortSignal) => post<Summary[]>(m, 'summaries', { repos }, signal),
  /** Atomically writes staged text to the Git index with CAS and safe worktree sync. */
  writeIndex: (m: string, repo: string, path: string, body: WriteIndexParams, signal?: AbortSignal) =>
    post<WriteIndexResult>(m, 'writeIndex', { ...body, repo, path }, signal),
  /** A change (Params of plugins/git/protocol.ts). */
  run: (m: string, repo: string, action: string, params: Record<string, unknown> = {}) => post(m, action, { ...params, repo }),
  /** The hunks the user marked reviewed in the review queue, kept on the hub
   * (plugins/git/hub/reviewed.ts). */
  reviewed: (m: string, repo: string, signal?: AbortSignal) => get<{ marks: ReviewMark[] }>(m, 'reviewed', { repo }, signal),
  markReviewed: (m: string, repo: string, marks: Omit<ReviewMark, 'at'>[]) => post<{ ok: true }>(m, 'reviewed', { repo, marks }),
  unmarkReviewed: async (m: string, repo: string, marks: HunkRef[]) =>
    answer<{ removed: number }>(await request(`${base(m)}/reviewed`, jsonInit('DELETE', { repo, marks })), failure),
};

/** A hunk the review queue names: its file and its changed lines' hash
 * (@host/hunks), whatever commit it is in. */
export interface HunkRef {
  path: string;
  contentHash: string;
}

/** A hunk marked reviewed: the commit it was marked in and when (ms). */
export interface ReviewMark extends HunkRef {
  commit: string;
  at: number;
}
