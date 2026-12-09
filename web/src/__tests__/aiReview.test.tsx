// @vitest-environment jsdom
// Git hunk-by-hunk AI review: hunk identity (hunks.ts), the review cards'
// view zones (DiffReview.tsx ReviewZones), where the cache shows and
// clears (DiffReview's toolbar and cards, BatchReview's header), reviews
// that go on while their pane is away (diffReviews.ts), and the review
// queue's one sentence per hunk (HunkSentence.tsx).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { builtinDefaults, useSettings } from '../settings';
import { useStore } from '../state/store';
import { gitApi } from '../plugins/git/api';
import { definePlugins } from '../plugins/registry';
import { aiPlugin } from '../plugins/ai';
import { BatchReviewButton, loadBatchBlobPair } from '../plugins/ai/BatchReview';
import { HunkSentence } from '../plugins/ai/HunkSentence';
import {
  CARD_ORDINAL,
  cachedBadge,
  classifyReviewTexts,
  DiffHunkOverlay,
  DiffToolbarReview,
  HEADER_ORDINAL,
  headerAfterLine,
  relativeAge,
  reviewSource,
  ReviewZones,
  ZONE_MAX_PX,
  ZONE_MIN_PX,
  type ZoneEditor,
} from '../plugins/ai/DiffReview';
import { MAX_DIFF_BYTES, MAX_DIFF_LINE_LENGTH } from '../plugins/files/quickDiff';
import { computeRawLineChanges, extractReviewHunks, hunkKey, type ReviewHunk } from '../lib/hunks';
import { aiApi, type ReviewRunResponse } from '../plugins/ai/api';
import {
  diffReview,
  IDLE_MS,
  MAX_IDLE,
  resetDiffReviews,
  reviewKey,
  startReview,
  updateDiffReview,
  useDiffReviews,
  watchDiffReview,
} from '../plugins/ai/diffReviews';
import { useAi } from '../plugins/ai/state';
import { useProviders } from '../ai/providers';
import { teardown } from './teardown';
import { useDialog } from '../dialog';
import { t } from '../i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const flush = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

const waitUntil = async (fn: () => void) => {
  await vi.waitFor(
    async () => {
      await flush();
      fn();
    },
    { timeout: 5000 },
  );
};

const ready = { ready: true, provider: 'openai' as const, model: 'gpt-4.1-mini', cloud: true };
const status = {
  tasks: {
    commit: ready,
    review: ready,
    explain: ready,
    translate: ready,
    polish: ready,
    complete: { ready: false, provider: 'local_llama_fim' as const, model: '', cloud: false },
    speech: { ready: false, provider: 'local_speech' as const, model: '', cloud: false },
  },
  providers: [],
  engines: { llama: { available: false }, speech: { available: false } },
  models: [],
  cache: { entries: 0, bytes: 0, maxBytes: 1 << 30, ttlDays: 30 },
};

/** A ResizeObserver whose observations the test reports. */
class FakeResizeObserver {
  static all: FakeResizeObserver[] = [];
  readonly targets = new Set<Element>();
  constructor(private readonly cb: ResizeObserverCallback) {
    FakeResizeObserver.all.push(this);
  }
  observe(el: Element) {
    this.targets.add(el);
  }
  unobserve(el: Element) {
    this.targets.delete(el);
  }
  disconnect() {
    this.targets.clear();
  }
  static resize(el: Element) {
    for (const ro of FakeResizeObserver.all) if (ro.targets.has(el)) ro.cb([{ target: el } as ResizeObserverEntry], ro as never);
  }
}

const setHeight = (el: HTMLElement, px: number) => Object.defineProperty(el, 'offsetHeight', { configurable: true, get: () => px });

/** A modified editor's view zones as Monaco keeps them. */
function fakeZoneEditor() {
  const zones = new Map<string, { afterLineNumber: number; heightInPx?: number; domNode: HTMLElement }>();
  const log = { added: [] as string[], removed: [] as string[], laidOut: [] as string[] };
  let next = 1;
  const editor: ZoneEditor = {
    changeViewZones: (cb) =>
      cb({
        addZone: (z) => {
          const id = `z${next++}`;
          zones.set(id, z as never);
          log.added.push(id);
          return id;
        },
        removeZone: (id) => {
          zones.delete(id);
          log.removed.push(id);
        },
        layoutZone: (id) => {
          log.laidOut.push(id);
        },
      }),
  };
  return { editor, zones, log };
}

/** A diff editor over two texts, with Monaco's zones and decorations: the
 * cards' zones in `zones`, the hunks' header rows apart in `heads`. */
function fakeDiffEditor(texts: { left: string; right: string }, lineChanges: unknown[] = []) {
  const { editor: zoneEditor, zones, log } = fakeZoneEditor();
  const heads = new Map<
    string,
    { afterLineNumber: number; ordinal?: number; heightInPx?: number; suppressMouseDown?: boolean; domNode: HTMLElement }
  >();
  let nextHead = 1;
  const mod = {
    changeViewZones: (cb: Parameters<ZoneEditor['changeViewZones']>[0]) =>
      zoneEditor.changeViewZones((acc) =>
        cb({
          ...acc,
          addZone: (z) => {
            if (!z.domNode.classList.contains('ai-hunk-head')) return acc.addZone(z);
            const id = `h${nextHead++}`;
            heads.set(id, z as never);
            return id;
          },
          removeZone: (id) => (heads.has(id) ? void heads.delete(id) : acc.removeZone(id)),
          layoutZone: (id) => (heads.has(id) ? undefined : acc.layoutZone(id)),
        }),
      ),
    getModel: () => ({ getValue: () => texts.right }),
    revealLineInCenter: vi.fn(),
  };
  const diff = {
    // Not consulted: hunks come from the models' texts.
    getLineChanges: () => lineChanges,
    getOriginalEditor: () => ({ getModel: () => ({ getValue: () => texts.left }) }),
    getModifiedEditor: () => mod,
  };
  const monaco = {
    Range: class {
      constructor(
        public a: number,
        public b: number,
        public c: number,
        public d: number,
      ) {}
    },
    editor: { EditorOption: { lineHeight: 75 } },
  };
  /** The hunks' chips, top to bottom. */
  const chips = () =>
    [...heads.values()].sort((a, b) => a.afterLineNumber - b.afterLineNumber).map((z) => z.domNode.querySelector('button')!);
  return { diff, monaco, zones, log, heads, chips };
}

