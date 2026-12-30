// Splitting AI review requests into Hub-bounded chunks. Hunk extraction and
// deterministic hashing live in @host/hunks (renderer/src/lib/hunks.ts) so
// both the AI plugin and Git's review queue name hunks identically.
import { type ReviewFileInput, MAX_REVIEW_FILES, MAX_REVIEW_HUNKS_PER_FILE, MAX_REVIEW_TOTAL_HUNKS } from '../shared/contract.ts';

export {
  classifyReviewTexts,
  computeRawLineChanges,
  extractReviewHunks,
  hunkKey,
  normalizeLine,
  reviewHunkId,
  splitLines,
  type RawLineChange,
  type ReviewHunk,
} from '@host/hunks';

export const MAX_BATCH_JSON_BYTES = 384 << 10;

/** Splits review file inputs into bounded chunks that stay within Hub protocol
 * limits (<= MAX_REVIEW_FILES files, <= MAX_REVIEW_HUNKS_PER_FILE hunks per file,
 * <= MAX_REVIEW_TOTAL_HUNKS hunks total, <= MAX_BATCH_JSON_BYTES JSON),
 * keeping each file path unique per chunk. Used by single-file DiffReview
 * (cache hydration & reviewFile), multi-file BatchReview, and HunkSentence. */
export function chunkReviewFiles(files: readonly ReviewFileInput[]): ReviewFileInput[][] {
  const enc = new TextEncoder();
  const chunks: ReviewFileInput[][] = [];
  let cur: ReviewFileInput[] = [];
  let curHunks = 0;
  let curBytes = 256;

  const flush = () => {
    if (cur.length > 0) {
      chunks.push(cur);
      cur = [];
      curHunks = 0;
      curBytes = 256;
    }
  };

  for (const f of files) {
    if (f.hunks.length === 0) {
      const sz = enc.encode(JSON.stringify(f)).byteLength;
      if (cur.length >= MAX_REVIEW_FILES || curBytes + sz > MAX_BATCH_JSON_BYTES || cur.some((x) => x.path === f.path)) flush();
      cur.push(f);
      curBytes += sz;
      continue;
    }
    let idx = 0;
    while (idx < f.hunks.length) {
      if (cur.some((x) => x.path === f.path)) flush();
      const slice: ReviewFileInput['hunks'] = [];
      let sliceBytes = enc.encode(f.path).byteLength + 96;
      while (idx < f.hunks.length && slice.length < MAX_REVIEW_HUNKS_PER_FILE) {
        const h = f.hunks[idx]!;
        const hb = enc.encode(JSON.stringify(h)).byteLength;
        const wouldExceedHunks = curHunks + slice.length + 1 > MAX_REVIEW_TOTAL_HUNKS;
        const wouldExceedBytes = curBytes + sliceBytes + hb > MAX_BATCH_JSON_BYTES;
        if ((wouldExceedHunks || wouldExceedBytes) && (cur.length > 0 || slice.length > 0)) {
          break;
        }
        slice.push(h);
        sliceBytes += hb;
        idx++;
      }
      if (slice.length === 0) {
        flush();
        continue;
      }
      if (
        cur.length >= MAX_REVIEW_FILES ||
        curHunks + slice.length > MAX_REVIEW_TOTAL_HUNKS ||
        curBytes + sliceBytes > MAX_BATCH_JSON_BYTES
      ) {
        flush();
      }
      cur.push({ ...f, hunks: slice });
      curHunks += slice.length;
      curBytes += sliceBytes;
    }
  }
  flush();
  return chunks;
}
