// @vitest-environment jsdom
// Extended frontend coverage for Hub AI Assistant:
// - SettingsPage (privacy callout, model draft blur/Enter + validation, engine
//   fallback reasons, model manager + WS progress, machine/repo cache clear,
//   byTask + byModel usage tables)
// - UsagePanel AiUsageSummary link to AI Settings
// - DiffHunkOverlay (changeViewZones, gutter glyphs, (hunkId, contentHash)
//   stale drop, concurrent hunk clicks, reused DiffPane file switch reset)
// - BatchReviewButton (commit/compare loadPair, misses-only probe, chunking,
//   portaled Escape close, localized status badges, hunk jump + orig/untracked)
// - SpeechClient mic/AudioContext/WS teardown, SpeechButton unmount cancel,
//   global Escape during button-started recording, localized no_target error,
//   and HostBridge disable teardown (closeOverlay + cancel dictation).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// A dictation's recordings: the real client when a test gives it its
// microphone and socket, else one that records nothing.
vi.mock('../plugins/ai/speechClient', async (importOriginal) => {
  const real = await importOriginal<typeof import('../plugins/ai/speechClient')>();
  return {
    ...real,
    startSpeechSession: vi.fn(async (...a: Parameters<typeof real.startSpeechSession>) =>
      a[1]?.openSocket ? real.startSpeechSession(...a) : { stop: async (): Promise<string> => '', cancel: () => {} },
    ),
  };
});

vi.mock('../vt/pane', () => ({
  TermPane: class {
    attached = false;
    constructor(_h: HTMLElement, _c: HTMLCanvasElement, _t: HTMLTextAreaElement, o: Record<string, (...a: unknown[]) => void>) {
      const onProgram = o.onProgram as unknown as ((fn: (pid: number | undefined) => void) => () => void) | undefined;
      this.off = onProgram ? onProgram(() => {}) : () => {};
    }
    off: () => void;
    focus() {}
    setShown() {}
    setAppearance() {}
    type() {}
    paste() {}
    send() {}
    openFind() {}
    screenText() {
      return '';
    }
    scrollTo() {}
    dispose() {
      this.off();
    }
  },
}));

import { TerminalView } from '../components/TerminalView';
import { markComposerDictationActive, registerComposerDictationTarget, useConversationAiHooks } from '../conversation/aiHooks';
import { markTerminalDictationActive, registerTerminalDictationTarget, useTerminalAiHooks } from '../term/aiHooks';
import { useSettings, builtinDefaults, type SettingDef } from '../settings';
import { t } from '../i18n';
import { useDialog } from '../dialog';
import { HOLD_MS } from '../ui/HoldButton';
import { AiAgentPanel } from '../plugins/ai/AgentPanel';
import { useStore } from '../state/store';
import { useGitAiHooks } from '../plugins/git/aiHooks';
import { gitApi } from '../plugins/git/api';
import '../plugins/git/ops';
import { GitRepoService, serviceRegistry } from '../plugins/platform';
import { BatchReviewButton, chunkReviewFiles, loadBatchBlobPair } from '../plugins/ai/BatchReview';
import { DictationHud } from '../plugins/ai/DictationHud';
import { useDictation } from '../plugins/ai/dictation';
import { DiffHunkOverlay, DiffToolbarReview } from '../plugins/ai/DiffReview';
import { resetDiffReviews } from '../plugins/ai/diffReviews';
import { extractReviewHunks } from '../lib/hunks';
import { AiHostBridge } from '../plugins/ai/HostBridge';
import { pointAnchor, selectionMenuItems, type SelectionSurface } from '../selectionActions';
import { COMPLETE_DEFAULTS, createInlineCompleteManager } from '../plugins/ai/inlineComplete';
import { LocalModelsPanel } from '../plugins/ai/LocalModels';
import { AiSettingsPage } from '../plugins/ai/SettingsPage';
import { SpeechButton } from '../plugins/ai/SpeechButton';
import { startSpeechSession } from '../plugins/ai/speechClient';
import { useAi } from '../plugins/ai/state';
import { UsagePanel } from '../plugins/usage/UsagePanel';
import { useUsage } from '../plugins/usage/state';
import { definePlugins } from '../plugins/registry';
import { aiPlugin } from '../plugins/ai';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const flush = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

