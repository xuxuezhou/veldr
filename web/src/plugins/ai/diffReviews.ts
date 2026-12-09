// The hunk reviews of a diff (DiffReview.tsx), kept outside its pane's
// component: that component unmounts whenever another tab, workspace or
// machine shows (unsaved.ts), and a review it ran went with it (its request
// aborted, which the hub takes for a cancel: routes.ts links a task to its
// request). Here a review runs until it ends, is cancelled (Cancel, the
// plugin turned off) or the hub's time limit for reviews ends it, and what
// it brought shows when a pane of the same diff (machine, repository, file,
// mode and revisions) shows again, a newly opened one too; panes of one
// diff show one state.
//
// A diff runs one review of its file at a time, and a hunk being explained
// is not asked again. A diff that no pane shows and nothing runs for is
// idle: it is dropped IDLE_MS after, and beyond MAX_IDLE idle diffs the
// oldest go first. The hub's cache keeps what reviews wrote (not a viewer's
// reviews), which a pane reads again when it shows.

import { create } from 'zustand';
import type { GitDiffReviewContext } from '../platform';
import { aiApi, aiErrorText, type ReviewItemResult } from './api';
import { hunkKey, type ReviewHunk } from '../../lib/hunks';
import { chunkReviewFiles } from './hunks';

export interface DiffReviewState {
  /** Explanations by hunkKey(hunkId, contentHash). */
  items: Record<string, ReviewItemResult>;
  /** The hunks being explained. */
  loadingKeys: ReadonlySet<string>;
  /** Whether a review of the file runs. */
  fileBusy: boolean;
  error?: string;
  /** The hunks whose cards are open. */
  expanded: ReadonlySet<string>;
  /** Counts the answers that wrote fresh explanations to the hub's cache. */
  wrote: number;
}

export const EMPTY_REVIEW: DiffReviewState = { items: {}, loadingKeys: new Set(), fileBusy: false, expanded: new Set(), wrote: 0 };

/** How long a diff's reviews are kept once no pane shows it and nothing runs. */
export const IDLE_MS = 10 * 60_000;
/** The most idle diffs kept. */
export const MAX_IDLE = 16;

export type ReviewScope = 'hunk' | 'file';

/** A diff's identity: what its pane shows, not which pane. */
export function reviewKey(c: Pick<GitDiffReviewContext, 'machine' | 'repo' | 'path' | 'mode' | 'rev' | 'rev2' | 'parent'>): string {
  return [c.machine, c.repo, c.path, c.mode, c.rev ?? '', c.rev2 ?? '', c.parent ?? ''].join('\0');
}

export const useDiffReviews = create<{ diffs: Readonly<Record<string, DiffReviewState>> }>(() => ({ diffs: {} }));

/** A diff's review state, as panes show it. */
export function useDiffReview(key: string): DiffReviewState {
  return useDiffReviews((s) => s.diffs[key] ?? EMPTY_REVIEW);
}

export function diffReview(key: string): DiffReviewState {
  return useDiffReviews.getState().diffs[key] ?? EMPTY_REVIEW;
}

interface Run {
  scope: ReviewScope;
  keys: readonly string[];
}

interface Entry {
  /** The panes showing it. */
  viewers: number;
  runs: Map<AbortController, Run>;
  idleSince?: number;
  timer?: ReturnType<typeof setTimeout>;
}

const entries = new Map<string, Entry>();

function entryOf(key: string): Entry {
  let e = entries.get(key);
  if (!e) {
    e = { viewers: 0, runs: new Map() };
    entries.set(key, e);
  }
  return e;
}

function setState(key: string, fn: (s: DiffReviewState) => DiffReviewState) {
  useDiffReviews.setState((st) => ({ diffs: { ...st.diffs, [key]: fn(st.diffs[key] ?? EMPTY_REVIEW) } }));
}

/** Changes a diff's state (its cards, items read from the cache). */
export function updateDiffReview(key: string, fn: (s: DiffReviewState) => DiffReviewState) {
  entryOf(key);
  setState(key, fn);
  settle(key);
}

/** The hunks and the file review that the diff's running reviews ask for. */
function syncRuns(key: string, e: Entry) {
  const loading = new Set<string>();
  let fileBusy = false;
  for (const r of e.runs.values()) {
    for (const k of r.keys) loading.add(k);
    if (r.scope === 'file') fileBusy = true;
  }
  setState(key, (s) => ({ ...s, loadingKeys: loading, fileBusy }));
}

