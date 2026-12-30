// @vitest-environment jsdom
//
// Git's review queue (plugins/git/ui/ReviewPane.tsx) with the hub's routes
// stubbed: the branch's commits without merges, their hunks under
// Unreviewed, Space, Shift+Space and a sideways swipe moving them to
// Reviewed (and the mark sent to the hub), Undo by the keys and by the
// toast, the hub's marks independent of the commit, and each row's sentence
// from the AI plugin or a hint when it is off.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { t } from '@host/i18n';
import { extractReviewHunks } from '@host/hunks';
import { useStore } from '../../../../renderer/src/state/store';
import { GitAiHooksService, serviceRegistry, type GitHunkSummaryProps } from '@host/services';
import { isMac } from '@workspace/input/keys';
import { settle } from '@test/hub';
import { withPlugins } from '@test/plugins';
import { teardown } from '@test/teardown';
import { gitPlugin } from '..';
import { ReviewPane, SWIPE_PX } from '../ReviewPane';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROOT = '/r';
const C0 = '0'.repeat(40);
const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);
const MERGE = 'e'.repeat(40);
const commit = (hash: string, date: number, subject: string, ...parents: string[]) => ({
  hash,
  parents,
  author: 'Ann',
  email: 'a@x',
  date,
  subject,
});

const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
const text = (lines: string[]) => lines.join('\n') + '\n';
const edit = (at: Record<number, string>) => text(base.map((l, i) => at[i + 1] ?? l));
/** Each commit's files: their parent's text and their own. */
const FILES: Record<string, Record<string, [string, string]>> = {
  [C2]: { 'src/a.ts': [text(base), edit({ 5: 'five', 20: 'twenty' })] },
  [C1]: { 'src/b.ts': [text(base), edit({ 10: 'ten' })] },
};

