// Splitting the review's files into requests the hub accepts
// (backend/features/ai/protocol.ts reviewRunSchema); the hunks themselves are
// lib/hunks.ts's.
import type { ReviewFileInput } from './api';

export const MAX_FILES_PER_REQ = 32;
export const MAX_HUNKS_PER_FILE = 64;
export const MAX_TOTAL_HUNKS_PER_REQ = 128;
export const MAX_BATCH_JSON_BYTES = 384 << 10;

/** Splits review file inputs into bounded chunks that stay within Hub protocol
 * limits (<= MAX_FILES_PER_REQ files, <= MAX_HUNKS_PER_FILE hunks per file,
 * <= MAX_TOTAL_HUNKS_PER_REQ hunks total, <= MAX_BATCH_JSON_BYTES JSON),
 * keeping each file path unique per chunk. Used by both single-file DiffReview
 * (cache hydration & reviewFile) and multi-file BatchReview. */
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
      if (cur.length >= MAX_FILES_PER_REQ || curBytes + sz > MAX_BATCH_JSON_BYTES || cur.some((x) => x.path === f.path)) flush();
      cur.push(f);
      curBytes += sz;
      continue;
    }
    let idx = 0;
    while (idx < f.hunks.length) {
      if (cur.some((x) => x.path === f.path)) flush();
      const slice: ReviewFileInput['hunks'] = [];
      let sliceBytes = enc.encode(f.path).byteLength + 96;
      while (idx < f.hunks.length && slice.length < MAX_HUNKS_PER_FILE) {
        const h = f.hunks[idx]!;
        const hb = enc.encode(JSON.stringify(h)).byteLength;
        const wouldExceedHunks = curHunks + slice.length + 1 > MAX_TOTAL_HUNKS_PER_REQ;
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
        cur.length >= MAX_FILES_PER_REQ ||
        curHunks + slice.length > MAX_TOTAL_HUNKS_PER_REQ ||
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