function drop(key: string) {
  const e = entries.get(key);
  if (e?.timer) clearTimeout(e.timer);
  entries.delete(key);
  useDiffReviews.setState((st) => {
    if (!(key in st.diffs)) return st;
    const diffs = { ...st.diffs };
    delete diffs[key];
    return { diffs };
  });
}

/** Marks a diff idle, or busy again, and drops the idle diffs beyond the bounds. */
function settle(key: string) {
  const e = entries.get(key);
  if (!e) return;
  if (e.timer) clearTimeout(e.timer);
  e.timer = undefined;
  if (e.viewers > 0 || e.runs.size > 0) {
    e.idleSince = undefined;
    return;
  }
  e.idleSince ??= Date.now();
  e.timer = setTimeout(() => drop(key), Math.max(0, e.idleSince + IDLE_MS - Date.now()));
  const idle = [...entries].filter(([, x]) => x.idleSince !== undefined).sort((a, b) => a[1].idleSince! - b[1].idleSince!);
  for (const [k] of idle.slice(0, Math.max(0, idle.length - MAX_IDLE))) drop(k);
}

/** A pane shows the diff while the returned function is not called. */
export function watchDiffReview(key: string): () => void {
  const e = entryOf(key);
  e.viewers++;
  settle(key);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    e.viewers--;
    settle(key);
  };
}

export interface ReviewRequest {
  machine: string;
  repo: string;
  path: string;
  mode: GitDiffReviewContext['mode'];
  rev?: string;
  rev2?: string;
  language: string;
  scope: ReviewScope;
  hunks: readonly ReviewHunk[];
}

/** Explains hunks of a diff: a hunk being explained is not asked again,
 * and a file review does not start while one runs. Resolves when it ends. */
export async function startReview(key: string, req: ReviewRequest): Promise<void> {
  const e = entryOf(key);
  if (req.scope === 'file' && [...e.runs.values()].some((r) => r.scope === 'file')) return;
  const loading = diffReview(key).loadingKeys;
  const hunks = req.hunks.filter((h) => !loading.has(hunkKey(h.hunkId, h.contentHash)));
  if (hunks.length === 0) return;
  const ac = new AbortController();
  e.runs.set(ac, { scope: req.scope, keys: hunks.map((h) => hunkKey(h.hunkId, h.contentHash)) });
  settle(key);
  setState(key, (s) => ({ ...s, error: undefined }));
  syncRuns(key, e);
  try {
    const chunks = chunkReviewFiles([{ path: req.path, mode: req.mode, rev: req.rev, rev2: req.rev2, hunks: [...hunks] }]);
    for (const chunk of chunks) {
      if (ac.signal.aborted) return;
      const res = await aiApi.runReview(
        { machine: req.machine, repo: req.repo, language: req.language, scope: req.scope, files: chunk },
        ac.signal,
      );
      if (ac.signal.aborted) return;
      const items: Record<string, ReviewItemResult> = {};
      const open: string[] = [];
      for (const it of res.items) {
        const hk = hunkKey(it.hunkId, it.contentHash);
        items[hk] = it;
        if (it.summary) open.push(hk);
      }
      // A fresh explanation was written to the hub's cache (not a viewer's).
      const wrote = res.items.some((it) => it.status === 'ok');
      setState(key, (s) => ({
        ...s,
        items: { ...s.items, ...items },
        expanded: open.length > 0 ? new Set([...s.expanded, ...open]) : s.expanded,
        wrote: wrote ? s.wrote + 1 : s.wrote,
      }));
    }
  } catch (err) {
    if (!ac.signal.aborted) setState(key, (s) => ({ ...s, error: aiErrorText(err) }));
  } finally {
    // Cancelled or dropped: already taken off.
    if (e.runs.delete(ac) && entries.get(key) === e) syncRuns(key, e);
    settle(key);
  }
}

/** Stops the diff's reviews. */
export function cancelDiffReview(key: string) {
  const e = entries.get(key);
  if (!e || e.runs.size === 0) return;
  const runs = [...e.runs.keys()];
  e.runs.clear();
  for (const ac of runs) ac.abort();
  syncRuns(key, e);
  settle(key);
}

/** Stops every review and forgets every diff (the plugin turned off; tests). */
export function resetDiffReviews() {
  for (const e of entries.values()) {
    if (e.timer) clearTimeout(e.timer);
    for (const ac of e.runs.keys()) ac.abort();
  }
  entries.clear();
  useDiffReviews.setState({ diffs: {} });
}
