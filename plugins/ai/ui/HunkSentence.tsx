// One sentence per hunk for Git's review queue (plugins/git/ui/ReviewPane.tsx
// draws it through the hunkSummary hook): why the change was made and what
// it does, the hub's brief review (plugins/ai/hub/tasks/review.ts,
// brief: true). A row asks when it comes into view; the asks of GATHER_MS go
// out together, first to the hub's cache (cacheOnly) and then, for what it
// lacks, to the model, in requests the hub accepts (chunkReviewFiles). What
// came back is kept for the page's life (the last KEEP), so a row shown
// again asks nothing; a failure is asked again the next time.
import { useEffect, useState } from 'react';
import { locale } from '@host/i18n';
import type { ReviewHunk } from '@host/hunks';
import type { GitHunkSummaryProps } from '@host/services';
import { Spinner, Tooltip } from '@workspace/ui';
import type { ReviewFileInput } from '../shared/contract.ts';
import {
  aiApi,
  aiErrorText,
  fixedInSettings,
  notReadyTitle,
  openTaskSettings,
  reasonText,
  reviewItemText,
  type ReviewRunResponse,
} from './api';
import { chunkReviewFiles } from './hunks';
import { useAi } from './state';

const GATHER_MS = 60;
const KEEP = 2000;

/** A hunk's sentence, or why there is none (in the UI's words). */
export interface Brief {
  summary?: string;
  why?: string;
}

interface Ask {
  machine: string;
  repo: string;
  language: string;
  path: string;
  hunk: ReviewHunk;
  key: string;
  done: (b: Brief) => void;
}

const known = new Map<string, Brief>();
const asked = new Map<string, Promise<Brief>>();
let queue: Ask[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;

const keyOf = (a: Pick<Ask, 'machine' | 'repo' | 'language' | 'path'>, contentHash: string) =>
  [a.machine, a.repo, a.language, a.path, contentHash].join('\0');

/** The review's language for the UI's (as BatchReview asks). */
const reviewLanguage = () => (locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en');

function settle(a: Ask, b: Brief, keep: boolean) {
  asked.delete(a.key);
  if (keep) {
    known.set(a.key, b);
    if (known.size > KEEP) known.delete(known.keys().next().value!);
  }
  a.done(b);
}

/** Asks for a hunk's sentence; asks of the same hunk share one answer. */
export function askBrief(a: Omit<Ask, 'key' | 'done'>): Promise<Brief> {
  const key = keyOf(a, a.hunk.contentHash);
  const hit = known.get(key);
  if (hit) return Promise.resolve(hit);
  const pending = asked.get(key);
  if (pending) return pending;
  const p = new Promise<Brief>((done) => queue.push({ ...a, key, done }));
  asked.set(key, p);
  timer ??= setTimeout(() => void flush(), GATHER_MS);
  return p;
}

/** Each hunk once, under its file. Two asks of one hunk id are of one hunk
 * (the id is its path and content), which askBrief already made one. */
function filesOf(asks: readonly Ask[]): ReviewFileInput[] {
  const files = new Map<string, ReviewFileInput>();
  for (const { path, hunk: h } of asks) {
    let f = files.get(path);
    if (!f) files.set(path, (f = { path, hunks: [] }));
    f.hunks.push({
      hunkId: h.hunkId,
      contentHash: h.contentHash,
      contextHash: h.contextHash,
      oldStart: h.oldStart,
      oldLines: h.oldLines,
      newStart: h.newStart,
      newLines: h.newLines,
      diffText: h.diffText,
      contextBefore: h.contextBefore,
      contextAfter: h.contextAfter,
      tooLarge: h.tooLarge,
    });
  }
  return [...files.values()];
}

/** Sends the asks of one repository and language; with cacheOnly, returns
 * those the cache lacks. */
async function send(asks: readonly Ask[], cacheOnly: boolean): Promise<Ask[]> {
  const { machine, repo, language } = asks[0]!;
  const byItem = new Map(asks.map((a) => [`${a.path}\0${a.hunk.hunkId}`, a]));
  const misses: Ask[] = [];
  for (const files of chunkReviewFiles(filesOf(asks))) {
    const mine = files.flatMap((f) => f.hunks.map((h) => byItem.get(`${f.path}\0${h.hunkId}`)!));
    let res: ReviewRunResponse;
    try {
      res = await aiApi.runReview({ machine, repo, language, scope: 'batch', brief: true, cacheOnly, files });
    } catch (e) {
      for (const a of mine) settle(a, { why: aiErrorText(e) }, false);
      continue;
    }
    const answered = new Set<Ask>();
    for (const it of res.items) {
      const a = byItem.get(`${it.path}\0${it.hunkId}`);
      if (!a || answered.has(a)) continue;
      answered.add(a);
      if (it.summary) settle(a, { summary: it.summary }, true);
      else if (cacheOnly && it.reason === 'cache_miss') misses.push(a);
      // Binary or too large stays so; a failure is asked again.
      else settle(a, { why: reviewItemText(it.reason ?? 'provider_error', it.detail) }, it.status === 'unavailable');
    }
    for (const a of mine) if (!answered.has(a)) settle(a, { why: reasonText('provider_error') }, false);
  }
  return misses;
}

async function flush() {
  timer = undefined;
  const batch = queue;
  queue = [];
  const groups = new Map<string, Ask[]>();
  for (const a of batch) {
    const k = [a.machine, a.repo, a.language].join('\0');
    groups.set(k, [...(groups.get(k) ?? []), a]);
  }
  await Promise.all(
    [...groups.values()].map(async (asks) => {
      const misses = await send(asks, true);
      if (misses.length) await send(misses, false);
    }),
  );
}

export function HunkSentence({ machine, repo, path, hunk }: GitHunkSummaryProps) {
  const task = useAi((s) => s.status?.tasks.review);
  const language = reviewLanguage();
  const [brief, setBrief] = useState<Brief | undefined>(() => known.get(keyOf({ machine, repo, language, path }, hunk.contentHash)));
  useEffect(() => {
    const st = useAi.getState();
    if (!st.status) void st.refreshStatus();
  }, []);
  useEffect(() => {
    if (!task?.ready) return;
    let live = true;
    void askBrief({ machine, repo, language, path, hunk }).then((b) => live && setBrief(b));
    return () => {
      live = false;
    };
  }, [task?.ready, machine, repo, language, path, hunk]);

  if (task && !task.ready) {
    const reason = task.reason ?? 'not_configured';
    if (!fixedInSettings(reason)) return <span>{reasonText(reason)}</span>;
    return (
      <Tooltip content={notReadyTitle('review', reason)}>
        <button type="button" className="link" onClick={() => openTaskSettings('review')}>
          {reasonText(reason)}
        </button>
      </Tooltip>
    );
  }
  if (!brief) return <Spinner />;
  return brief.summary ? <span>{brief.summary}</span> : <span className="muted">{brief.why}</span>;
}
