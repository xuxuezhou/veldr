// Diff hunk extraction and deterministic SHA-256 hashing: a hunk's identity.
// One algorithm for the AI review of the open diff (plugins/ai/DiffReview.tsx,
// from the diff editor's models), for batch review of unopened files
// (plugins/ai/BatchReview.tsx, from blobs) and for Git's review queue, whose
// marks on the hub name hunks by it (plugins/git/ReviewPane.tsx): Myers line matching with leading/trailing whitespace ignored,
// as Monaco's diff editor shows changes by default (ignoreTrimWhitespace), so
// a whitespace-only edit is no hunk.
//
// A hunk's identity is its file's path and its normalized changed lines
// (line endings as LF, trailing whitespace dropped): staging it, or moving
// it by lines added or removed elsewhere, keeps its contentHash and hunkId
// (and the hub's cached explanation, tasks/review.ts); the same change in
// another file gets another hunkId (the hub keys its cache by path too).
// Identical hunks of one file are told apart by `~2`, `~3`… in their order.
import { matchLines } from './lineDiff';
import { sliceUtf8Head, sliceUtf8Tail } from './utf8';

export const MAX_REVIEW_HUNK_BYTES = 16 << 10;
export const MAX_REVIEW_HUNK_LINES = 200;
export const MAX_REVIEW_CONTEXT_BYTES = 4 << 10;
const CONTEXT_LINES = 5;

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

export function splitLines(s: string): string[] {
  if (s === '') return [];
  return s.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
}

/** Pure-JS fallback SHA-256 (used only if crypto.subtle is unavailable, e.g. non-secure HTTP or jsdom). */
function sha256Fallback(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
    0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
    0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
    0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
    0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
    0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const W = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15]!, 7) ^ rotr(W[i - 15]!, 18) ^ (W[i - 15]! >>> 3);
      const s1 = rotr(W[i - 2]!, 17) ^ rotr(W[i - 2]!, 19) ^ (W[i - 2]! >>> 10);
      W[i] = (W[i - 16]! + s0 + W[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25);
      const ch = (e! & f!) ^ (~e! & g!);
      const t1 = (h! + S1 + ch + K[i]! + W[i]!) >>> 0;
      const S0 = rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22);
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d! + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0]! + a!) >>> 0;
    H[1] = (H[1]! + b!) >>> 0;
    H[2] = (H[2]! + c!) >>> 0;
    H[3] = (H[3]! + d!) >>> 0;
    H[4] = (H[4]! + e!) >>> 0;
    H[5] = (H[5]! + f!) >>> 0;
    H[6] = (H[6]! + g!) >>> 0;
    H[7] = (H[7]! + h!) >>> 0;
  }
  return Array.from(H, (x) => x.toString(16).padStart(8, '0')).join('');
}

export async function sha256Hex(text: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
      return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      // Fallback below
    }
  }
  return sha256Fallback(text);
}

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
  if (a.length === b.length && a.every((l, i) => l === b[i])) return [];

  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;

  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);
  const matched = matchLines(midA, midB);
  if (!matched) {
    return [
      {
        originalStartLineNumber: midA.length ? pre + 1 : pre,
        originalEndLineNumber: midA.length ? pre + midA.length : 0,
        modifiedStartLineNumber: midB.length ? pre + 1 : pre,
        modifiedEndLineNumber: midB.length ? pre + midB.length : 0,
      },
    ];
  }

  const out: RawLineChange[] = [];
  let ai = 0;
  let bi = 0;
  while (ai < midA.length || bi < midB.length) {
    if (bi < midB.length && matched[bi] === ai) {
      ai++;
      bi++;
      continue;
    }
    const startA = ai;
    const startB = bi;
    while (bi < midB.length && matched[bi] === -1) bi++;
    const nextA = bi < midB.length ? matched[bi]! : midA.length;
    ai = nextA;
    const lenA = ai - startA;
    const lenB = bi - startB;
    out.push({
      originalStartLineNumber: lenA ? pre + startA + 1 : pre + startA,
      originalEndLineNumber: lenA ? pre + ai : 0,
      modifiedStartLineNumber: lenB ? pre + startB + 1 : pre + startB,
      modifiedEndLineNumber: lenB ? pre + bi : 0,
    });
  }
  return out;
}

/** A hunk's id: its path and content, `~n` for the n-th identical hunk (n ≥ 2). */
export async function reviewHunkId(path: string, contentHash: string, occurrence = 1): Promise<string> {
  const base = `h-${(await sha256Hex(`${path}\0${contentHash}`)).slice(0, 16)}`;
  return occurrence > 1 ? `${base}~${occurrence}` : base;
}

/** Builds structured, hashed ReviewHunks of a file's two versions: the same
 * for the open diff and for batch review (see the header). */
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
