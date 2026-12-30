// Diff hunk extraction and deterministic SHA-256 hashing: a hunk's identity.
// One algorithm for the AI review of the open diff (plugins/ai/ui/DiffReview.tsx,
// from the diff editor's models), for batch review of unopened files
// (plugins/ai/ui/BatchReview.tsx, from blobs) and for Git's review queue, whose
// marks on the hub name hunks by it (plugins/git/ui/ReviewPane.tsx): Myers line
// matching with leading/trailing whitespace ignored, as Monaco's diff editor
// shows changes by default (ignoreTrimWhitespace), so a whitespace-only edit is
// no hunk.
//
// A hunk's identity is its file's path and its normalized changed lines
// (line endings as LF, trailing whitespace dropped): staging it, or moving
// it by lines added or removed elsewhere, keeps its contentHash and hunkId
// (and the hub's cached explanation, tasks/review.ts); the same change in
// another file gets another hunkId (the hub keys its cache by path too).
// Identical hunks of one file are told apart by `~2`, `~3`… in their order.
import { sha256Hex, sliceUtf8Head, sliceUtf8Tail } from '@workspace/client-core/bytes';
import { hasBinaryNul, isDiffSafeText, lineEdits, splitLines } from '@workspace/text/diff';

export const MAX_REVIEW_HUNK_BYTES = 16 << 10;
export const MAX_REVIEW_HUNK_LINES = 200;
export const MAX_REVIEW_CONTEXT_BYTES = 4 << 10;
const CONTEXT_LINES = 5;

/** Fast guard before running synchronous hunk extraction in open and batch reviews. */
export function classifyReviewTexts(left: string, right: string): 'ok' | 'binary' | 'tooLarge' {
  if (hasBinaryNul(left) || hasBinaryNul(right)) return 'binary';
  if (!isDiffSafeText(left) || !isDiffSafeText(right)) return 'tooLarge';
  return 'ok';
}

/** Composite key uniquely identifying a hunk in a diff snapshot. */
export function hunkKey(hunkId: string, contentHash: string): string {
  return `${hunkId}:${contentHash}`;
}

export interface RawLineChange {
  originalStartLineNumber: number;
  originalEndLineNumber: number;
  modifiedStartLineNumber: number;
  modifiedEndLineNumber: number;
}

export interface ReviewHunk {
  /** `h-` and 16 hex digits of sha256(path NUL contentHash), `~n` for the
   * n-th identical hunk of the file. */
  hunkId: string;
  /** sha256 of the normalized changed lines (`-` deleted, then `+` added). */
  contentHash: string;
  /** sha256 of the path and the surrounding lines (prompt context only,
   * not part of the hub's cache key). */
  contextHash: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** The modified editor's line the hunk's card follows: its last added
   * line, or the line its deletion follows (0: the top of the file). */
  anchorLine: number;
  /** 1-based first line in the modified editor for glyph/widget placement. */
  startLine: number;
  diffText: string;
  contextBefore?: string;
  contextAfter?: string;
  tooLarge: boolean;
}

export { splitLines };

/** A line as a hunk's identity sees it: no trailing whitespace (nor CR). */
export function normalizeLine(line: string): string {
  return line.trimEnd();
}

/** Computes Monaco-compatible RawLineChange[] from two texts with Myers line
 * matching. Lines equal but for leading/trailing whitespace match (Monaco's
 * diff editor default, ignoreTrimWhitespace), unless `ignoreTrimWhitespace`
 * is false. */
export function computeRawLineChanges(leftText: string, rightText: string, o: { ignoreTrimWhitespace?: boolean } = {}): RawLineChange[] {
  const key = o.ignoreTrimWhitespace === false ? (l: string) => l : (l: string) => l.trim();
  const a = splitLines(leftText).map(key);
  const b = splitLines(rightText).map(key);
  return lineEdits(a, b).changes.map(({ before, after, removed, added }) => ({
    originalStartLineNumber: removed ? before + 1 : before,
    originalEndLineNumber: removed ? before + removed : 0,
    modifiedStartLineNumber: added ? after + 1 : after,
    modifiedEndLineNumber: added ? after + added : 0,
  }));
}