describe('ReviewPane', () => {
  withPlugins([gitPlugin]);
  let host: HTMLDivElement;
  let root: Root;
  let marks: unknown[];
  let offHooks: (() => void) | undefined;
  const sent: Array<{ method: string; body: { repo: string; marks: Array<Record<string, string>> } }> = [];
  const flush = async () => {
    for (let i = 0; i < 6; i++) await act(async () => settle());
  };
  const pane = () => host.querySelector<HTMLElement>('.git-review')!;
  const rowsOf = (section: string) => [...host.querySelectorAll<HTMLElement>(`[data-section="${section}"] [data-hunk]`)];
  const pathOf = (row: HTMLElement) => row.querySelector('.git-review-path')!.getAttribute('data-path');
  const head = (section: string) => host.querySelector(`[data-section="${section}"] .git-review-head`)!;
  const key = async (init: KeyboardEventInit) => {
    await act(async () => pane().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })));
    await flush();
  };
  const hunksOf = (path: string, rev: string) =>
    extractReviewHunks({ path, leftText: FILES[rev]![path]![0], rightText: FILES[rev]![path]![1] });
  const mount = async () => {
    await act(async () =>
      root.render(
        createElement(ReviewPane, { m: 'm', pane: 'view:q', view: { id: 'q', plugin: 'git', kind: 'review', repo: ROOT }, focused: true }),
      ),
    );
    await flush();
  };

  beforeEach(() => {
    marks = [];
    sent.length = 0;
    offHooks = undefined;
    useStore.setState({ toasts: [] });
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://x');
      const action = url.pathname.split('/').pop()!;
      const q = url.searchParams;
      if (action === 'reviewed') {
        if (init?.method === 'POST' || init?.method === 'DELETE') {
          sent.push({ method: init.method, body: JSON.parse(String(init.body)) });
          return new Response('{"ok":true}');
        }
        return new Response(JSON.stringify({ marks }));
      }
      switch (action) {
        case 'log':
          expect(q.getAll('branch')).toEqual(['HEAD']);
          return new Response(
            JSON.stringify({
              commits: [commit(C2, 30, 'second', MERGE), commit(MERGE, 20, 'Merge topic', C1, C0), commit(C1, 10, 'first', C0)],
              more: false,
              branch: 'local',
            }),
          );
        case 'show':
          return new Response(
            JSON.stringify({
              base: '',
              target: q.get('rev'),
              files: Object.keys(FILES[q.get('rev')!] ?? {}).map((path) => ({ path, status: 'M' })),
            }),
          );
        case 'blob': {
          const side = FILES[q.get('source')!]![q.get('path')!]!;
          const body = q.get('parent') ? side[0] : side[1];
          return new Response(JSON.stringify({ exists: true, text: body, size: body.length }));
        }
      }
      return new Response('{}', { status: 404 });
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() =>
    teardown(
      () => act(async () => root.unmount()),
      () => host.remove(),
      () => offHooks?.(),
      () => vi.unstubAllGlobals(),
    ),
  );

  it('lists the branch’s commits without merges, their hunks to review', async () => {
    await mount();
    expect([...host.querySelectorAll('.git-review-commit-head .ellipsis')].map((e) => e.textContent)).toEqual(['second', 'first']);
    expect(rowsOf('unreviewed').map(pathOf)).toEqual(['src/a.ts', 'src/a.ts', 'src/b.ts']);
    expect(head('reviewed').textContent).toBe(t('git.review.reviewed') + '0');
    // The diff of a row opens under it.
    await act(async () => rowsOf('unreviewed')[2]!.click());
    expect(rowsOf('unreviewed')[2]!.querySelector('.git-review-diff .add')?.textContent).toBe('+ten');
  });

  it('Space marks the selected hunk reviewed, sends the mark and selects the next; the keys undo it', async () => {
    await mount();
    const [a1, a2] = await hunksOf('src/a.ts', C2);
    await key({ key: ' ' });
    expect(sent).toEqual([
      { method: 'POST', body: { repo: ROOT, marks: [{ path: 'src/a.ts', contentHash: a1!.contentHash, commit: C2 }] } },
    ]);
    expect(rowsOf('unreviewed')).toHaveLength(2);
    expect(head('reviewed').textContent).toBe(t('git.review.reviewed') + '1');
    expect(host.querySelector('.git-review-row.sel')!.getAttribute('data-hunk')).toBe(`${C2}:${a2!.hunkId}`);

    await key({ key: 'z', [isMac ? 'metaKey' : 'ctrlKey']: true });
    expect(sent[1]).toEqual({ method: 'DELETE', body: { repo: ROOT, marks: [{ path: 'src/a.ts', contentHash: a1!.contentHash }] } });
    expect(rowsOf('unreviewed')).toHaveLength(3);
  });

  it('Shift+Space marks the whole commit; the toast’s Undo moves it back; U moves a reviewed hunk back', async () => {
    await mount();
    await key({ key: ' ', shiftKey: true });
    expect(sent[0]!.body.marks.map((mk) => mk.path)).toEqual(['src/a.ts', 'src/a.ts']);
    expect(rowsOf('unreviewed').map(pathOf)).toEqual(['src/b.ts']);
    // The commit with nothing left to review is under Reviewed.
    await act(async () => (head('reviewed') as HTMLButtonElement).click());
    expect([...host.querySelectorAll('[data-section="reviewed"] .git-review-commit-head .ellipsis')].map((e) => e.textContent)).toEqual([
      'second',
    ]);

    const toast = useStore.getState().toasts.at(-1)!;
    expect(toast.msg).toBe(t('git.review.markedMany', { n: 2 }));
    // Clicking the toast takes focus from the queue; its Undo gives the keys back.
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => toast.action!.run());
    await flush();
    expect(sent[1]!.method).toBe('DELETE');
    expect(rowsOf('unreviewed')).toHaveLength(3);
    expect(document.activeElement).toBe(host.querySelector('.git-review'));

    // Marked again, then back with U from the Reviewed section.
    await key({ key: ' ' });
    await act(async () => rowsOf('reviewed')[0]!.click());
    await key({ key: 'u' });
    expect(sent.at(-1)!.method).toBe('DELETE');
    expect(rowsOf('reviewed')).toHaveLength(0);
  });

  it('a sideways swipe over a row slides it and, past the threshold, marks it reviewed; vertical strokes scroll', async () => {
    await mount();
    const [b] = await hunksOf('src/b.ts', C1);
    const row = rowsOf('unreviewed')[2]!;
    let ts = 1000;
    const wheel = (deltaX: number, deltaY = 0) => {
      const e = new WheelEvent('wheel', { deltaX, deltaY, bubbles: true, cancelable: true });
      Object.defineProperty(e, 'timeStamp', { value: ts });
      act(() => void row.dispatchEvent(e));
      return e;
    };
    expect(wheel(0, 30).defaultPrevented).toBe(false);
    ts += 120;
    const first = wheel(-SWIPE_PX / 2);
    expect(first.defaultPrevented).toBe(true);
    expect(row.style.transform).toBe(`translateX(${SWIPE_PX / 2}px)`);
    expect(sent).toEqual([]);
    wheel(-SWIPE_PX / 2);
    // Its momentum moves nothing more.
    wheel(-SWIPE_PX);
    await flush();
    expect(sent).toEqual([
      { method: 'POST', body: { repo: ROOT, marks: [{ path: 'src/b.ts', contentHash: b!.contentHash, commit: C1 }] } },
    ]);
    expect(rowsOf('unreviewed').map(pathOf)).toEqual(['src/a.ts', 'src/a.ts']);
  });

  it('a hunk marked in another commit (before a rebase) is reviewed here', async () => {
    const [b] = await hunksOf('src/b.ts', C1);
    marks = [{ path: 'src/b.ts', contentHash: b!.contentHash, commit: 'f'.repeat(40), at: 1 }];
    await mount();
    expect(rowsOf('unreviewed').map(pathOf)).toEqual(['src/a.ts', 'src/a.ts']);
    expect(head('reviewed').textContent).toBe(t('git.review.reviewed') + '1');
  });

  it('shows the AI plugin’s sentence for each row, or how to turn it on', async () => {
    await mount();
    expect(rowsOf('unreviewed')[0]!.querySelector('.git-review-sentence')!.textContent).toBe(t('git.review.aiOff'));
    const asked: GitHunkSummaryProps[] = [];
    const Sentence = (p: GitHunkSummaryProps) => {
      asked.push(p);
      return createElement('span', null, `why ${p.path}`);
    };
    await act(async () => {
      offHooks = serviceRegistry.peek(GitAiHooksService)?.register({ hunkSummary: Sentence });
    });
    expect(rowsOf('unreviewed').map((r) => r.querySelector('.git-review-sentence')!.textContent)).toEqual([
      'why src/a.ts',
      'why src/a.ts',
      'why src/b.ts',
    ]);
    const [b] = await hunksOf('src/b.ts', C1);
    expect(asked.find((p) => p.path === 'src/b.ts')).toMatchObject({
      machine: 'm',
      repo: ROOT,
      rev: C1,
      hunk: { contentHash: b!.contentHash },
    });
  });
});
