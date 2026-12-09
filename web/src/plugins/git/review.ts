// Git's review queue (docs/features/31-git.md#review-queue): the changes of
// the current branch's history, hunk by hunk (lib/hunks.ts), each either to
// review or reviewed. The user's marks are on the hub (gitApi.reviewed) and
// name a hunk by its path and content hash, never its commit: a change
// reviewed before a rebase or a cherry-pick stays reviewed in its new commit,
// and the same change in two commits is one mark.
//
// The pane (ReviewPane.tsx) draws what sections() makes of the commits read
// so far and the marks; a move (a mark or an unmark of some hunks) is what
// the pane applies, sends and undoes.
import { extractReviewHunks, type ReviewHunk } from '../../lib/hunks';
import { hasBinaryNul, isDiffSafeText, MAX_DIFF_BYTES } from '../../lib/lineDiff';
import { gitApi, type Blob, type Commit, type HunkRef, type ReviewMark } from './api';

/** The commits of a page of the history (merges left out of it). */
export const PAGE = 50;
/** The files of a commit whose hunks are read; the rest are a note. */
export const MAX_FILES = 40;
/** The hunks of a commit shown; the files past them are a note. */
export const MAX_HUNKS = 200;
/** The bytes of a commit's file versions read, in all. */
export const MAX_BYTES = 4 << 20;

/** A hunk of a commit, as a row of the queue. */
export interface QueueHunk {
  /** The commit and the hunk's id in it: unique among the rows. */
  id: string;
  rev: string;
  path: string;
  hunk: ReviewHunk;
}

/** A file of a commit the queue shows no hunks of, and why. */
export interface Skipped {
  path: string;
  why: 'binary' | 'too_large';
}

/** What is known of a commit's hunks. */
export type CommitHunks =
  { state: 'loading' } | { state: 'error'; error: string } | { state: 'ready'; hunks: QueueHunk[]; skipped: Skipped[]; more: number };

/** A commit under one of the sections, with the hunks it shows there. */
export interface Group {
  commit: Commit;
  hunks: QueueHunk[];
  /** Loading or failed (only under Unreviewed). */
  state: CommitHunks['state'];
  error?: string;
  skipped: Skipped[];
  /** The commit's files not read (past MAX_FILES or MAX_HUNKS). */
  more: number;
}

/** The marks the user holds, by markKey. */
export type Marks = ReadonlyMap<string, ReviewMark>;

export const markKey = (r: HunkRef): string => `${r.path}\0${r.contentHash}`;

/** A row's mark, as the hub keeps it. */
export const refOf = (h: QueueHunk): HunkRef => ({ path: h.path, contentHash: h.hunk.contentHash });

const EMPTY: Blob = { exists: false, text: '', size: 0 };

/** A file's two versions as text, or why there is no text diff of them. */
function texts(l: Blob, r: Blob): { left: string; right: string } | Skipped['why'] {
  if (l.binary || r.binary) return 'binary';
  if (l.tooLarge || r.tooLarge || l.size > MAX_DIFF_BYTES || r.size > MAX_DIFF_BYTES) return 'too_large';
  const left = l.exists ? l.text : '';
  const right = r.exists ? r.text : '';
  if (hasBinaryNul(left) || hasBinaryNul(right)) return 'binary';
  if (!isDiffSafeText(left) || !isDiffSafeText(right)) return 'too_large';
  return { left, right };
}

/** A commit's hunks against its first parent: at most MAX_FILES files,
 * MAX_HUNKS hunks and MAX_BYTES of their versions; the files read without
 * hunks are named with why, those not read counted. */