const ctxOf = (f: ReturnType<typeof fakeDiffEditor>, texts: { left: string; right: string }, diffVersion = 1) => ({
  machine: 'local',
  pane: 'p1',
  repo: '/repo',
  path: 'src/a.ts',
  mode: 'worktree' as const,
  binary: false,
  tooLarge: false,
  ready: true,
  inline: false,
  fold: true,
  leftText: texts.left,
  rightText: texts.right,
  monaco: f.monaco as never,
  editor: f.diff as never,
  diffVersion,
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const reviewResponse = (items: unknown[]) =>
  json({ task: 'review', provider: 'openai', model: 'gpt-4.1-mini', promptVersion: 'v1', items, durationMs: 1 });
const filesResponse = (files: Array<{ path: string; entries: number }>) =>
  json({
    totalEntries: files.reduce((n, f) => n + f.entries, 0),
    totalBytes: 0,
    maxBytes: 1 << 30,
    ttlDays: 30,
    scopes: [],
    files: files.map((f) => ({ ...f, bytes: 100 * f.entries, lastAccessedAt: 1 })),
    filesTruncated: false,
  });

const cachedItem = (h: ReviewHunk, summary: string, createdAt = Date.now() - 3 * 3_600_000) => ({
  path: 'src/a.ts',
  hunkId: h.hunkId,
  contentHash: h.contentHash,
  status: 'cached',
  summary,
  model: 'gpt-4.1-mini',
  createdAt,
});

beforeEach(() => {
  definePlugins([aiPlugin]);
  const values: Record<string, { value: unknown; source: 'default' | 'global' }> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) values[k] = { value: v, source: 'default' };
  values['plugins.ai.enabled'] = { value: true, source: 'global' };
  useSettings.setState({ values: values as never, viewOnly: false });
  useAi.setState({ status: status as never, statusLoading: false, statusError: undefined, overlay: undefined });
  useStore.setState({ viewOnly: false });
  FakeResizeObserver.all = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() =>
  teardown(
    () => act(async () => root.unmount()),
    () => host.remove(),
    () => resetDiffReviews(),
    () => vi.useRealTimers(),
    () => vi.unstubAllGlobals(),
    () => vi.restoreAllMocks(),
  ),
);

const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
const text = (lines: string[]) => lines.join('\n') + '\n';
/** base with `line 10` replaced (the change X) and, optionally, lines inserted at the top. */
const withX = (lines: string[]) => lines.map((l) => (l === 'line 10' ? 'line ten' : l));

/** The confirmation shown says message; it is accepted. */
async function confirmShown(message: string) {
  await vi.waitFor(() => expect(useDialog.getState().current?.kind).toBe('confirm'));
  const req = useDialog.getState().current;
  expect(req?.kind === 'confirm' && req.message).toBe(message);
  await act(async () => {
    useDialog.setState({ current: undefined });
    if (req?.kind === 'confirm') req.resolve(true);
  });
}

describe('hunk identity', () => {
  it('keeps a hunk’s id and hashes when its lines move, and changes its id in another file', async () => {
    const [h] = await extractReviewHunks({ path: 'src/a.ts', leftText: text(base), rightText: text(withX(base)) });
    const shifted = ['import x;', 'import y;', 'import z;', ...base];
    const moved = await extractReviewHunks({ path: 'src/a.ts', leftText: text(shifted), rightText: text(withX(shifted)) });
    expect(moved).toHaveLength(1);
    expect(moved[0]!.newStart).toBe(h!.newStart + 3);
    expect(moved[0]!.hunkId).toBe(h!.hunkId);
    expect(moved[0]!.contentHash).toBe(h!.contentHash);
    expect(h!.hunkId).toMatch(/^h-[a-f0-9]{16}$/);

    const [other] = await extractReviewHunks({ path: 'src/b.ts', leftText: text(base), rightText: text(withX(base)) });
    expect(other!.contentHash).toBe(h!.contentHash);
    expect(other!.hunkId).not.toBe(h!.hunkId);
  });

  it('gives the same change the same hashes unstaged and staged, also when other edits stay unstaged nearby', async () => {
    // The working tree has X (line 10) and Y (two lines after it); HEAD and the index have neither.
    const worktree = withX(base).map((l) => (l === 'line 12' ? 'line twelve' : l));
    const unstagedBefore = await extractReviewHunks({ path: 'src/a.ts', leftText: text(base), rightText: text(worktree) });
    // `git add -p` stages X only: the staged diff is HEAD → index (X), the unstaged one index → worktree (Y).
    const index = withX(base);
    const staged = await extractReviewHunks({ path: 'src/a.ts', leftText: text(base), rightText: text(index) });
    const unstagedAfter = await extractReviewHunks({ path: 'src/a.ts', leftText: text(index), rightText: text(worktree) });

    const x = unstagedBefore.find((h) => h.diffText === '-line 10\n+line ten')!;
    const y = unstagedBefore.find((h) => h.diffText === '-line 12\n+line twelve')!;
    expect(staged).toHaveLength(1);
    expect([staged[0]!.hunkId, staged[0]!.contentHash]).toEqual([x.hunkId, x.contentHash]);
    expect(unstagedAfter).toHaveLength(1);
    expect([unstagedAfter[0]!.hunkId, unstagedAfter[0]!.contentHash]).toEqual([y.hunkId, y.contentHash]);
    // Their surroundings differ (prompt context only).
    expect(staged[0]!.contextHash).not.toBe(x.contextHash);
  });

  it('makes no hunk of whitespace-only edits or line endings, and hashes changed lines without trailing whitespace', async () => {
    expect(computeRawLineChanges('a\n  b\nc\n', 'a\n\tb   \nc\n')).toEqual([]);
    expect(await extractReviewHunks({ path: 'a.ts', leftText: 'a\r\nb\r\nc\r\n', rightText: 'a\nb\nc\n' })).toEqual([]);
    expect(computeRawLineChanges('a\n  b\n', 'a\nb\n', { ignoreTrimWhitespace: false })).toHaveLength(1);

    const [crlf] = await extractReviewHunks({ path: 'a.ts', leftText: 'x\r\nold  \r\ny\r\n', rightText: 'x\r\nnew\t\r\ny\r\n' });
    const [lf] = await extractReviewHunks({ path: 'a.ts', leftText: 'x\nold\ny\n', rightText: 'x\nnew\ny\n' });
    expect(crlf!.diffText).toBe('-old\n+new');
    expect([crlf!.hunkId, crlf!.contentHash]).toEqual([lf!.hunkId, lf!.contentHash]);

    // A re-indented line beside a real change stays out of the hunk.
    const [mixed] = await extractReviewHunks({ path: 'a.ts', leftText: 'a\n  keep\nold\nz\n', rightText: 'a\n    keep\nnew\nz\n' });
    expect(mixed!.diffText).toBe('-old\n+new');
  });

  it('tells identical hunks of one file apart by ~2, ~3 in order', async () => {
    const left = 'a\nb\nc\nd\ne\n';
    const right = 'a\nLOG\nb\nc\nLOG\nd\ne\nLOG\n';
    const hunks = await extractReviewHunks({ path: 'a.ts', leftText: left, rightText: right });
    expect(hunks).toHaveLength(3);
    expect(new Set(hunks.map((h) => h.contentHash)).size).toBe(1);
    expect(hunks[1]!.hunkId).toBe(`${hunks[0]!.hunkId}~2`);
    expect(hunks[2]!.hunkId).toBe(`${hunks[0]!.hunkId}~3`);
  });

  it('gives the open diff and batch review the same hunks for the same texts', async () => {
    const texts = {
      left: text(base),
      right: text(
        withX(base)
          .map((l) => (l === 'line 20' ? '  line 20' : l))
          .concat('added'),
      ),
    };
    const bodies: Array<{ cacheOnly?: boolean; scope: string; files: Array<{ hunks: unknown[] }> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.body) return filesResponse([]);
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      return reviewResponse([]);
    });
    // Monaco's own line changes (here deliberately wrong) do not decide the hunks.
    const f = fakeDiffEditor(texts, [
      { originalStartLineNumber: 1, originalEndLineNumber: 30, modifiedStartLineNumber: 1, modifiedEndLineNumber: 31 },
    ]);
    await act(async () => root.render(createElement(DiffHunkOverlay, { ctx: ctxOf(f, texts) })));
    await waitUntil(() => expect(bodies.some((b) => b.cacheOnly && b.scope === 'file')).toBe(true));
    const fromDiff = bodies.find((b) => b.scope === 'file')!.files[0]!.hunks;

    vi.spyOn(gitApi, 'blob').mockImplementation(async (_m, _r, _p, source) =>
      source === 'head' ? { exists: true, text: texts.left, size: 1 } : { exists: true, text: texts.right, size: 1 },
    );
    await act(async () =>
      root.render(createElement(BatchReviewButton, { machine: 'local', repo: '/repo', mode: 'staged', files: [{ path: 'src/a.ts' }] })),
    );
    await act(async () => (host.querySelector('button') as HTMLButtonElement).click());
    await waitUntil(() => expect(bodies.some((b) => b.cacheOnly && b.scope === 'batch')).toBe(true));
    const fromBatch = bodies.find((b) => b.scope === 'batch')!.files[0]!.hunks;

    expect(fromDiff).toHaveLength(2);
    expect(fromBatch).toEqual(fromDiff);
  });
});