/** A hunk's id: its path and content, `~n` for the n-th identical hunk (n ≥ 2). */
export async function reviewHunkId(path: string, contentHash: string, occurrence = 1): Promise<string> {
  const base = `h-${(await sha256Hex(`${path}\0${contentHash}`)).slice(0, 16)}`;
  return occurrence > 1 ? `${base}~${occurrence}` : base;
}

/** Builds structured, hashed ReviewHunks of a file's two versions: the same
 * for the open diff, batch review and the review queue (see the header). */
export async function extractReviewHunks(o: { path: string; leftText: string; rightText: string }): Promise<ReviewHunk[]> {
  const left = splitLines(o.leftText);
  const right = splitLines(o.rightText);
  const changes = computeRawLineChanges(o.leftText, o.rightText);
  const enc = new TextEncoder();
  const hunks: ReviewHunk[] = [];
  const seen = new Map<string, number>();

  for (const ch of changes) {
    const oldLines = ch.originalEndLineNumber === 0 ? 0 : Math.max(0, ch.originalEndLineNumber - ch.originalStartLineNumber + 1);
    const newLines = ch.modifiedEndLineNumber === 0 ? 0 : Math.max(0, ch.modifiedEndLineNumber - ch.modifiedStartLineNumber + 1);
    const oldStart = ch.originalStartLineNumber;
    const newStart = ch.modifiedStartLineNumber;

    const delLines = oldLines > 0 ? left.slice(oldStart - 1, oldStart - 1 + oldLines) : [];
    const addLines = newLines > 0 ? right.slice(newStart - 1, newStart - 1 + newLines) : [];
    // Hashed (and sent) normalized: a CRLF checkout or trailing blanks do not
    // make another hunk of the same change.
    const diffText = [...delLines.map((l) => '-' + normalizeLine(l)), ...addLines.map((l) => '+' + normalizeLine(l))].join('\n');

    // Anchors in the modified model: the hunk's first line, and the line its
    // card follows (its last added line, or the line a deletion follows).
    const newEnd = newLines > 0 ? newStart + newLines - 1 : newStart;
    const startLine = Math.max(1, newStart);
    const anchorLine = Math.max(0, newEnd);
    const beforeEnd = Math.max(0, newLines > 0 ? newStart - 1 : newStart);
    const beforeStart = Math.max(0, beforeEnd - CONTEXT_LINES);
    const afterStart = newLines > 0 ? newEnd : newStart;
    const afterEnd = Math.min(right.length, afterStart + CONTEXT_LINES);

    const contextBefore = sliceUtf8Tail(right.slice(beforeStart, beforeEnd).join('\n'), MAX_REVIEW_CONTEXT_BYTES) || undefined;
    const contextAfter = sliceUtf8Head(right.slice(afterStart, afterEnd).join('\n'), MAX_REVIEW_CONTEXT_BYTES) || undefined;

    const tooLarge = enc.encode(diffText).length > MAX_REVIEW_HUNK_BYTES || oldLines + newLines > MAX_REVIEW_HUNK_LINES;
    // The full text is hashed even when only its head is sent.
    const [contentHash, contextHash] = await Promise.all([
      sha256Hex(diffText),
      sha256Hex(JSON.stringify([o.path, contextBefore ?? '', contextAfter ?? ''])),
    ]);
    const occurrence = (seen.get(contentHash) ?? 0) + 1;
    seen.set(contentHash, occurrence);

    hunks.push({
      hunkId: await reviewHunkId(o.path, contentHash, occurrence),
      contentHash,
      contextHash,
      oldStart,
      oldLines,
      newStart,
      newLines,
      startLine,
      anchorLine,
      diffText: tooLarge ? sliceUtf8Head(diffText, 256) : diffText,
      contextBefore,
      contextAfter,
      tooLarge,
    });
  }
  return hunks;
}