const waitUntil = async (fn: () => void) => {
  let lastErr: unknown;
  for (let i = 0; i < 40; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
    try {
      fn();
      return;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
};

function seedSettings(overrides: Record<string, unknown> = {}) {
  const values: Record<string, { value: unknown; source: 'default' | 'global' }> = {};
  for (const [k, v] of Object.entries(builtinDefaults)) values[k] = { value: v, source: 'default' };
  for (const [k, v] of Object.entries(overrides)) values[k] = { value: v, source: 'global' };
  useSettings.setState({ values: values as never, viewOnly: false });
}

const fullStatus = {
  tasks: {
    commit: { ready: true, provider: 'openai' as const, model: 'gpt-4.1-mini', cloud: true },
    review: { ready: true, provider: 'openai' as const, model: 'gpt-4.1-mini', cloud: true },
    explain: { ready: true, provider: 'openai' as const, model: 'gpt-4.1-mini', cloud: true },
    translate: { ready: true, provider: 'openai' as const, model: 'gpt-4.1-mini', cloud: true },
    polish: { ready: true, provider: 'openai' as const, model: 'gpt-4.1-mini', cloud: true },
    complete: { ready: false, provider: 'local_llama_fim' as const, model: '', reason: 'model_not_installed', cloud: false },
    speech: { ready: true, provider: 'local_speech' as const, model: 'sensevoice-int8', cloud: false },
  },
  providers: [
    { id: 'openai' as const, kind: 'api' as const, available: true, suggestedModels: ['gpt-4.1-mini', 'gpt-4.1'] },
    { id: 'sub_claude' as const, kind: 'subscription' as const, available: false, reason: 'cli_missing' },
  ],
  engines: {
    llama: { available: true, activeBackend: 'cpu' as const, fallback: true, fallbackReason: 'no CUDA driver' },
    speech: { available: false, reason: 'engine_unavailable' },
  },
  models: [
    {
      id: 'qwen2.5-coder-1.5b-fim' as const,
      role: 'fim' as const,
      title: 'Qwen2.5-Coder 1.5B FIM',
      version: 'v1',
      sizeBytes: 1024 * 1024,
      license: 'Apache-2.0',
      url: 'https://example.invalid/fim',
      sha256: 'a'.repeat(64),
      state: 'not_installed' as const,
    },
  ],
  cache: { entries: 3, bytes: 2048, maxBytes: 1024 * 1024 * 1024, ttlDays: 30 },
};

beforeEach(() => {
  definePlugins([aiPlugin]);
  seedSettings({
    'plugins.ai.enabled': true,
    'ai.commit.provider': 'openai',
    'ai.commit.model': 'gpt-4.1-mini',
    'purpose.ai.speech': 'local/sensevoice-int8',
  });
  useAi.setState({ status: fullStatus, statusLoading: false, statusError: undefined, overlay: undefined });
  useStore.setState({
    viewOnly: false,
    machines: { m1: { id: 'm1', label: 'Build Box', status: 'ready' } as never },
    order: ['m1'],
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    useDictation.getState().cancel();
    useAi.getState().closeOverlay();
    root.unmount();
  });
  host.remove();
  resetDiffReviews();
  vi.restoreAllMocks();
});

describe('AiSettingsPage & UsagePanel AiUsageSummary', () => {
  it("shows how commit messages are written, first after the models, with a language list like translation's", async () => {
    seedSettings({ 'plugins.ai.enabled': false });
    const def = (key: string, group: string, order: number, type: SettingDef['type'] = 'string'): SettingDef => ({
      key,
      type,
      default: '',
      scope: 'app',
      section: 'ai',
      group,
      order,
    });
    const defs = [
      def('ai.commit.format', 'aiCommit', 20, 'enum'),
      def('ai.commit.instructions', 'aiCommit', 21),
      def('ai.commit.language', 'aiCommit', 22),
      def('ai.commit.historyCommits', 'aiCommit', 23, 'number'),
      def('ai.commit.maxDiffKiB', 'aiCommit', 24, 'number'),
      def('ai.translate.defaultLanguage', 'aiTranslate', 30),
    ];
    const rows = (ds: SettingDef[]) => createElement('div', { className: 'rows' }, ds.map((d) => d.key).join(' '));
    await act(async () => {
      root.render(createElement(AiSettingsPage, { defs, rows, viewOnly: false, visit: 0 }));
    });
    const headings = [...host.querySelectorAll('h4.settings-group')].map((h) => h.textContent);
    expect(headings.slice(0, 3)).toEqual([t('settings.group.aiModels'), t('settings.group.aiCommit'), t('settings.group.aiTranslate')]);
    expect(host.querySelector('.rows')!.textContent).toBe(
      'ai.commit.format ai.commit.instructions ai.commit.language ai.commit.historyCommits ai.commit.maxDiffKiB',
    );
    // The language is chosen from the list, following the interface by default.
    const Control = aiPlugin.settings!.controls!['ai.commit.language']!;
    await act(async () => {
      root.render(createElement(Control, { d: defs[2]!, value: '', disabled: false, onChange: () => {} }));
    });
    const picker = host.querySelector<HTMLButtonElement>('.picker-button')!;
    expect(picker.getAttribute('aria-label')).toBe(t('settings.ai.commit.language'));
    expect(picker.textContent).toContain(t('ai.lang.follow'));
  });

  it('lists each task with the shared model picker, completion and dictation statistics, and the cache by machine, repository and file', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/api/p/providers')) {
        return new Response(
          JSON.stringify({
            rev: 1,
            providers: [
              {
                id: 'work',
                type: 'openai',
                name: 'Work',
                enabled: true,
                visibleModels: [],
                manualModels: [],
                caps: ['text'],
                status: { available: true },
                key: { set: true },
              },
            ],
            purposes: [
              { id: 'ai.commit', plugin: 'ai', needs: 'text', key: 'purpose.ai.commit', value: '', allowDefault: true, allowLast: false },
            ],
            addable: [],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/p/ai/status')) return new Response(JSON.stringify(fullStatus), { status: 200 });
      if (url.startsWith('/api/p/ai/stats')) {
        const totals = {
          requests: 40,
          ok: 30,
          empty: 2,
          cancel: 25,
          error: 0,
          timeout: 0,
          shown: 30,
          accepted: 6,
          partial: 0,
          rejected: 10,
          ignored: 14,
          acceptedChars: 90,
          outputChars: 400,
          inputTokens: 0,
          outputTokens: 0,
          promptBytes: 0,
          latency: [0, 0, 0, 0, 10, 20, 0, 0],
          p50Ms: 3200,
          p90Ms: 3200,
          avgMs: 2400,
        };
        return new Response(
          JSON.stringify({
            range: '30d',
            complete: { totals, byModel: [] },
            speech: {
              sessions: 4,
              ok: 4,
              error: 0,
              cancel: 0,
              audioMs: 120_000,
              chars: 800,
              inserts: 4,
              insertedChars: 800,
              undos: 1,
              polished: 2,
              bySurface: { chat: { inserts: 2, undos: 0 }, terminal: { inserts: 1, undos: 1 }, editor: { inserts: 1, undos: 0 } },
              latency: [0, 0, 4, 0, 0, 0, 0, 0],
              p50Ms: 400,
            },
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/p/ai/usage'))
        return new Response(JSON.stringify({ range: '30d', totals: { requests: 0 }, byDay: [], byTask: [], byModel: [] }), { status: 200 });
      if (url.startsWith('/api/p/ai/cache?')) {
        return new Response(
          JSON.stringify({
            totalEntries: 3,
            totalBytes: 2048,
            maxBytes: 1 << 30,
            ttlDays: 30,
            scopes: [],
            files: [{ path: 'src/a.ts', entries: 2, bytes: 1024, lastAccessedAt: 1 }],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/p/ai/cache') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            totalEntries: 3,
            totalBytes: 2048,
            maxBytes: 1 << 30,
            ttlDays: 30,
            scopes: [{ machine: 'm1', repo: '/srv/app', entries: 3, bytes: 2048 }],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/p/ai/cache') && init?.method === 'DELETE')
        return new Response(JSON.stringify({ ok: true, removed: 2 }), { status: 200 });
      if (url === '/api/p/ai/dictation/habits' && init?.method === 'DELETE') {
        habits = [];
        return new Response(JSON.stringify({ removed: 1 }), { status: 200 });
      }
      if (url.startsWith('/api/p/ai/dictation/habits/') && init?.method === 'DELETE') {
        const id = Number(url.split('/').pop());
        habits = habits.filter((h) => h.id !== id);
        return new Response(JSON.stringify({ removed: true }), { status: 200 });
      }
      if (url === '/api/p/ai/dictation/habits' && init?.method === 'POST') {
        habits = [{ ...JSON.parse(String(init.body)), at: 3, id: 9 }, ...habits];
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === '/api/p/ai/dictation/habits') return new Response(JSON.stringify({ habits, limit: 20, days: 30 }), { status: 200 });
      return new Response('{}', { status: 200 });
    });
    let habits = [
      { surface: 'chat', raw: 'say hi', final: 'Say hi.', at: 2, id: 2 },
      { surface: 'chat', raw: 'use bun not node', final: 'Use Bun, not Node.', at: 1, id: 1 },
    ];

    await act(async () => {
      root.render(createElement(AiSettingsPage, { defs: [], rows: () => null, viewOnly: false, visit: 0 }));
    });
    await flush();
    await flush();

    // Every task shows a read-only model summary linking to AI Providers › Purposes (no duplicate ModelPicker).
    expect(host.querySelectorAll('[data-ai-models-summary] .ai-task-row').length).toBe(7);
    expect(host.querySelectorAll('.ai-task-row .picker-button').length).toBe(0);
    expect(host.textContent).not.toContain('Settings › Plugins');
    // Settings first; numbers and the cache on tabs of their own.
    expect(host.textContent).not.toContain('Median latency');
    // Dictation habits: how many, each shown on demand, cleared.
    const habitsRow = host.querySelector('.ai-habits')!;
    expect(habitsRow.textContent).toContain('2 kept');
    expect(habitsRow.textContent).toContain('last 20 dictations');
    const show = [...habitsRow.querySelectorAll('button')].find((b) => b.textContent?.includes('Show'))!;
    await act(async () => show.click());
    expect(habitsRow.textContent).toContain('Use Bun, not Node.');
    // One is forgotten at once, and Undo keeps it again.
    const forget = habitsRow.querySelector<HTMLButtonElement>(
      `.ai-habits-list li:first-child button[aria-label="${t('ai.speech.habits.forget')}"]`,
    )!;
    await act(async () => forget.click());
    await flush();
    expect(useDialog.getState().current).toBeUndefined();
    expect(habitsRow.textContent).not.toContain('Say hi.');
    const undo = useStore.getState().toasts.at(-1)!;
    expect(undo.msg).toBe(t('ai.speech.habits.forgotten'));
    await act(async () => undo.action!.run());
    await flush();
    await flush();
    expect(habitsRow.textContent).toContain('Say hi.');
    const clearHabits = [...habitsRow.querySelectorAll('button')].find((b) => b.textContent?.includes('Clear'))!;
    // Clearing asks first.
    await act(async () => clearHabits.click());
    const req = useDialog.getState().current;
    expect(req?.kind).toBe('confirm');
    await act(async () => {
      useDialog.setState({ current: undefined });
      if (req?.kind === 'confirm') req.resolve(true);
    });
    await flush();
    expect(host.querySelector('.ai-habits')!.textContent).toContain('None yet');
    const tab = (v: string) => host.querySelector<HTMLButtonElement>(`[role=tab][data-value="${v}"]`)!;
    // Statistics, for the period chosen at their top: completion's with the
    // hints they suggest (slow, often superseded), dictation's.
    await act(async () => tab('stats').click());
    await flush();
    expect(host.querySelector('.ai-stats-range [role=radio][aria-checked=true]')?.getAttribute('data-value')).toBe('30d');
    expect(host.textContent).toContain('Median latency');
    expect(host.textContent).toContain('20%');
    expect(host.textContent).toContain('choose a smaller model');
    expect(host.textContent).toContain('raise the delay');
    expect(host.querySelectorAll('.ai-latency-bar').length).toBe(8);
    expect(host.textContent).toContain('2 min');
    expect(host.textContent).toContain('Inserted into chats 2');
    // The cache: machine, repository, then its files, each clearable.
    await act(async () => tab('cache').click());
    await flush();
    expect(host.textContent).toContain('Build Box');
    const expand = host.querySelector('.ai-cache-repo button[aria-expanded]') as HTMLButtonElement;
    await act(async () => expand.click());
    await flush();
    expect(host.textContent).toContain('src/a.ts');
    const clearFile = host.querySelector('.ai-cache-file button') as HTMLButtonElement;
    await act(async () => clearFile.click());
    await flush();
    const del = fetchSpy.mock.calls.find(([u, i]) => String(u).startsWith('/api/p/ai/cache') && i?.method === 'DELETE');
    expect(JSON.parse(String(del?.[1]?.body))).toEqual({ scope: 'file', machine: 'm1', repo: '/srv/app', path: 'src/a.ts' });
  });

  it('UsagePanel AiUsageSummary renders summary and links to AI Settings when AI plugin is enabled', async () => {
    const prevOpenSettings = useStore.getState().openSettings;
    const openSettingsSpy = vi.fn();
    useStore.setState({ openSettings: openSettingsSpy as never });
    try {
      useUsage.setState({ tab: 'overview', snapshot: { accounts: [], status: {}, machines: {}, updatedAt: 0 } as never, cost: undefined });
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.startsWith('/api/p/ai/usage')) {
          return new Response(
            JSON.stringify({
              range: '30d',
              totals: { requests: 12, inputTokens: 2000, outputTokens: 500, costUsdMicros: 15000, cacheHits: 4 },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/cost')) {
          return new Response(JSON.stringify({ rows: [], machines: {}, weekHours: 40, monthHours: 160 }), { status: 200 });
        }
        return new Response(JSON.stringify({ accounts: [], status: {}, machines: {} }), { status: 200 });
      });

      await act(async () => {
        root.render(createElement(UsagePanel));
      });
      await flush();
      const card = host.querySelector('[data-ai-usage-summary]');
      expect(card).toBeTruthy();
      expect(card?.textContent).toContain('12');
      const link = card!.querySelector('button.link') as HTMLButtonElement;
      await act(async () => {
        link.click();
      });
      expect(openSettingsSpy).toHaveBeenCalledWith({ page: 'ai' });
    } finally {
      useStore.setState({ openSettings: prevOpenSettings });
    }
  });
});

/** `GET /api/p/ai/cache?machine=&repo=`: no cached explanations. */
const cacheFilesResponse = () =>
  new Response(
    JSON.stringify({ totalEntries: 0, totalBytes: 0, maxBytes: 1 << 30, ttlDays: 30, scopes: [], files: [], filesTruncated: false }),
    { status: 200 },
  );

describe('DiffHunkOverlay (changeViewZones, concurrent clicks, stale drop, file switch reset)', () => {
  it('renders inline review card via changeViewZones, keeps concurrent hunk clicks clean, and drops stale items on edit', async () => {
    const allZones = new Map<string, { afterLineNumber: number; domNode: HTMLElement }>();
    let nextZone = 1;
    // The cards' zones, and the hunks' header rows with their chips.
    const cards = () => [...allZones.values()].filter((z) => !z.domNode.classList.contains('ai-hunk-head'));
    const chips = () =>
      [...allZones.values()]
        .filter((z) => z.domNode.classList.contains('ai-hunk-head'))
        .sort((a, b) => a.afterLineNumber - b.afterLineNumber)
        .map((z) => z.domNode.querySelector('button')!);

    let lineChanges = [
      { originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 },
      { originalStartLineNumber: 5, originalEndLineNumber: 5, modifiedStartLineNumber: 5, modifiedEndLineNumber: 5 },
    ];
    let leftVal = 'a\noldA\nc\nd\noldB\nf';
    let rightVal = 'a\nnewA\nc\nd\nnewB\nf';

    const modEditor = {
      getModel: () => ({ getValue: () => rightVal }),
      changeViewZones: (
        cb: (acc: {
          addZone(z: { afterLineNumber: number; domNode: HTMLElement }): string;
          removeZone(id: string): void;
          layoutZone(id: string): void;
        }) => void,
      ) => {
        cb({
          addZone: (z) => {
            const id = `z${nextZone++}`;
            allZones.set(id, z);
            return id;
          },
          removeZone: (id) => {
            allZones.delete(id);
          },
          layoutZone: () => {},
        });
      },
      revealLineInCenter: vi.fn(),
    };
    const fakeDiffEditor = {
      getLineChanges: () => lineChanges,
      getOriginalEditor: () => ({ getModel: () => ({ getValue: () => leftVal }) }),
      getModifiedEditor: () => modEditor,
    };
    const fakeMonaco = {
      Range: class {
        constructor(
          public startLineNumber: number,
          public startColumn: number,
          public endLineNumber: number,
          public endColumn: number,
        ) {}
      },
      editor: {},
    };

    const resolvers: Array<(res: Response) => void> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.body) return cacheFilesResponse();
      const body = JSON.parse(String(init?.body));
      if (body.cacheOnly) {
        return new Response(
          JSON.stringify({ task: 'review', provider: 'openai', model: 'm', promptVersion: 'v1', items: [], durationMs: 1 }),
          {
            status: 200,
          },
        );
      }
      return new Promise<Response>((r) => resolvers.push(r));
    });

    const baseCtx = {
      machine: 'local',
      pane: 'p1',
      repo: '/repo',
      path: 'a.ts',
      mode: 'worktree' as const,
      binary: false,
      tooLarge: false,
      ready: true,
      inline: false,
      fold: true,
      leftText: leftVal,
      rightText: rightVal,
      monaco: fakeMonaco as never,
      editor: fakeDiffEditor as never,
      diffVersion: 1,
    };

    await act(async () => {
      root.render(createElement(DiffHunkOverlay, { ctx: baseCtx }));
    });
    await waitUntil(() => {
      expect(chips()).toHaveLength(2);
    });
    const widgetBtns = chips();

    // Click BOTH hunk Explain buttons concurrently: neither cancels the other, neither sticks on loading.
    await act(async () => {
      widgetBtns[0]!.click();
      widgetBtns[1]!.click();
    });
    expect(resolvers).toHaveLength(2);

    const hunks = await extractReviewHunks({ path: 'a.ts', leftText: leftVal, rightText: rightVal });
    await act(async () => {
      resolvers[0]!(
        new Response(
          JSON.stringify({
            task: 'review',
            provider: 'openai',
            model: 'm',
            promptVersion: 'v1',
            items: [{ path: 'a.ts', hunkId: hunks[0]!.hunkId, contentHash: hunks[0]!.contentHash, status: 'ok', summary: 'Updated A' }],
            durationMs: 10,
          }),
          { status: 200 },
        ),
      );
      resolvers[1]!(
        new Response(
          JSON.stringify({
            task: 'review',
            provider: 'openai',
            model: 'm',
            promptVersion: 'v1',
            items: [{ path: 'a.ts', hunkId: hunks[1]!.hunkId, contentHash: hunks[1]!.contentHash, status: 'ok', summary: 'Updated B' }],
            durationMs: 10,
          }),
          { status: 200 },
        ),
      );
    });
    // Both inline review cards mounted into Monaco changeViewZones!
    await waitUntil(() => {
      expect(cards()).toHaveLength(2);
    });
    const zoneTexts = cards().map((z) => z.domNode.textContent);
    expect(zoneTexts.some((txt) => txt?.includes('Updated A'))).toBe(true);
    expect(zoneTexts.some((txt) => txt?.includes('Updated B'))).toBe(true);

    // Edit hunk 1 -> diffVersion bumps -> stale zone for hunk 1 drops immediately while hunk 2 stays!
    rightVal = 'a\nnewA_edited\nc\nd\nnewB\nf';
    await act(async () => {
      root.render(createElement(DiffHunkOverlay, { ctx: { ...baseCtx, rightText: rightVal, diffVersion: 2 } }));
    });
    await waitUntil(() => {
      expect(cards()).toHaveLength(1);
    });
    expect(cards()[0]!.domNode.textContent).toContain('Updated B');

    // Reused DiffPane switches to a different file -> all prior zones reset immediately.
    await act(async () => {
      root.render(createElement(DiffHunkOverlay, { ctx: { ...baseCtx, path: 'other.ts', ready: false, diffVersion: 3 } }));
    });
    await waitUntil(() => {
      expect(allZones.size).toBe(0);
    });
  });

  it('sends updated rev/rev2 when a reused DiffPane switches revisions for the same path', async () => {
    const heads = new Map<string, { domNode: HTMLElement }>();
    let nextZone = 1;
    const lineChanges = [{ originalStartLineNumber: 2, originalEndLineNumber: 2, modifiedStartLineNumber: 2, modifiedEndLineNumber: 2 }];
    const leftVal = 'a\nold\nc';
    const rightVal = 'a\nnew\nc';
    const modEditor = {
      getModel: () => ({ getValue: () => rightVal }),
      changeViewZones: (
        cb: (acc: { addZone(z: { domNode: HTMLElement }): string; removeZone(id: string): void; layoutZone(id: string): void }) => void,
      ) =>
        cb({
          addZone: (z) => {
            const id = `z${nextZone++}`;
            if (z.domNode.classList.contains('ai-hunk-head')) heads.set(id, z);
            return id;
          },
          removeZone: (id) => void heads.delete(id),
          layoutZone: () => {},
        }),
    };
    const fakeDiffEditor = {
      getLineChanges: () => lineChanges,
      getOriginalEditor: () => ({ getModel: () => ({ getValue: () => leftVal }) }),
      getModifiedEditor: () => modEditor,
    };
    const fakeMonaco = {
      Range: class {
        constructor(
          public a: number,
          public b: number,
          public c: number,
          public d: number,
        ) {}
      },
      editor: {},
    };
    const liveBodies: Array<{ files: Array<{ path: string; rev?: string; rev2?: string }> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.body) return cacheFilesResponse();
      const body = JSON.parse(String(init?.body));
      if (!body.cacheOnly) liveBodies.push(body);
      return new Response(
        JSON.stringify({ task: 'review', provider: 'openai', model: 'm', promptVersion: 'v1', items: [], durationMs: 1 }),
        { status: 200 },
      );
    });

    const baseCtx = {
      pane: 'p1',
      machine: 'local',
      repo: '/repo',
      path: 'a.ts',
      mode: 'compare' as const,
      rev: 'aaa1111',
      rev2: 'bbb2222',
      binary: false,
      tooLarge: false,
      ready: true,
      inline: false,
      fold: true,
      leftText: leftVal,
      rightText: rightVal,
      monaco: fakeMonaco as never,
      editor: fakeDiffEditor as never,
      diffVersion: 1,
    };

    await act(async () => {
      root.render(createElement(DiffHunkOverlay, { ctx: baseCtx }));
    });
    await waitUntil(() => {
      expect(heads.size).toBe(1);
    });

    // Switch revisions in-place for the same path.
    await act(async () => {
      root.render(createElement(DiffHunkOverlay, { ctx: { ...baseCtx, rev: 'ccc3333', rev2: 'ddd4444', diffVersion: 2 } }));
    });
    await waitUntil(() => {
      expect(heads.size).toBe(1);
    });

    const btn = [...heads.values()][0]!.domNode.querySelector('button')!;
    await act(async () => {
      btn.click();
    });
    await waitUntil(() => {
      expect(liveBodies).toHaveLength(1);
    });
    expect(liveBodies[0]!.files[0]).toMatchObject({ path: 'a.ts', rev: 'ccc3333', rev2: 'ddd4444' });
  });
});

describe('BatchReviewButton (commit loadPair, chunking, misses-only, jump)', () => {
  it('loads commit parent blob without ^ suffix and compare blobs without parent', async () => {
    const blobSpy = vi.spyOn(gitApi, 'blob').mockResolvedValue({ exists: true, text: 'hello\n', size: 6 });
    const ac = new AbortController();

    await loadBatchBlobPair(
      { machine: 'local', repo: '/r', mode: 'commit', rev: 'abc1234', parent: 2 },
      { path: 'a.ts', orig: 'old.ts' },
      ac.signal,
    );
    expect(blobSpy).toHaveBeenNthCalledWith(1, 'local', '/r', 'old.ts', 'abc1234', 2, ac.signal);
    expect(blobSpy).toHaveBeenNthCalledWith(2, 'local', '/r', 'a.ts', 'abc1234', undefined, ac.signal);

    blobSpy.mockClear();
    await loadBatchBlobPair(
      { machine: 'local', repo: '/r', mode: 'compare', rev: 'aaa1111', rev2: 'bbb2222' },
      { path: 'a.ts' },
      ac.signal,
    );
    expect(blobSpy).toHaveBeenNthCalledWith(1, 'local', '/r', 'a.ts', 'aaa1111', undefined, ac.signal);
    expect(blobSpy).toHaveBeenNthCalledWith(2, 'local', '/r', 'a.ts', 'bbb2222', undefined, ac.signal);
  });

  it('chunks large review batches within backend hunk limits', () => {
    const hunks = Array.from({ length: 140 }, (_, i) => ({
      hunkId: `h${i}`,
      contentHash: 'a'.repeat(64),
      contextHash: 'b'.repeat(64),
      oldStart: i + 1,
      oldLines: 1,
      newStart: i + 1,
      newLines: 1,
      diffText: '-a\n+b',
    }));
    const chunks = chunkReviewFiles([{ path: 'big.ts', mode: 'worktree', hunks }]);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const c of chunks) {
      const total = c.reduce((n, f) => n + f.hunks.length, 0);
      expect(total).toBeLessThanOrEqual(128);
      for (const f of c) expect(f.hunks.length).toBeLessThanOrEqual(64);
    }
  });

  it('probes cacheOnly first, sends only misses, portals drawer, jumps to hunk on click, and closes on Escape', async () => {
    vi.spyOn(gitApi, 'blob').mockImplementation(async (_m, _repo, _path, source) =>
      source === 'head' ? { exists: true, text: 'a\nold\nc\n', size: 8 } : { exists: true, text: 'a\nnew\nc\n', size: 8 },
    );
    const openDiffSpy = vi.spyOn(serviceRegistry.get(GitRepoService)!, 'openDiff').mockResolvedValue(undefined as never);
    const runBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.body) return cacheFilesResponse();
      const body = JSON.parse(String(init?.body));
      runBodies.push(body);
      const h = body.files[0].hunks[0];
      if (body.cacheOnly) {
        return new Response(
          JSON.stringify({
            task: 'review',
            provider: 'openai',
            model: 'm',
            promptVersion: 'v1',
            items: [{ path: 'src/a.ts', hunkId: h.hunkId, contentHash: h.contentHash, status: 'unavailable', reason: 'cache_miss' }],
            durationMs: 1,
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          task: 'review',
          provider: 'openai',
          model: 'm',
          promptVersion: 'v1',
          items: [{ path: 'src/a.ts', hunkId: h.hunkId, contentHash: h.contentHash, status: 'ok', summary: 'Renamed value' }],
          durationMs: 5,
        }),
        { status: 200 },
      );
    });

    await act(async () => {
      root.render(
        createElement(BatchReviewButton, {
          machine: 'local',
          repo: '/repo',
          mode: 'staged',
          files: [
            { path: 'src/a.ts', orig: 'src/old.ts' },
            { path: 'submod/', submodule: true },
          ],
        }),
      );
    });
    const trigger = host.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });

    // Submodule skipped; probe + live call executed; localized "Reviewed" badge shown in portaled dialog.
    await waitUntil(() => {
      expect(runBodies).toHaveLength(2);
    });
    expect(runBodies[0]?.cacheOnly).toBe(true);
    expect(runBodies[1]?.cacheOnly).toBeUndefined();
    const dialog = document.body.querySelector('[role="dialog"][aria-label="AI Batch Review"]')!;
    expect(dialog).toBeTruthy();
    expect(dialog.textContent).toContain('Reviewed');
    expect(dialog.textContent).not.toMatch(/\bok\b/);

    // Clicking item sets pendingJump with startLine and forwards orig to openDiff.
    const itemBtn = dialog.querySelector('button.link') as HTMLButtonElement;
    await act(async () => {
      itemBtn.click();
    });
    expect(useGitAiHooks.getState().pendingJump).toMatchObject({ machine: 'local', repo: '/repo', path: 'src/a.ts', startLine: 2 });
    expect(openDiffSpy).toHaveBeenCalledWith(
      'local',
      expect.objectContaining({ repo: '/repo', path: 'src/a.ts', orig: 'src/old.ts', mode: 'staged' }),
      undefined,
      { beside: true },
    );

    // Escape closes the portaled batch drawer.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[role="dialog"][aria-label="AI Batch Review"]')).toBeNull();
  });
});