describe('review view zones', () => {
  it('adds, moves and removes only what changed, and fits each zone to its card', () => {
    const { editor, zones, log } = fakeZoneEditor();
    const heights = new Map<string, number>();
    const rz = new ReviewZones(editor, heights);
    expect(
      rz.sync([
        { key: 'a', afterLine: 3, estimate: 100 },
        { key: 'b', afterLine: 9, estimate: 100 },
      ]),
    ).toBe(true);
    expect(log.added).toEqual(['z1', 'z2']);
    const nodeA = rz.nodes()[0]!.domNode;

    // b moves, c opens, a stays as it is.
    expect(
      rz.sync([
        { key: 'a', afterLine: 3, estimate: 100 },
        { key: 'b', afterLine: 12, estimate: 100 },
        { key: 'c', afterLine: 20, estimate: 100 },
      ]),
    ).toBe(true);
    expect(log.added).toEqual(['z1', 'z2', 'z3']);
    expect(log.removed).toEqual([]);
    expect(log.laidOut).toEqual(['z2']);
    expect(zones.get('z2')!.afterLineNumber).toBe(12);
    expect(rz.nodes()[0]!.domNode).toBe(nodeA);
    // Nothing changed: nothing touched.
    expect(
      rz.sync([
        { key: 'a', afterLine: 3, estimate: 100 },
        { key: 'b', afterLine: 12, estimate: 100 },
        { key: 'c', afterLine: 20, estimate: 100 },
      ]),
    ).toBe(false);
    expect(log.laidOut).toEqual(['z2']);

    // The card's height (plus the host's padding) is the zone's, from when it is attached.
    const card = document.createElement('div');
    nodeA.appendChild(card);
    setHeight(card, 150);
    rz.cardRef('a')(card);
    expect(zones.get('z1')!.heightInPx).toBe(160);
    expect(rz.cardRef('a')).toBe(rz.cardRef('a'));

    // Markdown rendering late grows the card: the zone follows, up to its maximum.
    setHeight(card, 900);
    FakeResizeObserver.resize(card);
    expect(zones.get('z1')!.heightInPx).toBe(ZONE_MAX_PX);
    setHeight(card, 20);
    FakeResizeObserver.resize(card);
    expect(zones.get('z1')!.heightInPx).toBe(ZONE_MIN_PX);
    // Not laid out (a folded region): the height stays.
    setHeight(card, 0);
    FakeResizeObserver.resize(card);
    expect(zones.get('z1')!.heightInPx).toBe(ZONE_MIN_PX);

    // Closed and opened again: the measured height comes back at once.
    setHeight(card, 200);
    FakeResizeObserver.resize(card);
    rz.sync([
      { key: 'b', afterLine: 12, estimate: 100 },
      { key: 'c', afterLine: 20, estimate: 100 },
    ]);
    expect(log.removed).toEqual(['z1']);
    rz.sync([
      { key: 'a', afterLine: 3, estimate: 100 },
      { key: 'b', afterLine: 12, estimate: 100 },
      { key: 'c', afterLine: 20, estimate: 100 },
    ]);
    expect(zones.get('z4')!.heightInPx).toBe(210);

    rz.setWidth(500);
    expect(rz.nodes()[0]!.domNode.style.getPropertyValue('--ai-zone-card-max')).toBe('480px');
    rz.dispose();
    expect(zones.size).toBe(0);
  });

  it('keeps a wheel over a card that can scroll from the editor', () => {
    const { editor } = fakeZoneEditor();
    const rz = new ReviewZones(editor);
    rz.sync([{ key: 'a', afterLine: 1, estimate: 100 }]);
    const zoneNode = rz.nodes()[0]!.domNode;
    const editorDom = document.createElement('div');
    editorDom.appendChild(zoneNode);
    document.body.appendChild(editorDom);
    const card = document.createElement('div');
    card.style.overflowY = 'auto';
    const inner = document.createElement('p');
    card.appendChild(inner);
    zoneNode.appendChild(card);
    Object.defineProperty(card, 'scrollHeight', { configurable: true, get: () => 600 });
    Object.defineProperty(card, 'clientHeight', { configurable: true, get: () => 300 });
    rz.cardRef('a')(card);

    const seen = vi.fn();
    editorDom.addEventListener('wheel', seen);
    inner.dispatchEvent(new WheelEvent('wheel', { deltaY: 40, bubbles: true }));
    expect(seen).not.toHaveBeenCalled();
    // At its top, scrolling up belongs to the editor.
    inner.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }));
    expect(seen).toHaveBeenCalledTimes(1);
    rz.dispose();
    editorDom.remove();
  });

  it('opens cached cards in zones without re-creating the others when one closes or the diff moves', async () => {
    const texts = { left: 'a\noldA\nc\nd\noldB\nf\n', right: 'a\nnewA\nc\nd\nnewB\nf\n' };
    const hunks = await extractReviewHunks({ path: 'src/a.ts', leftText: texts.left, rightText: texts.right });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.body) return filesResponse([{ path: 'src/a.ts', entries: 2 }]);
      return reviewResponse(hunks.map((h, i) => cachedItem(h, `Explains ${i}`)));
    });
    const f = fakeDiffEditor(texts);
    await act(async () => root.render(createElement(DiffHunkOverlay, { ctx: ctxOf(f, texts) })));
    await waitUntil(() => expect(f.zones.size).toBe(2));
    expect(f.log.added).toHaveLength(2);
    const [first, second] = [...f.zones.values()];
    expect(first!.domNode.textContent).toContain('Explains 0');
    expect(second!.domNode.textContent).toContain('Explains 1');
    // The card renders as Markdown inside the zone and says it is cached and when, and which provider and model wrote it.
    expect(first!.domNode.querySelector('.ai-viewzone-card .markdown')).toBeTruthy();
    expect(first!.domNode.querySelector('.ai-review-cached')!.textContent).toBe(`Cached · ${relativeAge(Date.now() - 3 * 3_600_000)}`);
    expect(first!.domNode.querySelector('.ai-review-source')!.textContent).toBe('openai · gpt-4.1-mini');

    // Closing the first card removes its zone only.
    const close = [...first!.domNode.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Close')!;
    await act(async () => close.click());
    await waitUntil(() => expect(f.zones.size).toBe(1));
    expect(f.log.added).toHaveLength(2);
    expect([...f.zones.values()][0]).toBe(second);

    // Lines added above both: the open card's zone moves with its hunk, nothing is re-created.
    const moved = { left: 'top\n' + texts.left, right: 'top\n' + texts.right };
    Object.assign(texts, moved);
    await act(async () => root.render(createElement(DiffHunkOverlay, { ctx: ctxOf(f, moved, 2) })));
    await waitUntil(() => expect(second!.afterLineNumber).toBe(hunks[1]!.anchorLine + 1));
    expect(f.log.added).toHaveLength(2);
    expect(f.log.removed).toHaveLength(1);
  });
});