export async function loadCommit(m: string, repo: string, rev: string, signal?: AbortSignal): Promise<CommitHunks> {
  const shown = await gitApi.show(m, repo, rev, { signal });
  const hunks: QueueHunk[] = [];
  const skipped: Skipped[] = [];
  let bytes = 0;
  let read = 0;
  for (const f of shown.files) {
    if (read >= MAX_FILES || hunks.length >= MAX_HUNKS) break;
    read++;
    if (f.binary || f.submodule) {
      skipped.push({ path: f.path, why: 'binary' });
      continue;
    }
    if (bytes > MAX_BYTES) {
      skipped.push({ path: f.path, why: 'too_large' });
      continue;
    }
    // The first parent's version is none for a file the commit added.
    const [l, r] = await Promise.all([
      gitApi.blob(m, repo, f.orig ?? f.path, rev, 1, signal).catch(() => EMPTY),
      gitApi.blob(m, repo, f.path, rev, undefined, signal),
    ]);
    bytes += l.size + r.size;
    const pair = texts(l, r);
    if (typeof pair === 'string') {
      skipped.push({ path: f.path, why: pair });
      continue;
    }
    for (const hunk of await extractReviewHunks({ path: f.path, leftText: pair.left, rightText: pair.right }))
      hunks.push({ id: `${rev}:${hunk.hunkId}`, rev, path: f.path, hunk });
  }
  return { state: 'ready', hunks, skipped, more: shown.files.length - read };
}

/** The queue's two sections: under Unreviewed each commit with a hunk not
 * marked (and those still loading or failed), with those hunks; under
 * Reviewed each commit with a marked hunk, with those. A commit's files
 * without hunks go with it where nothing is left to review of it. */
export function sections(
  commits: readonly Commit[],
  loaded: Readonly<Record<string, CommitHunks>>,
  marks: Marks,
): { unreviewed: Group[]; reviewed: Group[] } {
  const unreviewed: Group[] = [];
  const reviewed: Group[] = [];
  for (const commit of commits) {
    const known = loaded[commit.hash] ?? { state: 'loading' };
    if (known.state !== 'ready') {
      unreviewed.push({
        commit,
        hunks: [],
        state: known.state,
        error: known.state === 'error' ? known.error : undefined,
        skipped: [],
        more: 0,
      });
      continue;
    }
    const todo = known.hunks.filter((h) => !marks.has(markKey(refOf(h))));
    const done = known.hunks.filter((h) => marks.has(markKey(refOf(h))));
    const notes = { skipped: known.skipped, more: known.more };
    const none = { skipped: [], more: 0 };
    if (todo.length) unreviewed.push({ commit, hunks: todo, state: 'ready', ...notes });
    if (done.length || !todo.length) reviewed.push({ commit, hunks: done, state: 'ready', ...(todo.length ? none : notes) });
  }
  return { unreviewed, reviewed };
}

/** A mark or an unmark of hunks: what the pane applies, sends and undoes. */
export interface Move {
  kind: 'mark' | 'unmark';
  marks: ReviewMark[];
}

/** The move that marks rows reviewed now (each mark once). */
export function markMove(rows: readonly QueueHunk[], now = Date.now()): Move {
  const marks = new Map<string, ReviewMark>();
  for (const h of rows) marks.set(markKey(refOf(h)), { ...refOf(h), commit: h.rev, at: now });
  return { kind: 'mark', marks: [...marks.values()] };
}

/** The move that takes the marks off rows (as they were, for its undo). */
export function unmarkMove(rows: readonly QueueHunk[], held: Marks): Move {
  const marks = new Map<string, ReviewMark>();
  for (const h of rows) {
    const m = held.get(markKey(refOf(h)));
    if (m) marks.set(markKey(m), m);
  }
  return { kind: 'unmark', marks: [...marks.values()] };
}

/** The move that undoes a move. */
export const inverse = (mv: Move): Move => ({ kind: mv.kind === 'mark' ? 'unmark' : 'mark', marks: mv.marks });

/** The marks after a move. */
export function applyMove(held: Marks, mv: Move): Map<string, ReviewMark> {
  const next = new Map(held);
  for (const m of mv.marks) {
    if (mv.kind === 'mark') next.set(markKey(m), m);
    else next.delete(markKey(m));
  }
  return next;
}

/** Sends a move to the hub. */
export function sendMove(m: string, repo: string, mv: Move): Promise<unknown> {
  return mv.kind === 'mark'
    ? gitApi.markReviewed(
        m,
        repo,
        mv.marks.map(({ path, contentHash, commit }) => ({ path, contentHash, commit })),
      )
    : gitApi.unmarkReviewed(
        m,
        repo,
        mv.marks.map(({ path, contentHash }) => ({ path, contentHash })),
      );
}