describe('SpeechClient teardown, SpeechButton, Dictation Escape & HostBridge cleanup', () => {
  it('tears down mic tracks, AudioContext, and WS immediately on cancel, stop, and WS disconnect', async () => {
    const trackStop = vi.fn();
    const ctxClose = vi.fn().mockResolvedValue(undefined);
    const workletDisconnect = vi.fn();
    const workletPortClose = vi.fn();
    const gainDisconnect = vi.fn();
    const addModule = vi.fn().mockResolvedValue(undefined);
    const sent: unknown[] = [];
    const wsClose = vi.fn();

    class FakeAudioContext {
      state = 'running';
      destination = { dest: true };
      audioWorklet = { addModule };
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: gainDisconnect });
      resume = vi.fn().mockResolvedValue(undefined);
      close = ctxClose;
    }
    class FakeWorkletNode {
      port = { onmessage: null as ((ev: MessageEvent) => void) | null, close: workletPortClose };
      connect = vi.fn();
      disconnect = workletDisconnect;
    }
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);

    const makeWs = () => {
      const sock = {
        readyState: WebSocket.OPEN,
        binaryType: 'arraybuffer',
        onopen: null as (() => void) | null,
        onmessage: null as ((ev: MessageEvent) => void) | null,
        onerror: null as (() => void) | null,
        onclose: null as (() => void) | null,
        send: (d: unknown) => sent.push(d),
        close: wsClose,
      };
      return sock;
    };

    try {
      const sock1 = makeWs();
      const s1 = await startSpeechSession(
        {},
        {
          openSocket: () => sock1 as unknown as WebSocket,
          getUserMedia: async () => ({ getTracks: () => [{ stop: trackStop }] }) as unknown as MediaStream,
        },
      );
      expect(addModule).toHaveBeenCalledWith('/ai-pcm-worklet.js');
      s1.cancel();
      expect(trackStop).toHaveBeenCalledTimes(1);
      expect(ctxClose).toHaveBeenCalledTimes(1);
      expect(workletPortClose).toHaveBeenCalledTimes(1);
      expect(workletDisconnect).toHaveBeenCalledTimes(1);
      expect(gainDisconnect).toHaveBeenCalledTimes(1);
      expect(sent).toContain(JSON.stringify({ t: 'cancel' }));
      expect(wsClose).toHaveBeenCalledTimes(1);

      // Unexpected WS disconnect also tears down mic tracks and AudioContext.
      const onError = vi.fn();
      const sock2 = makeWs();
      await startSpeechSession(
        { onError },
        {
          openSocket: () => sock2 as unknown as WebSocket,
          getUserMedia: async () => ({ getTracks: () => [{ stop: trackStop }] }) as unknown as MediaStream,
        },
      );
      sock2.onclose?.();
      expect(trackStop).toHaveBeenCalledTimes(2);
      expect(ctxClose).toHaveBeenCalledTimes(2);
      expect(onError).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('DictationHud handles global Escape during button-started recording and localizes no_target error', async () => {
    await act(async () => {
      root.render(createElement(DictationHud));
    });

    // No target registered -> shows localized message (NOT raw "no_target").
    await act(async () => {
      await useDictation.getState().start();
    });
    expect(document.body.textContent).toContain('Click into a chat, a terminal or an editor');
    expect(document.body.textContent).not.toContain('no_target');

    // Global Escape cancels recording started without PTT.
    await act(async () => {
      useDictation.setState({ phase: 'listening', target: { kind: 'chat', id: 'c1', label: 'Claude' }, recent: ['hello'] });
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(useDictation.getState().phase).toBe('idle');
  });

  it('SpeechButton cancels active dictation on unmount and HostBridge closes ResultOverlay on plugin disable', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(fullStatus), { status: 200 }));

    await act(async () => {
      root.render(
        createElement(SpeechButton, {
          targetId: 'c1',
          label: 'Claude',
          disabled: false,
          viewOnly: false,
          insertText: () => {},
          getDraft: () => '',
          setDraft: () => {},
          focusInput: () => {},
        }),
      );
    });
    await act(async () => {
      await useDictation.getState().start({ kind: 'chat', id: 'c1', label: 'Claude' });
    });
    // Unmounting SpeechButton cancels active dictation for c1.
    await act(async () => {
      root.render(null);
    });
    expect(useDictation.getState().phase).toBe('idle');

    // HostBridge unmount closes ResultOverlay & aborts in-flight requests.
    await act(async () => {
      root.render(createElement(AiHostBridge));
    });
    await act(async () => {
      useAi.setState({
        overlay: { open: true, task: 'explain', text: 'x', targetLanguage: 'en', loading: true },
      });
    });
    await act(async () => {
      root.render(null);
    });
    expect(useAi.getState().overlay).toBeUndefined();
  });

  it('offers Explain and Translate for text selected outside editors while mounted, opening the card by the selection', async () => {
    // Requests never answer: the card stays as opened.
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}));
    const at = (surface: SelectionSurface) => ({ surface, anchor: pointAnchor(10, 20) });
    expect(selectionMenuItems('hello', at('chat'))).toEqual([]);
    await act(async () => {
      root.render(createElement(AiHostBridge));
    });
    const items = selectionMenuItems('hello', at('chat'));
    expect(items.map((i) => i.label)).toEqual([t('ai.menu.explain'), t('ai.menu.translate')]);
    await act(async () => items[1]!.run!());
    expect(useAi.getState().overlay).toMatchObject({ task: 'translate', text: 'hello', sourceHint: 'chat_message' });
    expect(useAi.getState().overlay!.anchor!.rect()).toEqual({ left: 10, top: 20, right: 10, bottom: 20 });
    // A terminal's text is translated as it is; a preview's explanation names its file.
    await act(async () => selectionMenuItems('ls -la', at('terminal'))[1]!.run!());
    expect(useAi.getState().overlay).toMatchObject({ task: 'translate', sourceHint: 'text' });
    await act(async () =>
      selectionMenuItems('Intro', { ...at('document'), filePath: '/r/README.md', codeLanguage: 'markdown' })[0]!.run!(),
    );
    expect(useAi.getState().overlay).toMatchObject({ task: 'explain', filePath: '/r/README.md', codeLanguage: 'markdown' });
    await act(async () => {
      root.render(null);
    });
    expect(selectionMenuItems('hello', at('chat'))).toEqual([]);
  });

  it('unregisters terminal and composer targets cleanly after mark*Active and preserves dynamic terminal label getter', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(fullStatus), { status: 200 }));
    await act(async () => {
      root.render(createElement(AiHostBridge));
    });

    let liveTitle = 'zsh';
    const termId = 'm1\0t-dyn';
    const offTerm = registerTerminalDictationTarget(
      {
        id: termId,
        machine: 'm1',
        terminal: 't-dyn',
        get label() {
          return liveTitle;
        },
        el: null,
        focusedAt: 1,
        insertText: () => {},
        sendBackspaces: () => {},
        focus: () => {},
      },
      true,
    );

    // Focusing replaces the store record with updated focusedAt, yet MUST preserve the label getter AND unregister token.
    markTerminalDictationActive(termId);
    liveTitle = 'claude — repo';
    expect(useTerminalAiHooks.getState().targets[termId]?.label).toBe('claude — repo');

    await act(async () => {
      await useDictation.getState().start({ kind: 'terminal', id: termId, label: 'claude — repo' });
    });
    await act(async () => {
      offTerm();
    });
    expect(useTerminalAiHooks.getState().targets[termId]).toBeUndefined();
    expect(useDictation.getState().phase).toBe('idle');

    // Stale cleanup from an earlier registration must NOT remove a newer registration with the same id.
    const offOld = registerTerminalDictationTarget(
      {
        id: termId,
        machine: 'm1',
        terminal: 't-dyn',
        label: 'old',
        el: null,
        focusedAt: 1,
        insertText: () => {},
        sendBackspaces: () => {},
        focus: () => {},
      },
      false,
    );
    const offNew = registerTerminalDictationTarget(
      {
        id: termId,
        machine: 'm1',
        terminal: 't-dyn',
        label: 'new',
        el: null,
        focusedAt: 2,
        insertText: () => {},
        sendBackspaces: () => {},
        focus: () => {},
      },
      true,
    );
    markTerminalDictationActive(termId);
    offOld();
    expect(useTerminalAiHooks.getState().targets[termId]?.label).toBe('new');
    offNew();
    expect(useTerminalAiHooks.getState().targets[termId]).toBeUndefined();

    // Composer target also unregisters cleanly after markComposerDictationActive and cancels active recording.
    const compId = 'comp-dyn';
    const offComp = registerComposerDictationTarget({
      id: compId,
      label: 'Claude',
      viewOnly: false,
      el: null,
      focusedAt: 1,
      getDraft: () => '',
      insertText: () => {},
      setDraft: () => {},
      focus: () => {},
    });
    markComposerDictationActive(compId);
    await act(async () => {
      await useDictation.getState().start({ kind: 'chat', id: compId, label: 'Claude' });
    });
    await act(async () => {
      offComp();
    });
    expect(useConversationAiHooks.getState().composers[compId]).toBeUndefined();
    expect(useDictation.getState().phase).toBe('idle');
  });

  it('TerminalView focus toggle does not cancel active terminal dictation, while hiding tab (shown=false) cancels it', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(fullStatus), { status: 200 }));
    const termId = 'm1\0t-focus';

    await act(async () => {
      root.render(
        createElement('div', null, [
          createElement(AiHostBridge, { key: 'bridge' }),
          createElement(TerminalView, {
            key: 'term',
            m: 'm1',
            terminal: 't-focus',
            focused: true,
            shown: true,
            onActivate: () => {},
          }),
        ]),
      );
    });
    await flush();
    expect(useTerminalAiHooks.getState().targets[termId]).toBeTruthy();

    // Start active recording on this terminal.
    await act(async () => {
      await useDictation.getState().start({ kind: 'terminal', id: termId, label: 't-focus' });
    });

    // Toggling focused=false then focused=true must NOT unregister or cancel active dictation.
    await act(async () => {
      root.render(
        createElement('div', null, [
          createElement(AiHostBridge, { key: 'bridge' }),
          createElement(TerminalView, {
            key: 'term',
            m: 'm1',
            terminal: 't-focus',
            focused: false,
            shown: true,
            onActivate: () => {},
          }),
        ]),
      );
    });
    expect(useTerminalAiHooks.getState().targets[termId]).toBeTruthy();
    expect(useDictation.getState().phase).toBe('listening');

    await act(async () => {
      root.render(
        createElement('div', null, [
          createElement(AiHostBridge, { key: 'bridge' }),
          createElement(TerminalView, {
            key: 'term',
            m: 'm1',
            terminal: 't-focus',
            focused: true,
            shown: true,
            onActivate: () => {},
          }),
        ]),
      );
    });
    expect(useTerminalAiHooks.getState().targets[termId]).toBeTruthy();
    expect(useDictation.getState().phase).toBe('listening');

    // Hiding the terminal tab (shown=false) unregisters the target and cancels active recording!
    await act(async () => {
      root.render(
        createElement('div', null, [
          createElement(AiHostBridge, { key: 'bridge' }),
          createElement(TerminalView, {
            key: 'term',
            m: 'm1',
            terminal: 't-focus',
            focused: true,
            shown: false,
            onActivate: () => {},
          }),
        ]),
      );
    });
    expect(useTerminalAiHooks.getState().targets[termId]).toBeUndefined();
    expect(useDictation.getState().phase).toBe('idle');
  });
});