describe('review cache visibility', () => {
  it('cachedBadge says when, and nothing for fresh or joined explanations; every explanation names its provider and model', () => {
    const now = Date.parse('2026-11-29T12:00:00Z');
    const item = { path: 'a.ts', hunkId: 'h-1', contentHash: 'a'.repeat(64), summary: 's', provider: 'oai', model: 'gpt-4.1-mini' };
    expect(cachedBadge({ ...item, status: 'cached', createdAt: now - 2 * 86_400_000 }, now)!.label).toBe(
      `Cached · ${relativeAge(now - 2 * 86_400_000, now)}`,
    );
    expect(relativeAge(now - 2 * 86_400_000, now, 'en')).toBe('2 days ago');
    expect(relativeAge(now - 5 * 60_000, now, 'zh-CN')).toBe('5分钟前');
    expect(cachedBadge({ ...item, status: 'ok' }, now)).toBeUndefined();
    expect(cachedBadge({ ...item, status: 'joined' }, now)).toBeUndefined();
    // The provider by its name in the registry (its id when it is not listed).
    useProviders.setState({ providers: [{ id: 'oai', type: 'openai', name: 'Work OpenAI' } as never] });
    try {
      for (const status of ['ok', 'joined', 'cached'] as const)
        expect(reviewSource({ ...item, status })).toBe('Work OpenAI · gpt-4.1-mini');
      // An agent on its own default model that named none: the entry alone.
      expect(reviewSource({ ...item, status: 'ok', model: '' })).toBe('Work OpenAI');
      expect(reviewSource({ ...item, status: 'error', summary: undefined, reason: 'provider_error' })).toBeUndefined();
    } finally {
      useProviders.setState({ providers: [] });
    }
  });

  it('shows the file’s cached explanations in the toolbar and clears them', async () => {
    const texts = { left: 'a\nold\nc\n', right: 'a\nnew\nc\n' };
    const [h] = await extractReviewHunks({ path: 'src/a.ts', leftText: texts.left, rightText: texts.right });
    let entries = 3;
    const deletes: unknown[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method === 'DELETE') {
        deletes.push(JSON.parse(String(init.body)));
        const removed = entries;
        entries = 0;
        return json({ ok: true, removed });
      }
      if (!init?.body) {
        expect(String(url)).toBe('/api/p/ai/cache?machine=local&repo=%2Frepo&path=src%2Fa.ts');
        return filesResponse(entries ? [{ path: 'src/a.ts', entries }] : []);
      }
      return reviewResponse(entries ? [cachedItem(h!, 'Cached text')] : []);
    });
    const toast = vi.spyOn(useStore.getState(), 'toast');
    const f = fakeDiffEditor(texts);
    const ctx = ctxOf(f, texts);
    const render = () =>
      act(async () =>
        root.render(createElement(Fragment, null, createElement(DiffToolbarReview, { ctx }), createElement(DiffHunkOverlay, { ctx }))),
      );
    await render();
    const btn = () => host.querySelector('.ai-review-cache-btn') as HTMLButtonElement;
    await waitUntil(() => expect(btn().textContent).toBe('Cached 3'));
    expect(btn().disabled).toBe(false);
    expect(btn().title).toContain('3 cached explanations for this file');

    // Clearing asks first, naming how many go.
    await act(async () => btn().click());
    await confirmShown(t('ai.review.clearFileBody', { n: 3 }));
    await waitUntil(() => expect(btn().textContent).toBe('Cached 0'));
    expect(deletes).toEqual([{ scope: 'file', machine: 'local', repo: '/repo', path: 'src/a.ts' }]);
    expect(btn().disabled).toBe(true);
    expect(toast).toHaveBeenCalledWith('Cleared 3 cached explanations.');
    expect(f.zones.size).toBe(0);

    // A viewer sees the count but cannot clear.
    entries = 2;
    await act(async () => useStore.setState({ viewOnly: true }));
    await act(async () => root.unmount());
    root = createRoot(host);
    await render();
    await waitUntil(() => expect(btn().textContent).toBe('Cached 2'));
    expect(btn().disabled).toBe(true);
  });

  it('shows and clears the cached explanations of a batch’s files', async () => {
    vi.spyOn(gitApi, 'blob').mockImplementation(async (_m, _r, path, source) =>
      source === 'head' ? { exists: true, text: `a\nold ${path}\nc\n`, size: 1 } : { exists: true, text: `a\nnew ${path}\nc\n`, size: 1 },
    );
    let cached = 4;
    const deletes: Array<{ path: string }> = [];
    const gets: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method === 'DELETE') {
        const body = JSON.parse(String(init.body));
        deletes.push(body);
        cached = 0;
        return json({ ok: true, removed: 2 });
      }
      if (!init?.body) {
        gets.push(String(url));
        return filesResponse(
          cached
            ? [
                { path: 'src/a.ts', entries: 3 },
                { path: 'src/b.ts', entries: 1 },
              ]
            : [],
        );
      }
      const body = JSON.parse(String(init.body));
      const items = body.files.flatMap((file: { path: string; hunks: Array<{ hunkId: string; contentHash: string }> }) =>
        file.hunks.map((h) =>
          file.path === 'src/a.ts'
            ? {
                path: file.path,
                hunkId: h.hunkId,
                contentHash: h.contentHash,
                status: 'cached',
                summary: 'Old',
                model: 'm',
                createdAt: Date.now() - 60_000,
              }
            : body.cacheOnly
              ? { path: file.path, hunkId: h.hunkId, contentHash: h.contentHash, status: 'unavailable', reason: 'cache_miss' }
              : { path: file.path, hunkId: h.hunkId, contentHash: h.contentHash, status: 'joined', summary: 'Fresh', model: 'm' },
        ),
      );
      return reviewResponse(items);
    });
    await act(async () =>
      root.render(
        createElement(BatchReviewButton, {
          machine: 'local',
          repo: '/repo',
          mode: 'staged',
          files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }],
        }),
      ),
    );
    await act(async () => (host.querySelector('button') as HTMLButtonElement).click());
    const dialog = () => document.body.querySelector('[role="dialog"]') as HTMLElement;
    await waitUntil(() => expect(dialog().querySelector('.ai-batch-cache')?.textContent).toContain('4 cached'));
    expect(gets).toEqual(['/api/p/ai/cache?machine=local&repo=%2Frepo&path=src%2Fa.ts&path=src%2Fb.ts']);
    // The cached item says so; the joined one reads as reviewed; each names
    // the provider and model that wrote it, the header what the batch ran on.
    expect(dialog().textContent).toContain('Cached · 1 minute ago');
    expect(dialog().textContent).toContain('Reviewed');
    expect([...dialog().querySelectorAll('.ai-review-card .ai-review-source')].map((e) => e.textContent)).toEqual([
      'openai · m',
      'openai · m',
    ]);
    expect(dialog().querySelector('.ai-overlay-head .ai-review-source')!.textContent).toBe('openai · gpt-4.1-mini');
    // Items name their file and line, not internal ids.
    expect(dialog().textContent).toContain('src/a.ts:2');
    expect(dialog().textContent).not.toContain('h-');

    const clear = [...dialog().querySelectorAll('.ai-batch-cache button')].find((b) => b.textContent === 'Clear') as HTMLButtonElement;
    await act(async () => clear.click());
    await confirmShown(t('ai.review.clearBatchBody', { n: 4, files: 2 }));
    await waitUntil(() => expect(dialog().querySelector('.ai-batch-cache')?.textContent).toContain('0 cached'));
    expect(deletes.map((d) => d.path).sort()).toEqual(['src/a.ts', 'src/b.ts']);
    expect(dialog().textContent).not.toContain('Cached ·');
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  });
});

describe('reviews in the background', () => {
  const texts = { left: 'a\nold\nc\n', right: 'a\nnew\nc\n' };
  /** The hub: the cache holds nothing; a review waits until the test answers it. */
  function hub() {
    const pending: Array<{
      body: { scope: string; files: Array<{ hunks: ReviewHunk[] }> };
      signal: AbortSignal;
      answer(summary: string): void;
    }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.body) return filesResponse([]);
      const body = JSON.parse(String(init.body));
      const items = (status: string, summary?: string) =>
        body.files[0].hunks.map((h: ReviewHunk) => ({
          path: 'src/a.ts',
          hunkId: h.hunkId,
          contentHash: h.contentHash,
          status,
          ...(summary ? { summary, model: 'gpt-4.1-mini' } : { reason: 'cache_miss' }),
        }));
      if (body.cacheOnly) return reviewResponse(items('unavailable'));
      return new Promise<Response>((resolve, reject) => {
        const signal = init.signal as AbortSignal;
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        pending.push({ body, signal, answer: (summary) => resolve(reviewResponse(items('ok', summary))) });
      });
    });
    return pending;
  }
  const mount = async (pane: string) => {
    const f = fakeDiffEditor(texts);
    const ctx = { ...ctxOf(f, texts), pane };
    await act(async () =>
      root.render(createElement(Fragment, null, createElement(DiffToolbarReview, { ctx }), createElement(DiffHunkOverlay, { ctx }))),
    );
    return f;
  };
  const reviewButton = () => host.querySelector('.ai-diff-review-btn') as HTMLButtonElement;
  const remount = async () => {
    await act(async () => root.unmount());
    root = createRoot(host);
  };

  it('goes on while its pane is away and shows in a newly opened pane of the same diff', async () => {
    const pending = hub();
    await mount('p1');
    await waitUntil(() => expect(reviewButton().disabled).toBe(false));
    await act(async () => reviewButton().click());
    await waitUntil(() => expect(pending).toHaveLength(1));
    expect(pending[0]!.body.scope).toBe('file');
    expect(reviewButton().textContent).toBe('Cancel');

    // Another tab shows: the pane's components unmount, the review goes on.
    await remount();
    expect(pending[0]!.signal.aborted).toBe(false);
    await act(async () => pending[0]!.answer('Explained while away'));
    await flush();

    // A new pane of the same file shows what it brought, without asking again.
    const f = await mount('p2');
    await waitUntil(() => expect(f.zones.size).toBe(1));
    expect([...f.zones.values()][0]!.domNode.textContent).toContain('Explained while away');
    expect(reviewButton().textContent).toBe('Review File');
    expect(pending).toHaveLength(1);
  });

  it('shows a review still running when its pane comes back, and Cancel stops it', async () => {
    const pending = hub();
    await mount('p1');
    await waitUntil(() => expect(reviewButton().disabled).toBe(false));
    await act(async () => reviewButton().click());
    await waitUntil(() => expect(pending).toHaveLength(1));
    await remount();

    const f = await mount('p1');
    await waitUntil(() => expect(reviewButton().textContent).toBe('Cancel'));
    await waitUntil(() => expect(f.chips()[0]!.textContent).toBe('Generating…'));
    // One review of the file at a time: the pane does not start another.
    expect(pending).toHaveLength(1);

    await act(async () => reviewButton().click());
    expect(pending[0]!.signal.aborted).toBe(true);
    await waitUntil(() => expect(reviewButton().textContent).toBe('Review File'));
    expect(f.zones.size).toBe(0);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('runs one file review per diff, asks no hunk twice, and drops a diff idle for IDLE_MS', async () => {
    vi.useFakeTimers();
    const [h] = await extractReviewHunks({ path: 'src/a.ts', leftText: texts.left, rightText: texts.right });
    let answer!: (r: ReviewRunResponse) => void;
    const run = vi.spyOn(aiApi, 'runReview').mockImplementation(() => new Promise<ReviewRunResponse>((r) => (answer = r)));
    const ctx = { machine: 'local', repo: '/repo', path: 'src/a.ts', mode: 'worktree' as const };
    const key = reviewKey(ctx);
    // The pane is not part of the diff's identity.
    expect(key).toBe(reviewKey({ ...ctx, rev: undefined }));
    const req = { ...ctx, language: 'en', scope: 'file' as const, hunks: [h!] };
    const done = startReview(key, req);
    void startReview(key, req);
    void startReview(key, { ...req, scope: 'hunk' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(diffReview(key)).toMatchObject({ fileBusy: true, loadingKeys: new Set([hunkKey(h!.hunkId, h!.contentHash)]) });

    answer({
      task: 'review',
      provider: 'openai',
      model: 'm',
      promptVersion: 'v1',
      durationMs: 1,
      items: [{ path: 'src/a.ts', hunkId: h!.hunkId, contentHash: h!.contentHash, status: 'ok', summary: 'S' }],
    });
    await done;
    expect(diffReview(key)).toMatchObject({ fileBusy: false, wrote: 1 });
    expect(diffReview(key).expanded.has(hunkKey(h!.hunkId, h!.contentHash))).toBe(true);

    // Kept while a pane shows it, and IDLE_MS after the last one left.
    const leave = watchDiffReview(key);
    vi.advanceTimersByTime(2 * IDLE_MS);
    expect(diffReview(key).items).not.toEqual({});
    leave();
    vi.advanceTimersByTime(IDLE_MS - 1);
    expect(key in useDiffReviews.getState().diffs).toBe(true);
    vi.advanceTimersByTime(1);
    expect(key in useDiffReviews.getState().diffs).toBe(false);

    // Beyond MAX_IDLE idle diffs, the oldest go first.
    for (let i = 0; i <= MAX_IDLE; i++) {
      updateDiffReview(`d${i}`, (s) => ({ ...s, error: String(i) }));
      vi.advanceTimersByTime(1);
    }
    const left = Object.keys(useDiffReviews.getState().diffs);
    expect(left).toHaveLength(MAX_IDLE);
    expect(left).not.toContain('d0');
  });

  it('skips binary extensions before downloading pairs and guards oversized/minified blobs in BatchReview and DiffReview', async () => {
    // 1. loadBatchBlobPair skips known binary extensions without calling gitApi.blob.
    const blobSpy = vi.spyOn(gitApi, 'blob');
    const ac = new AbortController();
    const binPair = await loadBatchBlobPair({ machine: 'local', repo: '/repo', mode: 'staged' }, { path: 'assets/logo.png' }, ac.signal);
    expect(binPair).toEqual({ left: '', right: '', binary: true });
    expect(blobSpy).not.toHaveBeenCalled();

    // 2. Oversized or minified blobs returned by gitApi.blob are flagged tooLarge before hunk extraction.
    const minified = 'a'.repeat(MAX_DIFF_LINE_LENGTH + 5);
    blobSpy.mockResolvedValueOnce({ exists: true, text: '', size: 0 });
    blobSpy.mockResolvedValueOnce({ exists: true, text: minified, size: minified.length });
    const minPair = await loadBatchBlobPair({ machine: 'local', repo: '/repo', mode: 'staged' }, { path: 'dist/app.js' }, ac.signal);
    expect(minPair).toEqual({ left: '', right: '', tooLarge: true });

    blobSpy.mockResolvedValueOnce({ exists: true, text: 'x', size: 1 });
    blobSpy.mockResolvedValueOnce({ exists: true, text: 'y', size: MAX_DIFF_BYTES + 1 });
    const bigPair = await loadBatchBlobPair({ machine: 'local', repo: '/repo', mode: 'staged' }, { path: 'big.json' }, ac.signal);
    expect(bigPair).toEqual({ left: '', right: '', tooLarge: true });

    // 3. DiffHunkOverlay + DiffToolbarReview guard huge/minified/binary models without running extractReviewHunks or API calls.
    expect(classifyReviewTexts('ok\0bin', 'ok')).toBe('binary');
    expect(classifyReviewTexts(minified, 'x')).toBe('tooLarge');
    expect(classifyReviewTexts('a\n', 'b\n')).toBe('ok');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(filesResponse([]));
    const hugeTexts = { left: 'a', right: minified };
    const f = fakeDiffEditor(hugeTexts);
    const ctx = ctxOf(f, hugeTexts);
    await act(async () =>
      root.render(createElement(Fragment, null, createElement(DiffToolbarReview, { ctx }), createElement(DiffHunkOverlay, { ctx }))),
    );
    await flush();
    expect(host.querySelector('.ai-diff-unavail')).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// A hunk's chip sits in a header row of its own above the hunk (a view zone),
// not over the code: a content widget there covered the line's text.
describe('hunk header rows', () => {
  // One hunk at the top of the file (line 1 replaced) and one replacing line 10.
  const texts = { left: text(base), right: text(withX(base).map((l) => (l === 'line 1' ? 'line one' : l))) };

  it('gives each hunk a row above it, keeps its chip in place as its review runs, and puts the card below the diff’s own zones', async () => {
    let answer: ((summary: string) => void) | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.body) return filesResponse([]);
      const body = JSON.parse(String(init.body));
      if (body.cacheOnly) return reviewResponse([]);
      return new Promise<Response>((resolve) => {
        const h = body.files[0].hunks[0] as ReviewHunk;
        answer = (summary) =>
          resolve(reviewResponse([{ path: 'src/a.ts', hunkId: h.hunkId, contentHash: h.contentHash, status: 'ok', summary }]));
      });
    });
    const f = fakeDiffEditor(texts);
    await act(async () => root.render(createElement(DiffHunkOverlay, { ctx: ctxOf(f, texts) })));
    await waitUntil(() => expect(f.chips()).toHaveLength(2));
    const heads = [...f.heads.values()].sort((a, b) => a.afterLineNumber - b.afterLineNumber);
    // Above line 1 (after line 0) and above line 10; above the diff editor's own zones there.
    expect(heads.map((z) => [z.afterLineNumber, z.ordinal])).toEqual([
      [0, HEADER_ORDINAL],
      [9, HEADER_ORDINAL],
    ]);
    expect(heads.every((z) => (z.heightInPx ?? 0) >= 22)).toBe(true);
    // The editor leaves the rows' clicks to the chips (it would take the
    // mouse down of a zone that suppresses it: the cursor, the pointer).
    expect(heads.map((z) => z.suppressMouseDown)).toEqual([false, false]);

    const chip = f.chips()[1]!;
    expect(chip.textContent).toBe('Explain hunk');
    expect(chip.disabled).toBe(false);
    await act(async () => chip.click());
    await waitUntil(() => expect(chip.textContent).toBe('Generating…'));
    await act(async () => answer!('Spells ten out.'));
    await waitUntil(() => expect(chip.textContent).toBe('Hide review'));
    // The same row and chip all along: nothing re-created under the pointer.
    expect(f.chips()[1]).toBe(chip);
    expect(f.heads.size).toBe(2);
    // The card follows the hunk's last line, below a deletion's lines there.
    const [card] = [...f.zones.values()] as Array<{ afterLineNumber: number; ordinal?: number; domNode: HTMLElement }>;
    expect([card!.afterLineNumber, card!.ordinal]).toEqual([10, CARD_ORDINAL]);
    expect(card!.domNode.textContent).toContain('Spells ten out.');
    await act(async () => chip.click());
    await waitUntil(() => expect(f.zones.size).toBe(0));
    expect(chip.textContent).toBe('Show review');
  });

  it('places a deletion’s row and card where its lines were: above the first line for one at the top', async () => {
    const [top] = await extractReviewHunks({ path: 'a.ts', leftText: 'gone\na\nb\n', rightText: 'a\nb\n' });
    expect([top!.newStart, top!.newLines, headerAfterLine(top!), top!.anchorLine]).toEqual([0, 0, 0, 0]);
    const [mid] = await extractReviewHunks({ path: 'a.ts', leftText: 'a\ngone\nb\n', rightText: 'a\nb\n' });
    expect([headerAfterLine(mid!), mid!.anchorLine]).toEqual([1, 1]);
    const [added] = await extractReviewHunks({ path: 'a.ts', leftText: 'a\nb\n', rightText: 'a\nnew\nnewer\nb\n' });
    expect([headerAfterLine(added!), added!.anchorLine]).toEqual([1, 3]);
  });

  it('shows no rows where the review is not set up', async () => {
    useAi.setState({
      status: {
        ...status,
        tasks: { ...status.tasks, review: { ready: false, provider: 'openai', model: '', reason: 'not_configured', cloud: true } },
      } as never,
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(filesResponse([]));
    const f = fakeDiffEditor(texts);
    await act(async () =>
      root.render(
        createElement(
          Fragment,
          null,
          createElement(DiffToolbarReview, { ctx: ctxOf(f, texts) }),
          createElement(DiffHunkOverlay, { ctx: ctxOf(f, texts) }),
        ),
      ),
    );
    // Review File offers to set it up once the hunks are known.
    const reviewFile = () => host.querySelector('.ai-diff-review-btn') as HTMLButtonElement;
    await waitUntil(() => expect(reviewFile().disabled).toBe(false));
    expect(f.heads.size).toBe(0);
  });

  it('reveals a hunk a batch review jumps to at its line in this diff', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(filesResponse([]));
    const f = fakeDiffEditor(texts);
    const hunks = await extractReviewHunks({ path: 'src/a.ts', leftText: texts.left, rightText: texts.right });
    const { serviceRegistry, GitAiHooksService } = await import('../plugins/platform');
    // The batch read the hunk at line 3 (unsaved edits since): this diff has it at line 10.
    serviceRegistry.get(GitAiHooksService)!.requestDiffJump({
      machine: 'local',
      repo: '/repo',
      path: 'src/a.ts',
      mode: 'worktree',
      startLine: 3,
      hunkId: hunks[1]!.hunkId,
      contentHash: hunks[1]!.contentHash,
    });
    await act(async () => root.render(createElement(DiffHunkOverlay, { ctx: ctxOf(f, texts) })));
    await waitUntil(() => expect(f.diff.getModifiedEditor().revealLineInCenter).toHaveBeenCalledWith(10));
  });
});

describe('the batch review drawer', () => {
  it('closes on Escape as the other floats do, not while a menu takes the key; a cancelled batch says so', async () => {
    vi.spyOn(gitApi, 'blob').mockImplementation(async (_m, _r, _p, source) => ({
      exists: true,
      text: source === 'head' ? 'a\nold\n' : 'a\nnew\n',
      size: 1,
    }));
    // The cache probe waits: the batch runs until cancelled.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.body) return filesResponse([]);
      return new Promise<Response>((_resolve, reject) =>
        (init.signal as AbortSignal).addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))),
      );
    });
    await act(async () =>
      root.render(createElement(BatchReviewButton, { machine: 'local', repo: '/repo', mode: 'staged', files: [{ path: 'src/a.ts' }] })),
    );
    const button = () => host.querySelector('button') as HTMLButtonElement;
    const dialog = () => document.body.querySelector('[role="dialog"]') as HTMLElement | null;
    await act(async () => button().click());
    await waitUntil(() => expect(dialog()).not.toBeNull());

    // A menu the keyboard is in takes its Escape: the drawer stays.
    const menu = document.createElement('div');
    menu.className = 'context-menu';
    const item = document.createElement('button');
    menu.appendChild(item);
    document.body.appendChild(menu);
    await act(async () => item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(dialog()).not.toBeNull();
    menu.remove();

    // Cancel: nothing was reviewed, and the drawer says it was cancelled, not that nothing was found.
    await act(async () => button().click());
    await waitUntil(() => expect(dialog()!.textContent).toContain('Request cancelled.'));
    expect(dialog()!.textContent).not.toContain('No reviewable diff hunks');

    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(dialog()).toBeNull();
  });
});