describe('Large-file DiffReview chunking, FIM sessionId & Hub AI-Runtime UI', () => {
  it('chunks single-file DiffReview cache hydration and reviewFile for >64 hunks and surfaces hydration errors', async () => {
    const HUNK_COUNT = 75;
    const leftLines: string[] = [];
    const rightLines: string[] = [];
    for (let i = 0; i < HUNK_COUNT; i++) {
      leftLines.push(`keep_${i}_a`, `old_line_${i}`, `keep_${i}_b`);
      rightLines.push(`keep_${i}_a`, `new_line_${i}`, `keep_${i}_b`);
    }
    const leftVal = leftLines.join('\n');
    const rightVal = rightLines.join('\n');

    const zones = new Map<string, { afterLineNumber: number; domNode: HTMLElement }>();
    let nextZone = 1;
    const modEditor = {
      getModel: () => ({ getValue: () => rightVal }),
      changeViewZones: (cb: (acc: { addZone(z: unknown): string; removeZone(id: string): void; layoutZone(id: string): void }) => void) =>
        cb({
          addZone: (z) => {
            const id = `z${nextZone++}`;
            // The cards' zones only (each hunk has a header row too).
            const zone = z as { afterLineNumber: number; domNode: HTMLElement };
            if (!zone.domNode.classList.contains('ai-hunk-head')) zones.set(id, zone);
            return id;
          },
          removeZone: (id) => void zones.delete(id),
          layoutZone: vi.fn(),
        }),
    };
    const fakeDiffEditor = {
      getLineChanges: () => [],
      getOriginalEditor: () => ({ getModel: () => ({ getValue: () => leftVal }) }),
      getModifiedEditor: () => modEditor,
    };
    const fakeMonaco = {
      Range: class {
        constructor(
          public a: number,
          public b: number,
          public c: number,
          public d: number,
        ) {}
      },
      editor: {},
    };

    const allHunks = await extractReviewHunks({ path: 'huge.ts', leftText: leftVal, rightText: rightVal });
    expect(allHunks).toHaveLength(HUNK_COUNT);
    const cachedSet = new Set([allHunks[0]!.hunkId, allHunks[70]!.hunkId]);

    const probeChunkSizes: number[] = [];
    const liveChunkSizes: number[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith('/api/p/ai/cache?')) {
        return new Response(
          JSON.stringify({
            totalEntries: 2,
            totalBytes: 128,
            maxBytes: 1 << 30,
            ttlDays: 30,
            scopes: [],
            files: [],
            filesTruncated: false,
          }),
          { status: 200 },
        );
      }
      if (url === '/api/p/ai/run') {
        const body = JSON.parse(String(init?.body)) as {
          cacheOnly?: boolean;
          files: Array<{ path: string; hunks: Array<{ hunkId: string; contentHash: string }> }>;
        };
        expect(body.files).toHaveLength(1);
        const hunksInReq = body.files[0]!.hunks;
        // Never exceeds backend 64-hunk/file cap!
        expect(hunksInReq.length).toBeLessThanOrEqual(64);
        if (body.cacheOnly) {
          probeChunkSizes.push(hunksInReq.length);
          return new Response(
            JSON.stringify({
              task: 'review',
              provider: 'openai',
              model: 'm',
              promptVersion: 'v1',
              items: hunksInReq.map((h) =>
                cachedSet.has(h.hunkId)
                  ? { path: 'huge.ts', hunkId: h.hunkId, contentHash: h.contentHash, status: 'cached', summary: `Cached ${h.hunkId}` }
                  : { path: 'huge.ts', hunkId: h.hunkId, contentHash: h.contentHash, status: 'unavailable', reason: 'cache_miss' },
              ),
              durationMs: 2,
            }),
            { status: 200 },
          );
        }
        liveChunkSizes.push(hunksInReq.length);
        return new Response(
          JSON.stringify({
            task: 'review',
            provider: 'openai',
            model: 'm',
            promptVersion: 'v1',
            items: hunksInReq.map((h) => ({
              path: 'huge.ts',
              hunkId: h.hunkId,
              contentHash: h.contentHash,
              status: 'ok',
              summary: `Fresh ${h.hunkId}`,
            })),
            durationMs: 5,
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });

    const ctx = {
      pane: 'p-big',
      machine: 'local',
      repo: '/repo',
      path: 'huge.ts',
      mode: 'worktree' as const,
      binary: false,
      tooLarge: false,
      ready: true,
      inline: false,
      fold: true,
      leftText: leftVal,
      rightText: rightVal,
      monaco: fakeMonaco as never,
      editor: fakeDiffEditor as never,
      diffVersion: 1,
    };

    await act(async () => {
      root.render(
        createElement('div', null, [
          createElement(DiffToolbarReview, { key: 'bar', ctx }),
          createElement(DiffHunkOverlay, { key: 'ov', ctx }),
        ]),
      );
    });
    // Hydration chunks 75 hunks as [64, 11] and restores cached cards from BOTH chunks!
    await waitUntil(() => {
      expect(probeChunkSizes).toEqual([64, 11]);
      expect(zones.size).toBe(2);
    });

    // Clicking Review File sends only the 73 remaining misses, chunked as [64, 9]!
    const reviewBtn = host.querySelector('.ai-diff-review-btn') as HTMLButtonElement;
    await act(async () => {
      reviewBtn.click();
    });
    await waitUntil(() => {
      expect(liveChunkSizes).toEqual([64, 9]);
      expect(zones.size).toBe(75);
    });

    // Non-abort cache hydration errors surface in the alert banner instead of being silently swallowed.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) === '/api/p/ai/run') {
        return new Response(JSON.stringify({ error: 'service_unavailable', message: 'db down' }), { status: 503 });
      }
      return new Response(
        JSON.stringify({ totalEntries: 0, totalBytes: 0, maxBytes: 1 << 30, ttlDays: 30, scopes: [], files: [], filesTruncated: false }),
        { status: 200 },
      );
    });
    await act(async () => {
      root.render(
        createElement(DiffHunkOverlay, {
          ctx: { ...ctx, pane: 'p-err', path: 'err.ts', leftText: 'a\nold\nc', rightText: 'a\nnew\nc', diffVersion: 2 },
        }),
      );
    });
    await waitUntil(() => {
      expect(host.querySelector('[role="alert"]')).toBeTruthy();
    });

    // Unconfigured review task (either client status reason === 'not_configured' or server 400 not_configured)
    // must NOT show a spurious error alert banner on every Git diff.
    const unconfFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) === '/api/p/ai/run') {
        return new Response(JSON.stringify({ error: 'not_configured', message: 'review not configured' }), { status: 400 });
      }
      return new Response(
        JSON.stringify({ totalEntries: 0, totalBytes: 0, maxBytes: 1 << 30, ttlDays: 30, scopes: [], files: [], filesTruncated: false }),
        { status: 200 },
      );
    });
    // Case A: server returns 400 not_configured while status hasn't flagged it yet -> ignored cleanly.
    await act(async () => {
      root.render(
        createElement(DiffHunkOverlay, {
          ctx: { ...ctx, pane: 'p-unconf-server', path: 'unconf1.ts', leftText: 'a\nold\nc', rightText: 'a\nnew\nc', diffVersion: 3 },
        }),
      );
    });
    await waitUntil(() => {
      expect(unconfFetch.mock.calls.some(([u]) => String(u) === '/api/p/ai/run')).toBe(true);
    });
    await flush();
    expect(host.querySelector('[role="alert"]')).toBeNull();

    // Case B: status already reports review.reason === 'not_configured' -> hydration skipped completely.
    unconfFetch.mockClear();
    await act(async () => {
      useAi.setState({
        status: {
          ...fullStatus,
          tasks: {
            ...fullStatus.tasks,
            review: { ready: false, provider: '', model: '', reason: 'not_configured', cloud: false },
          },
        },
      });
      root.render(
        createElement(DiffHunkOverlay, {
          ctx: { ...ctx, pane: 'p-unconf-status', path: 'unconf2.ts', leftText: 'a\nold\nc', rightText: 'a\nnew\nc', diffVersion: 4 },
        }),
      );
    });
    await flush();
    await flush();
    expect(unconfFetch.mock.calls.some(([u]) => String(u) === '/api/p/ai/run')).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('sends a stable per-editor sessionId on FIM inline completions and isolates separate editors', async () => {
    let registeredProvider: { provideInlineCompletions: (...args: unknown[]) => Promise<unknown> } | undefined;
    const fakeMonaco = {
      editor: { EditorOption: { readOnly: 99 } },
      languages: {
        registerInlineCompletionsProvider: (_sel: unknown, p: { provideInlineCompletions: (...args: unknown[]) => Promise<unknown> }) => {
          registeredProvider = p;
          return { dispose: vi.fn() };
        },
      },
    };
    const makeEditor = (path: string) => {
      let version = 1;
      const line = 'const x = ';
      const model = {
        uri: { scheme: 'file', path },
        getVersionId: () => version,
        getLanguageId: () => 'typescript',
        getLineCount: () => 1,
        getLineContent: () => line,
      };
      const pos = { lineNumber: 1, column: line.length + 1 };
      const editor = {
        getModel: () => model,
        getPosition: () => pos,
        getOption: () => false,
      };
      return { editor, model, pos, bump: () => ++version };
    };

    const seenSessionIds: string[] = [];
    const runComplete = vi.fn(async (params: { sessionId?: string }) => {
      if (params.sessionId) seenSessionIds.push(params.sessionId);
      return { task: 'complete' as const, provider: 'local', model: 'm', text: '42;', durationMs: 5 };
    });

    const mgr = createInlineCompleteManager({
      tuning: () => ({ ...COMPLETE_DEFAULTS, debounceMs: 1 }),
      isEnabled: () => true,
      isViewOnly: () => false,
      expectedModelVersion: () => '',
      runComplete: runComplete as never,
      warm: () => {},
    });
    const edA = makeEditor('/repo/a.ts');
    const edB = makeEditor('/repo/b.ts');
    const offA = mgr.attach({ surface: 'file', editor: edA.editor as never, monaco: fakeMonaco as never });
    const offB = mgr.attach({ surface: 'file', editor: edB.editor as never, monaco: fakeMonaco as never });
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };

    try {
      await registeredProvider!.provideInlineCompletions(edA.model, edA.pos, {}, token);
      edA.bump();
      await registeredProvider!.provideInlineCompletions(edA.model, edA.pos, {}, token);
      await registeredProvider!.provideInlineCompletions(edB.model, edB.pos, {}, token);

      expect(seenSessionIds).toHaveLength(3);
      expect(seenSessionIds[0]!.length).toBeGreaterThan(0);
      expect(seenSessionIds[0]).toBe(seenSessionIds[1]);
      expect(seenSessionIds[2]).not.toBe(seenSessionIds[0]);
    } finally {
      offA?.();
      offB?.();
      mgr.dispose();
    }
  });

  it('asks before removing a local model, naming its size and the purposes set to it', async () => {
    const calls: Array<{ method: string; url: string }> = [];
    const installed = { ...fullStatus.models[0], state: 'installed' as const };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      calls.push({ method: init?.method ?? 'GET', url: String(input) });
      return new Response(JSON.stringify({ ...fullStatus, models: [installed] }), { status: 200 });
    });
    useAi.setState({ status: { ...fullStatus, models: [installed] } as never });
    useSettings.setState((st) => ({
      values: { ...st.values, 'purpose.ai.complete': { value: 'local/qwen2.5-coder-1.5b-fim', source: 'user' } } as never,
    }));
    await act(async () => {
      root.render(createElement(LocalModelsPanel, { provider: { id: 'local' } as never, viewOnly: false }));
    });
    await flush();
    const remove = [...host.querySelectorAll<HTMLButtonElement>('[data-model] button')].find((b) => b.textContent?.includes('Remove'))!;
    await act(async () => remove.click());
    const ask = useDialog.getState().current;
    expect(ask).toMatchObject({ kind: 'confirm', danger: true, title: t('ai.models.removeTitle', { model: 'Qwen2.5-Coder 1.5B FIM' }) });
    expect(ask?.kind === 'confirm' && ask.message).toContain(t('settings.purpose.ai.complete'));
    // Cancelled, nothing is removed.
    await act(async () => {
      useDialog.setState({ current: undefined });
      if (ask?.kind === 'confirm') ask.resolve(false);
    });
    await flush();
    expect(calls.some((c) => c.method === 'DELETE' && c.url.includes('/models/'))).toBe(false);
  });

  it('renders Hub AI-Runtime install, live WS progress/cancel, remove, bundled, and viewOnly states in LocalModelsPanel and AiSettingsPage', async () => {
    const calls: Array<{ method: string; url: string }> = [];
    let currentRuntime: NonNullable<typeof fullStatus & { runtime?: Record<string, unknown> }>['runtime'] = {
      platform: 'darwin-arm64',
      supported: true,
      version: 'v0.1.0',
      state: 'not_installed',
      sizeBytes: 12 * 1024 * 1024,
      canInstall: true,
      canRemove: false,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ method, url });
      if (url === '/api/p/ai/runtime/install' && method === 'POST') {
        currentRuntime = {
          ...currentRuntime,
          state: 'downloading',
          received: 0,
          total: 12 * 1024 * 1024,
          canInstall: false,
          canRemove: false,
        };
        return new Response(JSON.stringify(currentRuntime), { status: 202 });
      }
      if (url === '/api/p/ai/runtime/install' && method === 'DELETE') {
        currentRuntime = {
          ...currentRuntime,
          state: 'not_installed',
          received: undefined,
          total: undefined,
          canInstall: true,
          canRemove: false,
        };
        return new Response(JSON.stringify({ ok: true, cancelled: true }), { status: 200 });
      }
      if (url === '/api/p/ai/runtime' && method === 'DELETE') {
        currentRuntime = { ...currentRuntime, state: 'not_installed', canInstall: true, canRemove: false };
        return new Response(JSON.stringify({ ok: true, removed: true }), { status: 200 });
      }
      if (url.startsWith('/api/p/ai/status')) {
        return new Response(JSON.stringify({ ...fullStatus, runtime: currentRuntime }), { status: 200 });
      }
      if (url.startsWith('/api/p/providers')) {
        return new Response(JSON.stringify({ rev: 1, providers: [], purposes: [], addable: [] }), { status: 200 });
      }
      if (url.startsWith('/api/p/ai/stats')) {
        return new Response(JSON.stringify({ range: '30d', complete: { totals: { requests: 0 }, byModel: [] }, speech: { sessions: 0 } }), {
          status: 200,
        });
      }
      if (url.startsWith('/api/p/ai/usage')) {
        return new Response(JSON.stringify({ range: '30d', totals: { requests: 0 }, byDay: [], byTask: [], byModel: [] }), { status: 200 });
      }
      if (url.startsWith('/api/p/ai/cache')) {
        return new Response(JSON.stringify({ totalEntries: 0, totalBytes: 0, maxBytes: 1 << 30, ttlDays: 30, scopes: [] }), {
          status: 200,
        });
      }
      if (url.startsWith('/api/p/ai/dictation/habits')) {
        return new Response(JSON.stringify({ habits: [], limit: 20, days: 30 }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    useAi.setState({ status: { ...fullStatus, runtime: currentRuntime as never } });

    await act(async () => {
      root.render(createElement(LocalModelsPanel, { provider: { id: 'local' } as never, viewOnly: false }));
    });
    await flush();

    // 1. not_installed -> shows Install button and calls POST /api/p/ai/runtime/install.
    const runtimeCard = () => host.querySelector('[data-ai-runtime]')!;
    expect(runtimeCard()).toBeTruthy();
    expect(runtimeCard().textContent).toContain('Not installed');
    const installBtn = Array.from(runtimeCard().querySelectorAll('button')).find((b) => b.textContent?.includes('Install'))!;
    expect(installBtn).toBeTruthy();
    await act(async () => {
      installBtn.click();
    });
    await flush();
    expect(calls.some((c) => c.method === 'POST' && c.url === '/api/p/ai/runtime/install')).toBe(true);

    // 2. Live WS runtime_download broadcast updates percentage + bytes and shows Cancel button.
    await act(async () => {
      aiPlugin.onMessage?.('', {
        type: 'runtime_download',
        state: 'downloading',
        received: 6 * 1024 * 1024,
        total: 12 * 1024 * 1024,
      });
    });
    expect(runtimeCard().textContent).toContain('50%');
    expect(runtimeCard().textContent).toContain('6.00 MiB');
    const cancelBtn = Array.from(runtimeCard().querySelectorAll('button')).find((b) => b.textContent?.includes('Cancel'))!;
    expect(cancelBtn).toBeTruthy();
    // A click alone cancels nothing: the download so far would be lost.
    await act(async () => {
      cancelBtn.click();
    });
    await flush();
    expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/p/ai/runtime/install')).toBe(false);
    expect(cancelBtn.title).toBe(t('ai.download.cancelHold'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await act(async () => void cancelBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })));
      await act(async () => void vi.advanceTimersByTime(HOLD_MS + 10));
    } finally {
      vi.useRealTimers();
    }
    await flush();
    expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/p/ai/runtime/install')).toBe(true);

    // 3. installed -> shows Remove button and calls DELETE /api/p/ai/runtime.
    currentRuntime = {
      platform: 'darwin-arm64',
      supported: true,
      version: 'v0.1.0',
      state: 'installed',
      sizeBytes: 12 * 1024 * 1024,
      canInstall: false,
      canRemove: true,
    };
    await act(async () => {
      useAi.setState({ status: { ...fullStatus, runtime: currentRuntime as never } });
    });
    const removeBtn = Array.from(runtimeCard().querySelectorAll('button')).find((b) => b.textContent?.includes('Remove'))!;
    expect(removeBtn).toBeTruthy();
    // Removing asks first, naming the size to download again.
    await act(async () => {
      removeBtn.click();
    });
    const ask = useDialog.getState().current;
    expect(ask).toMatchObject({ kind: 'confirm', danger: true, title: t('ai.runtime.removeTitle') });
    expect(ask?.kind === 'confirm' && ask.message).toBe(t('ai.runtime.removeBody', { size: '12.00 MiB' }));
    await act(async () => {
      useDialog.setState({ current: undefined });
      if (ask?.kind === 'confirm') ask.resolve(true);
    });
    await flush();
    expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/p/ai/runtime')).toBe(true);

    // 4. bundled -> shows Bundled badge and NO Install/Remove buttons.
    currentRuntime = {
      platform: 'darwin-arm64',
      supported: true,
      version: 'v0.1.0',
      state: 'bundled',
      canInstall: false,
      canRemove: false,
    };
    await act(async () => {
      useAi.setState({ status: { ...fullStatus, runtime: currentRuntime as never } });
    });
    expect(runtimeCard().textContent).toContain('Bundled');
    expect(runtimeCard().querySelectorAll('button')).toHaveLength(0);

    // 5. LocalModelsPanel respects viewOnly on Install, and AiSettingsPage does NOT duplicate AiRuntimeCard.
    currentRuntime = {
      platform: 'darwin-arm64',
      supported: true,
      version: 'v0.1.0',
      state: 'not_installed',
      sizeBytes: 12 * 1024 * 1024,
      canInstall: true,
      canRemove: false,
    };
    await act(async () => {
      useAi.setState({ status: { ...fullStatus, runtime: currentRuntime as never } });
      root.render(createElement(LocalModelsPanel, { provider: { id: 'local' } as never, viewOnly: true }));
    });
    await flush();
    const localInstallBtn = Array.from(runtimeCard().querySelectorAll('button')).find((b) => b.textContent?.includes('Install'))!;
    expect(localInstallBtn.disabled).toBe(true);

    // AiSettingsPage links to AI Providers › Local models instead of rendering a duplicate runtime card.
    await act(async () => {
      root.render(createElement(AiSettingsPage, { defs: [], rows: () => null, viewOnly: false, visit: 0 }));
    });
    await flush();
    expect(host.querySelector('[data-ai-runtime]')).toBeNull();
    const manageRuntimeBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent === t('aiProviders.models.manageRuntime'),
    )!;
    expect(manageRuntimeBtn).toBeTruthy();
    await act(async () => manageRuntimeBtn.click());
    expect(useStore.getState().settingsTab?.view).toMatchObject({ page: 'aiproviders', row: 'provider:local' });
  });

  it('puts the opt-in switch on the opt-in agent’s page, and says how each agent’s tasks run', async () => {
    const def = {
      key: 'ai.allowOptInSubscriptions',
      type: 'bool' as const,
      default: false,
      scope: 'app' as const,
      section: 'ai',
      order: 15,
    };
    useSettings.setState({
      loaded: true,
      defs: [def] as never,
      values: {
        'plugins.ai.enabled': { value: true, source: 'global' },
        'ai.allowOptInSubscriptions': { value: false, source: 'default' },
      },
    });
    const agent = (kind: string) =>
      ({
        id: kind,
        type: 'agent',
        kind,
        name: '',
        enabled: true,
        visibleModels: [],
        manualModels: [],
        caps: ['text'],
        status: { available: true },
      }) as never;
    await act(async () => root.render(createElement(AiAgentPanel, { provider: agent('agy'), viewOnly: false })));
    expect(host.querySelector('[data-agent-ai="opt_in"] [data-key="ai.allowOptInSubscriptions"] [role="switch"]')).not.toBeNull();
    await act(async () => root.render(createElement(AiAgentPanel, { provider: agent('claude'), viewOnly: false })));
    expect(host.querySelector('[data-agent-ai="strict"]')?.textContent).toContain(t('ai.isolation.strict'));
    expect(host.querySelector('[data-key="ai.allowOptInSubscriptions"]')).toBeNull();
  });

  it('links to the opt-in agent’s page instead of its switch, and shows isolation tier badges and opt_in_required error text', async () => {
    useSettings.setState({
      loaded: true,
      values: {
        'plugins.ai.enabled': { value: true, source: 'global' },
        'purpose.ai.commit': { value: 'claude/', source: 'global' },
        'purpose.ai.review': { value: 'kimi/', source: 'global' },
        'purpose.ai.explain': { value: 'agy/', source: 'global' },
        'ai.allowOptInSubscriptions': { value: false, source: 'default' },
      },
    });
    useAi.setState({
      status: {
        ...fullStatus,
        tasks: {
          ...fullStatus.tasks,
          commit: { ready: true, provider: 'claude', providerType: 'agent', isolation: 'strict', model: '', cloud: true },
          review: { ready: true, provider: 'kimi', providerType: 'agent', isolation: 'ephemeral_home', model: '', cloud: true },
          explain: {
            ready: false,
            provider: 'agy',
            providerType: 'agent',
            isolation: 'opt_in',
            model: '',
            reason: 'opt_in_required',
            cloud: true,
          },
        },
      },
    });
    const defs = [
      {
        key: 'ai.allowOptInSubscriptions',
        type: 'bool' as const,
        default: false,
        scope: 'app' as const,
        section: 'ai',
        group: 'aiSubscriptions',
        order: 15,
      },
    ];
    await act(async () => {
      root.render(
        createElement(AiSettingsPage, {
          defs: defs as never,
          rows: (ds) =>
            createElement(
              'div',
              { 'data-test-rows': ds.map((d) => d.key).join(',') },
              ds.map((d) => createElement('span', { key: d.key }, d.key)),
            ),
          viewOnly: false,
          visit: 0,
        }),
      );
    });
    await flush();
    // The opt-in switch is on the agent's own page: here a link to it.
    expect(host.querySelector('[data-test-rows="ai.allowOptInSubscriptions"]')).toBeNull();
    const openSettings = vi.fn();
    const prev = useStore.getState().openSettings;
    useStore.setState({ openSettings: openSettings as never });
    const link = [...host.querySelectorAll<HTMLButtonElement>('button.link')].find((b) => b.textContent === 'Antigravity')!;
    await act(async () => link.click());
    expect(openSettings).toHaveBeenCalledWith({ page: 'aiproviders', row: 'provider:agy' });
    useStore.setState({ openSettings: prev });
    expect(host.querySelector('.ai-isolation-badge[data-isolation="strict"]')?.textContent).toBe(t('ai.isolation.strict'));
    expect(host.querySelector('.ai-isolation-badge[data-isolation="ephemeral_home"]')?.textContent).toBe(t('ai.isolation.ephemeral_home'));
    expect(host.querySelector('.ai-isolation-badge[data-isolation="opt_in"]')?.textContent).toBe(t('ai.isolation.opt_in'));
    const explainWhy = host.querySelector('[data-key="purpose.ai.explain"] .ai-task-why')?.textContent ?? '';
    expect(explainWhy).toContain(t('ai.error.opt_in_required'));
  });
});