describe('review queue sentences', () => {
  type RunParams = Parameters<typeof aiApi.runReview>[0];
  const sentence = (path: string, hunk: ReviewHunk) => createElement(HunkSentence, { machine: 'm', repo: '/r', rev: 'c1', path, hunk });

  it('asks for one sentence per hunk (brief), from the hub’s cache first and from the model only for what it lacks', async () => {
    const path = 'src/queue.ts';
    const [h1, h2] = await extractReviewHunks({
      path,
      leftText: text(base),
      rightText: text(withX(base).map((l) => (l === 'line 20' ? 'line twenty' : l))),
    });
    const calls: RunParams[] = [];
    vi.spyOn(aiApi, 'runReview').mockImplementation(async (p) => {
      calls.push(p);
      const items = p.files.flatMap((f) =>
        f.hunks.map((h) => {
          const at = { path: f.path, hunkId: h.hunkId, contentHash: h.contentHash };
          if (!p.cacheOnly) return { ...at, status: 'ok' as const, summary: 'Written now.' };
          return h.hunkId === h1!.hunkId
            ? { ...at, status: 'cached' as const, summary: 'From the cache.' }
            : { ...at, status: 'unavailable' as const, reason: 'cache_miss' };
        }),
      );
      return { task: 'review', provider: 'openai', model: 'm', promptVersion: 'brief-v1', durationMs: 1, items };
    });
    await act(async () => root.render(createElement(Fragment, null, sentence(path, h1!), sentence(path, h2!))));
    await vi.waitFor(() => expect(host.textContent).toContain('Written now.'));
    expect(host.textContent).toContain('From the cache.');
    expect(calls.map((c) => [c.brief, c.cacheOnly ?? false, c.files.flatMap((f) => f.hunks.map((h) => h.hunkId))])).toEqual([
      [true, true, [h1!.hunkId, h2!.hunkId]],
      [true, false, [h2!.hunkId]],
    ]);
    // Shown again, a hunk asks nothing.
    await act(async () => root.render(sentence(path, h2!)));
    expect(host.textContent).toBe('Written now.');
    expect(calls).toHaveLength(2);
  });

  it('says how to set it up when no model is chosen for review, and asks nothing', async () => {
    const [h] = await extractReviewHunks({ path: 'src/setup.ts', leftText: text(base), rightText: text(withX(base)) });
    useAi.setState({
      status: { ...status, tasks: { ...status.tasks, review: { ...ready, ready: false, reason: 'not_configured' } } } as never,
    });
    const run = vi.spyOn(aiApi, 'runReview');
    const openSettings = vi.spyOn(useStore.getState(), 'openSettings').mockImplementation(() => {});
    await act(async () => root.render(sentence('src/setup.ts', h!)));
    const fix = host.querySelector<HTMLButtonElement>('button.link');
    expect(fix?.textContent).toBe(t('ai.error.not_configured'));
    await act(async () => fix!.click());
    await vi.waitFor(() => expect(openSettings).toHaveBeenCalledWith({ page: 'aiproviders', row: 'purpose.ai.review' }));
    expect(run).not.toHaveBeenCalled();
  });
});
