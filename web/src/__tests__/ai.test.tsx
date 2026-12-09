// @vitest-environment jsdom
import { useStore } from '../state/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { t } from '../i18n';
import { setToastSink } from '../ui/toast';
import { createRoot, type Root } from 'react-dom/client';
import { defaultTargetLanguage } from '../plugins/ai/api';
import { sliceUtf8Head, sliceUtf8Tail } from '../lib/utf8';
import { CommitButton } from '../plugins/ai/CommitButton';
import { useDictation } from '../plugins/ai/dictation';
import { DiffToolbarReview } from '../plugins/ai/DiffReview';
import { computeRawLineChanges, extractReviewHunks } from '../lib/hunks';
import {
  allowMultiline,
  BYTES_PER_TOKEN,
  COMPLETE_DEFAULTS,
  createInlineCompleteManager,
  createInlineCompletionsProvider,
  extractPrefixSuffix,
  trimOverlap,
  utf8Length,
  MAX_PREFIX_BYTES,
  MAX_SUFFIX_BYTES,
  type EditorCompleteEntry,
} from '../plugins/ai/inlineComplete';
import { LocalModelsPanel } from '../plugins/ai/LocalModels';
import { aiPlugin } from '../plugins/ai';
import { definePlugins } from '../plugins/registry';
import { useSettings } from '../settings';
import { installPushToTalk } from '../plugins/ai/pushToTalk';
import { ResultOverlay } from '../plugins/ai/ResultOverlay';
import { useAi } from '../plugins/ai/state';
import { registerConversationAiHooks, useConversationAiHooks } from '../conversation/aiHooks';
import { notifyMonacoEditorCreated, registerMonacoEditorHook } from '../plugins/monacoHooks';
import { ItemView } from '../conversation/items';
import { TimelineActionsContext } from '../conversation/parts';
import type { MessageItem } from '../conversation/model';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const okStatus = {
  tasks: {
    commit: { ready: true, provider: 'openai' as const, model: 'gpt-4.1-mini', cloud: true },
    review: { ready: false, provider: 'none' as const, model: '', cloud: false },
    explain: { ready: true, provider: 'openai' as const, model: 'gpt-4.1-mini', cloud: true },
    translate: { ready: true, provider: 'openai' as const, model: 'gpt-4.1-mini', cloud: true },
    polish: { ready: false, provider: 'none' as const, model: '', cloud: false },
    complete: { ready: false, provider: 'local_llama_fim' as const, model: '', cloud: false },
    speech: { ready: false, provider: 'local_speech' as const, model: '', cloud: false },
  },
  providers: [],
  engines: { llama: { available: false }, speech: { available: false } },
  models: [],
  cache: { entries: 0, bytes: 0, maxBytes: 1024, ttlDays: 30 },
};

let host: HTMLDivElement;
let root: Root;

const flush = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

beforeEach(() => {
  useAi.setState({ status: okStatus, statusLoading: false, statusError: undefined, overlay: undefined });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    useDictation.getState().cancel();
    root.unmount();
  });
  host.remove();
  vi.restoreAllMocks();
});

describe('AI plugin Batch 1 helpers, UTF-8 byte caps & hooks', () => {
  it('defaults translation target language to UI locale unless setting overrides it', () => {
    expect(defaultTargetLanguage('zh-CN', '')).toBe('zh-CN');
    expect(defaultTargetLanguage('en-US', '')).toBe('en');
    expect(defaultTargetLanguage('en-US', 'ja')).toBe('ja');
  });

  it('slices UTF-8 head and tail within byte caps without splitting CJK or surrogate pairs', () => {
    const enc = new TextEncoder();
    const cjk = '中文测试😀'.repeat(1000);
    const head = sliceUtf8Head(cjk, 4096);
    const tail = sliceUtf8Tail(cjk, 4096);
    expect(enc.encode(head).byteLength).toBeLessThanOrEqual(4096);
    expect(enc.encode(tail).byteLength).toBeLessThanOrEqual(4096);
    expect(head.length).toBeGreaterThan(0);
    expect(tail.length).toBeGreaterThan(0);
    // No broken lone UTF-16 surrogates.
    expect(/[\uD800-\uDFFF]/.test(head.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''))).toBe(false);
    expect(/[\uD800-\uDFFF]/.test(tail.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''))).toBe(false);
  });

  it('registers and cleanly disposes monaco & conversation leaf hooks', () => {
    const cleaned = vi.fn();
    let disposeCb: (() => void) | undefined;
    const fakeEditor = {
      onDidDispose: (fn: () => void) => {
        disposeCb = fn;
        return { dispose() {} };
      },
    } as never;
    const off = registerMonacoEditorHook(() => cleaned);
    notifyMonacoEditorCreated({ monaco: {} as never, editor: fakeEditor, surface: 'file' });
    off();
    expect(cleaned).toHaveBeenCalledTimes(1);
    disposeCb?.();

    const offConv = registerConversationAiHooks({
      messageActions: [{ id: 'ai.translate', label: () => 'Translate', onSelect: () => {} }],
    });
    expect(useConversationAiHooks.getState().messageActions).toHaveLength(1);
    offConv();
    expect(useConversationAiHooks.getState().messageActions).toHaveLength(0);
  });

  it('hides translate action on live streaming AgentMessage and shows it on settled AgentMessage & UserMessage', async () => {
    const onSelect = vi.fn();
    const off = registerConversationAiHooks({
      messageActions: [{ id: 'ai.translate', label: () => 'AI: Translate', onSelect }],
    });
    const ctx = { agent: 'Claude', openFile: undefined, base: undefined };
    const actionsVal = {
      tasksByToolCall: new Map(),
      questionSourceItems: new Set<string>(),
      rewindUnsupported: false,
      rewindFiles: false,
      nativeFork: false,
      nativePartialFork: false,
    };
    const liveAgent: MessageItem = {
      id: 'm1',
      kind: 'message',
      role: 'agent',
      live: true,
      content: [{ type: 'text', text: 'Streaming reply...' }],
    };
    const settledAgent: MessageItem = {
      id: 'm2',
      kind: 'message',
      role: 'agent',
      live: false,
      content: [{ type: 'text', text: 'Final answer' }],
    };
    const userMsg: MessageItem = {
      id: 'u1',
      kind: 'message',
      role: 'user',
      content: [{ type: 'text', text: 'Please help' }],
    };

    try {
      await act(async () => {
        root.render(
          createElement(
            TimelineActionsContext.Provider,
            { value: actionsVal },
            createElement('div', null, [
              createElement(ItemView, { key: 'live', item: liveAgent, ctx }),
              createElement(ItemView, { key: 'settled', item: settledAgent, ctx }),
              createElement(ItemView, { key: 'user', item: userMsg, ctx }),
            ]),
          ),
        );
      });
      const liveEl = host.querySelector('[data-item="m1"]')!;
      const settledEl = host.querySelector('[data-item="m2"]')!;
      const userEl = host.querySelector('[data-item="u1"]')!;
      expect(liveEl.querySelector('button[aria-label="AI: Translate"]')).toBeNull();
      const settledBtn = settledEl.querySelector('button[aria-label="AI: Translate"]') as HTMLButtonElement;
      const userBtn = userEl.querySelector('button[aria-label="AI: Translate"]') as HTMLButtonElement;
      expect(settledBtn).toBeTruthy();
      expect(userBtn).toBeTruthy();
      await act(async () => {
        settledBtn.click();
        userBtn.click();
      });
      expect(onSelect).toHaveBeenCalledTimes(2);
      expect(onSelect.mock.calls[0]?.[0]).toMatchObject({ role: 'agent', text: 'Final answer' });
      expect(onSelect.mock.calls[1]?.[0]).toMatchObject({ role: 'user', text: 'Please help' });
    } finally {
      await act(async () => {
        off();
      });
    }
  });
});

describe('CommitButton', () => {
  it('is disabled when stagedCount is 0, busy is true, or commit task is not ready', async () => {
    for (const props of [
      { stagedCount: 0, busy: false, ready: true },
      { stagedCount: 2, busy: true, ready: true },
      { stagedCount: 2, busy: false, ready: false, reason: 'cli_missing' },
    ] as { stagedCount: number; busy: boolean; ready: boolean; reason?: string }[]) {
      await act(async () => {
        useAi.setState({
          status: {
            ...okStatus,
            tasks: {
              ...okStatus.tasks,
              commit: {
                ready: props.ready,
                provider: 'openai',
                model: 'gpt-4.1-mini',
                cloud: true,
                ...(props.reason ? { reason: props.reason } : {}),
              },
            },
          },
        });
        root.render(
          createElement(CommitButton, {
            machine: 'local',
            repo: '/repo',
            stagedCount: props.stagedCount,
            stagedFingerprint: '1\nM:a.ts',
            draft: '',
            amend: false,
            busy: props.busy,
            onApplyDraft: () => {},
          }),
        );
      });
      const btn = host.querySelector('button') as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
    }
  });

  it("opens the task's model in Settings › AI when no model is chosen", async () => {
    useStore.setState({ settingsTab: undefined });
    await act(async () => {
      useAi.setState({
        status: {
          ...okStatus,
          tasks: { ...okStatus.tasks, commit: { ready: false, provider: '', model: '', reason: 'not_configured', cloud: false } },
        },
      });
      root.render(
        createElement(CommitButton, {
          machine: 'local',
          repo: '/repo',
          stagedCount: 0,
          stagedFingerprint: '',
          draft: '',
          amend: false,
          busy: false,
          onApplyDraft: () => {},
        }),
      );
    });
    const btn = host.querySelector('button') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    await act(async () => {
      btn.click();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(useStore.getState().settingsTab?.view).toMatchObject({ page: 'aiproviders', row: 'purpose.ai.commit' });
  });

  it('puts back a message the user had written by Undo', async () => {
    const apply = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ task: 'commit', provider: 'openai', model: 'gpt-4.1-mini', text: 'feat: generated', durationMs: 20 }), {
        status: 200,
      }),
    );
    const shown: Array<{ msg: string; action?: { label: string; run(): void } }> = [];
    setToastSink((msg, action) => (shown.push({ msg, action }), shown.length));
    try {
      await act(async () => {
        root.render(
          createElement(CommitButton, {
            machine: 'local',
            repo: '/repo',
            stagedCount: 2,
            stagedFingerprint: '1\nM:a.ts',
            draft: 'fix: my own words',
            amend: false,
            busy: false,
            onApplyDraft: apply,
          }),
        );
      });
      await act(async () => (host.querySelector('button') as HTMLButtonElement).click());
      await flush();
      expect(apply).toHaveBeenLastCalledWith('feat: generated');
      expect(shown.at(-1)).toMatchObject({ msg: t('ai.commit.replaced'), action: { label: t('ui.undo') } });
      await act(async () => shown.at(-1)!.action!.run());
      await flush();
      expect(apply).toHaveBeenLastCalledWith('fix: my own words');
    } finally {
      setToastSink(undefined);
    }
  });

  it('applies generated message directly when state is unchanged and surfaces truncated banner', async () => {
    const apply = vi.fn();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          task: 'commit',
          provider: 'openai',
          model: 'gpt-4.1-mini',
          text: 'feat: add ai helper',
          truncated: true,
          durationMs: 20,
        }),
        { status: 200 },
      ),
    );
    await act(async () => {
      root.render(
        createElement(CommitButton, {
          machine: 'local',
          repo: '/repo',
          stagedCount: 2,
          stagedFingerprint: '1\nM:a.ts',
          draft: '',
          amend: false,
          busy: false,
          onApplyDraft: apply,
        }),
      );
    });
    const btn = host.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      btn.click();
    });
    await flush();
    expect(apply).toHaveBeenCalledWith('feat: add ai helper');
    expect(host.querySelector('.ai-commit-banner.is-info')).toBeTruthy();
    // The tooltip names the provider and model that wrote it; the label stays the action.
    expect(btn.title).toBe(`${t('ai.commit.generate')}\n${t('ai.generatedBy', { source: 'openai · gpt-4.1-mini' })}`);
    expect(btn.getAttribute('aria-label')).toBe(t('ai.commit.generate'));
  });

  // A subscription's agent at its usage limit: the assistant's text for the
  // code, which entry, and the agent's own words (the reset time) as it
  // said them; a limit it does not name is provider_error with its words.
  it('shows what the provider’s agent said when it fails, a usage limit’s reset included', async () => {
    const said = "You've hit your limit · resets 3pm (Asia/Shanghai)";
    const fail = (error: string, detail: string) =>
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ error, message: `claude: ${detail}`, detail, provider: { id: 'cc', model: 'sonnet' } }), {
          status: 429,
        }),
      );
    const render = async () => {
      await act(async () => {
        root.render(
          createElement(CommitButton, {
            machine: 'local',
            repo: '/repo',
            stagedCount: 1,
            stagedFingerprint: '1\nM:a.ts',
            draft: '',
            amend: false,
            busy: false,
            onApplyDraft: vi.fn(),
          }),
        );
      });
      await act(async () => {
        (host.querySelector('button') as HTMLButtonElement).click();
      });
      await flush();
      return host.querySelector('.ai-commit-banner.is-error')?.textContent ?? '';
    };
    fail('rate_limited', said);
    expect(await render()).toContain(t('failure.withDetail', { text: `${t('ai.error.rate_limited')} (cc · sonnet)`, detail: said }));
    vi.restoreAllMocks();
    const odd = 'Claude AI usage limit reached|1767225600';
    fail('provider_error', odd);
    const text = await render();
    expect(text).toContain(t('ai.error.provider_error'));
    expect(text).toContain(odd);
  });

  it('cancels mid-flight generation when clicking Cancel', async () => {
    const apply = vi.fn();
    let seenSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      seenSignal = init?.signal as AbortSignal | undefined;
      return new Promise<Response>((_res, rej) => {
        seenSignal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')));
      });
    });

    await act(async () => {
      root.render(
        createElement(CommitButton, {
          machine: 'local',
          repo: '/repo',
          stagedCount: 1,
          stagedFingerprint: '1\nM:a.ts',
          draft: '',
          amend: false,
          busy: false,
          onApplyDraft: apply,
        }),
      );
    });
    const btn = host.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      btn.click();
    });
    expect(btn.classList.contains('is-loading')).toBe(true);
    await act(async () => {
      btn.click();
    });
    await flush();
    expect(seenSignal?.aborted).toBe(true);
    expect(btn.classList.contains('is-loading')).toBe(false);
    expect(apply).not.toHaveBeenCalled();
  });

  it('renders stale card with Replace Draft when draft, stagedFingerprint, or amend changes mid-flight', async () => {
    for (const change of [
      { draft: 'my manual edit', stagedFingerprint: '1\nM:a.ts', amend: false },
      { draft: '', stagedFingerprint: '2\nM:a.ts', amend: false },
      { draft: '', stagedFingerprint: '1\nM:a.ts', amend: true },
    ]) {
      const apply = vi.fn();
      let resolveFetch!: (res: Response) => void;
      vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>((r) => (resolveFetch = r)));

      await act(async () => {
        root.render(
          createElement(CommitButton, {
            machine: 'local',
            repo: '/repo',
            stagedCount: 1,
            stagedFingerprint: '1\nM:a.ts',
            draft: '',
            amend: false,
            busy: false,
            onApplyDraft: apply,
          }),
        );
      });
      await act(async () => {
        (host.querySelector('.ai-commit-btn') as HTMLButtonElement).click();
      });
      await act(async () => {
        root.render(
          createElement(CommitButton, {
            machine: 'local',
            repo: '/repo',
            stagedCount: 1,
            stagedFingerprint: change.stagedFingerprint,
            draft: change.draft,
            amend: change.amend,
            busy: false,
            onApplyDraft: apply,
          }),
        );
      });
      await act(async () => {
        resolveFetch(
          new Response(
            JSON.stringify({ task: 'commit', provider: 'openai', model: 'gpt-4.1-mini', text: 'feat: generated text', durationMs: 40 }),
            { status: 200 },
          ),
        );
      });
      await flush();

      expect(host.textContent).toContain('feat: generated text');
      expect(apply).not.toHaveBeenCalled();
      const replaceBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Replace Draft'))!;
      await act(async () => {
        replaceBtn.click();
      });
      expect(apply).toHaveBeenCalledWith('feat: generated text');
      expect(host.querySelector('.ai-commit-stale')).toBeNull();
    }
  });
});

describe('ResultOverlay', () => {
  it('re-runs translation on language change, supports Explain, Cancel notice, and capture-phase Escape close', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ task: 'translate', provider: 'openai', model: 'gpt-4.1-mini', text: '你好', durationMs: 15 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ task: 'translate', provider: 'openai', model: 'gpt-4.1-mini', text: 'こんにちは', durationMs: 15 }), {
          status: 200,
        }),
      )
      .mockReturnValueOnce(new Promise<Response>(() => {}));

    await act(async () => {
      root.render(createElement(ResultOverlay));
    });
    await act(async () => {
      useAi.getState().openTranslate({ text: 'hello', targetLanguage: 'zh-CN' });
    });
    await flush();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // The target language comes from the searchable list (found by its own name too).
    const pickerButton = document.body.querySelector('.ai-result .picker-button') as HTMLButtonElement;
    expect(pickerButton.textContent).toContain('Chinese');
    await act(async () => {
      pickerButton.click();
    });
    const search = document.body.querySelector('.picker-search') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, '日本語');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body));
    expect(secondBody.targetLanguage).toBe('ja');

    // Open Explain, click Cancel -> displays cancelled notice (not blank) -> Escape closes.
    await act(async () => {
      useAi.getState().openExplain({ text: 'const x = 1;', filePath: '/a.ts', codeLanguage: 'typescript' });
    });
    const cancelBtn = Array.from(document.body.querySelectorAll('.ai-result button')).find((b) => b.textContent?.includes('Cancel'))!;
    await act(async () => {
      (cancelBtn as HTMLButtonElement).click();
    });
    expect(document.body.textContent).toContain('Request cancelled.');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('.ai-overlay')).toBeNull();
  });
});

describe('Git hunk extraction & DiffReview toolbar (Batch 2)', () => {
  it('computes line changes, hashes hunks deterministically, enforces CJK context byte cap, and flags oversized hunks', async () => {
    const left = 'a\nb\nold1\nold2\nc\nd\n';
    const right = 'a\nb\nnew1\nc\nd\n';
    const changes = computeRawLineChanges(left, right);
    expect(changes).toHaveLength(1);
    const hunks = await extractReviewHunks({ path: 'src/x.ts', leftText: left, rightText: right });
    expect(hunks).toHaveLength(1);
    expect(hunks[0]!.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(hunks[0]!.contextHash).toMatch(/^[a-f0-9]{64}$/);
    expect(hunks[0]!.tooLarge).toBe(false);
    expect(hunks[0]!.diffText).toContain('-old1');
    expect(hunks[0]!.diffText).toContain('+new1');

    // CJK surrounding context stays <= 4096 UTF-8 bytes.
    const bigCjkLine = '汉'.repeat(2000);
    const cjkLeft = `${bigCjkLine}\nold\n${bigCjkLine}\n`;
    const cjkRight = `${bigCjkLine}\nnew\n${bigCjkLine}\n`;
    const cjkHunks = await extractReviewHunks({ path: 'src/cjk.ts', leftText: cjkLeft, rightText: cjkRight });
    const enc = new TextEncoder();
    expect(enc.encode(cjkHunks[0]!.contextBefore ?? '').byteLength).toBeLessThanOrEqual(4096);
    expect(enc.encode(cjkHunks[0]!.contextAfter ?? '').byteLength).toBeLessThanOrEqual(4096);

    const hugeRight = Array.from({ length: 250 }, (_, i) => `line ${i}`).join('\n');
    const huge = await extractReviewHunks({ path: 'src/huge.ts', leftText: '', rightText: hugeRight });
    expect(huge[0]!.tooLarge).toBe(true);
  });

  it('shows unavailable indicator for binary or oversized diffs', async () => {
    await act(async () => {
      root.render(
        createElement(DiffToolbarReview, {
          ctx: {
            machine: 'local',
            repo: '/repo',
            path: 'img.png',
            mode: 'worktree',
            binary: true,
            tooLarge: false,
            ready: false,
            inline: false,
            fold: true,
            leftText: '',
            rightText: '',
            diffVersion: 0,
          },
        }),
      );
    });
    expect(host.querySelector('.ai-diff-unavail')).toBeTruthy();
  });
});

describe('Inline FIM completion, Push-to-Talk & Multi-Surface Dictation (Batch 3)', () => {
  it('FIM provider enforces file/git-r schemes, viewOnly, UTF-8 byte bounds, IME suppression, and triple-match guard', async () => {
    let version = 1;
    let pos = { lineNumber: 1, column: 12 };
    let readOnlyOpt = false;
    let scheme = 'file';
    const fakeModel = {
      get uri() {
        return { scheme, path: '/src/a.ts' };
      },
      getLanguageId: () => 'typescript',
      getVersionId: () => version,
      getLineCount: () => 1,
      getLineContent: () => 'const x = ;',
    };
    const fakeEditor = {
      getModel: () => fakeModel,
      getPosition: () => pos,
      getOption: () => readOnlyOpt,
    };
    const entry: EditorCompleteEntry = {
      editor: fakeEditor as never,
      monaco: { editor: { EditorOption: { readOnly: 99 } } } as never,
      composing: false,
    };
    const entries = new Map([[fakeEditor as never, entry]]);

    const runComplete = vi.fn(async () => ({
      task: 'complete' as const,
      provider: 'local_llama_fim',
      model: 'fim@v1',
      modelVersion: 'fim@v1',
      text: '42',
      durationMs: 10,
    }));
    const provider = createInlineCompletionsProvider(entries, {
      tuning: () => ({ ...COMPLETE_DEFAULTS, debounceMs: 10 }),
      record: () => {},
      isEnabled: () => true,
      isViewOnly: () => false,
      expectedModelVersion: () => 'fim@v1',
      runComplete,
    });
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };

    // ScratchPane inmemory: scheme is rejected.
    scheme = 'inmemory';
    expect((await provider.provideInlineCompletions(fakeModel as never, pos as never, {} as never, token as never))?.items).toEqual([]);
    expect(runComplete).not.toHaveBeenCalled();

    // git-r scheme is allowed; viewOnly option is rejected.
    scheme = 'git-r';
    readOnlyOpt = true;
    expect((await provider.provideInlineCompletions(fakeModel as never, pos as never, {} as never, token as never))?.items).toEqual([]);
    expect(runComplete).not.toHaveBeenCalled();
    readOnlyOpt = false;
    scheme = 'file';

    // UTF-8 byte caps hold for CJK prefix & suffix, at the largest context too.
    const cjkModel = { getLineCount: () => 1, getLineContent: () => '中文代码'.repeat(4000) };
    const enc = new TextEncoder();
    for (const tokens of [COMPLETE_DEFAULTS.contextTokens, 3072]) {
      const { prefix, suffix } = extractPrefixSuffix(cjkModel, { lineNumber: 1, column: 8000 }, tokens);
      expect(enc.encode(prefix).byteLength).toBeLessThanOrEqual(Math.min(MAX_PREFIX_BYTES, tokens * BYTES_PER_TOKEN));
      expect(enc.encode(suffix).byteLength).toBeLessThanOrEqual(MAX_SUFFIX_BYTES);
      expect(enc.encode(prefix + suffix).byteLength).toBeLessThanOrEqual(tokens * BYTES_PER_TOKEN);
    }

    // Suppressed during IME composition.
    entry.composing = true;
    expect((await provider.provideInlineCompletions(fakeModel as never, pos as never, {} as never, token as never))?.items).toEqual([]);
    expect(runComplete).not.toHaveBeenCalled();
    entry.composing = false;

    // Matching version + position + modelVersion returns ghost text.
    const ok = await provider.provideInlineCompletions(fakeModel as never, pos as never, {} as never, token as never);
    expect(ok?.items).toHaveLength(1);
    expect(ok?.items[0]?.insertText).toBe('42');

    // Document version changes mid-flight -> discarded.
    runComplete.mockImplementationOnce(async () => {
      version = 2;
      return { task: 'complete', provider: 'local_llama_fim', model: 'fim@v1', modelVersion: 'fim@v1', text: 'stale', durationMs: 5 };
    });
    expect((await provider.provideInlineCompletions(fakeModel as never, pos as never, {} as never, token as never))?.items).toEqual([]);

    // Cursor moved mid-flight -> discarded.
    runComplete.mockImplementationOnce(async () => {
      pos = { lineNumber: 1, column: 13 };
      return { task: 'complete', provider: 'local_llama_fim', model: 'fim@v1', modelVersion: 'fim@v1', text: 'moved', durationMs: 5 };
    });
    expect(
      (await provider.provideInlineCompletions(fakeModel as never, { lineNumber: 1, column: 12 } as never, {} as never, token as never))
        ?.items,
    ).toEqual([]);
    pos = { lineNumber: 1, column: 12 };

    // 3rd leg: server modelVersion mismatch -> discarded.
    runComplete.mockImplementationOnce(async () => ({
      task: 'complete',
      provider: 'local_llama_fim',
      model: 'fim@v2',
      modelVersion: 'fim@v2',
      text: 'wrong-model',
      durationMs: 5,
    }));
    expect((await provider.provideInlineCompletions(fakeModel as never, pos as never, {} as never, token as never))?.items).toEqual([]);
  });

  it('createInlineCompleteManager aborts on blur/cursor/content/IME and registers file + git-r selectors', async () => {
    let registeredSelector: unknown;
    let registeredProvider: { provideInlineCompletions: (...args: unknown[]) => Promise<{ items: unknown[] }> } | undefined;
    let blurCb: (() => void) | undefined;
    let cursorCb: (() => void) | undefined;
    let abortCount = 0;

    const fakeModel = {
      uri: { scheme: 'file', path: '/a.ts' },
      getLanguageId: () => 'typescript',
      getVersionId: () => 1,
      getLineCount: () => 1,
      getLineContent: () => 'const a = ',
    };
    const fakeEditor = {
      getModel: () => fakeModel,
      getPosition: () => ({ lineNumber: 1, column: 11 }),
      getOption: () => false,
      onDidCompositionStart: () => ({ dispose() {} }),
      onDidCompositionEnd: () => ({ dispose() {} }),
      onDidChangeCursorPosition: (fn: () => void) => ((cursorCb = fn), { dispose() {} }),
      onDidChangeModel: () => ({ dispose() {} }),
      onDidChangeModelContent: () => ({ dispose() {} }),
      onDidBlurEditorText: (fn: () => void) => ((blurCb = fn), { dispose() {} }),
    };
    const fakeMonaco = {
      editor: { EditorOption: { readOnly: 99 } },
      languages: {
        registerInlineCompletionsProvider: (sel: unknown, p: typeof registeredProvider) => {
          registeredSelector = sel;
          registeredProvider = p;
          return { dispose() {} };
        },
      },
    };

    const mgr = createInlineCompleteManager({
      tuning: () => ({ ...COMPLETE_DEFAULTS, debounceMs: 5 }),
      warm: () => {},
      isEnabled: () => true,
      isViewOnly: () => false,
      runComplete: (_params, signal) =>
        new Promise((_res, rej) => {
          signal?.addEventListener('abort', () => {
            abortCount++;
            rej(new DOMException('Aborted', 'AbortError'));
          });
        }),
    });
    const off = mgr.attach({ monaco: fakeMonaco as never, editor: fakeEditor as never, surface: 'file' });
    expect(registeredSelector).toEqual([{ scheme: 'file' }, { scheme: 'git-r' }]);

    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
    const p1 = registeredProvider!.provideInlineCompletions(fakeModel, { lineNumber: 1, column: 11 }, {}, token);
    await new Promise((r) => setTimeout(r, 15));
    blurCb?.();
    expect((await p1).items).toEqual([]);
    expect(abortCount).toBe(1);

    const p2 = registeredProvider!.provideInlineCompletions(fakeModel, { lineNumber: 1, column: 11 }, {}, token);
    await new Promise((r) => setTimeout(r, 15));
    cursorCb?.();
    expect((await p2).items).toEqual([]);
    expect(abortCount).toBe(2);

    off?.();
    mgr.dispose();
  });

  it('global Option push-to-talk ignores chords, password inputs, wheel/pointerdown, and stops on blur', async () => {
    vi.useFakeTimers();
    const onStart = vi.fn();
    const onStop = vi.fn();
    const onCancel = vi.fn();
    const off = installPushToTalk({ holdMs: 200, isEnabled: () => true, onStart, onStop, onCancel });
    const pw = document.createElement('input');
    pw.type = 'password';
    document.body.appendChild(pw);
    try {
      // Option + C chord must not trigger.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
      vi.advanceTimersByTime(100);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', altKey: true }));
      vi.advanceTimersByTime(300);
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
      expect(onStart).not.toHaveBeenCalled();

      // Alt + wheel swipe must not trigger.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
      vi.advanceTimersByTime(100);
      window.dispatchEvent(new Event('wheel'));
      vi.advanceTimersByTime(300);
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
      expect(onStart).not.toHaveBeenCalled();

      // Option + mousedown/pointerdown must not trigger.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
      vi.advanceTimersByTime(100);
      window.dispatchEvent(new Event('pointerdown'));
      vi.advanceTimersByTime(300);
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
      expect(onStart).not.toHaveBeenCalled();

      // Password input focused -> must not trigger.
      pw.focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
      vi.advanceTimersByTime(300);
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
      expect(onStart).not.toHaveBeenCalled();
      pw.blur();

      // Lone Option hold >= 200 ms starts, release stops.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
      vi.advanceTimersByTime(220);
      expect(onStart).toHaveBeenCalledTimes(1);
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
      expect(onStop).toHaveBeenCalledTimes(1);

      // Window blur while active stops recording cleanly.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
      vi.advanceTimersByTime(220);
      expect(onStart).toHaveBeenCalledTimes(2);
      window.dispatchEvent(new Event('blur'));
      expect(onStop).toHaveBeenCalledTimes(2);

      // Esc cancels active recording.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
      vi.advanceTimersByTime(220);
      expect(onStart).toHaveBeenCalledTimes(3);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      expect(onCancel).toHaveBeenCalledTimes(1);
    } finally {
      pw.remove();
      off();
      vi.useRealTimers();
    }
  });
});

describe('inline completion tuning', () => {
  it('goes past the line only from an empty line (auto), never with code after the cursor', () => {
    expect(allowMultiline('function f() {\n  ', '\n}', 'auto')).toBe(true);
    expect(allowMultiline('const x = ', '\n', 'auto')).toBe(false);
    expect(allowMultiline('const x = ', '\n', 'always')).toBe(true);
    expect(allowMultiline('  ', ')\n', 'always')).toBe(false);
    expect(allowMultiline('  ', '\n', 'never')).toBe(false);
  });

  const fileModel = (lines: readonly string[]) => ({ getLineCount: () => lines.length, getLineContent: (n: number) => lines[n - 1] ?? '' });
  const bytes = (s: string) => new TextEncoder().encode(s).byteLength;

  it('reads about contextTokens of the file in whole lines, whatever their length', () => {
    const budget = COMPLETE_DEFAULTS.contextTokens * BYTES_PER_TOKEN;
    for (const width of [2, 30, 120]) {
      const lines = Array.from({ length: 2000 }, (_, i) => `${i}`.padEnd(width, 'x'));
      const line = Math.max(...lines.map((l) => l.length)) + 1;
      const at = { lineNumber: 1000, column: 3 };
      const { prefix, suffix } = extractPrefixSuffix(fileModel(lines), at);
      // Never more than the budget, and no less than it less a line on each side.
      expect(bytes(prefix) + bytes(suffix)).toBeLessThanOrEqual(budget);
      expect(bytes(prefix) + bytes(suffix)).toBeGreaterThan(budget - 2 * line);
      // A quarter after the cursor.
      expect(bytes(suffix)).toBeLessThanOrEqual(budget / 4);
      expect(bytes(suffix)).toBeGreaterThan(budget / 4 - line);
      // Whole lines: the first line before is one of the file's, the last after too.
      const pre = prefix.split('\n');
      const post = suffix.split('\n');
      expect(lines).toContain(pre[0]);
      expect(lines).toContain(post[post.length - 1]);
      expect(pre[pre.length - 1]).toBe(lines[999]!.slice(0, 2));
      expect(post[0]).toBe(lines[999]!.slice(2));
    }
  });

  it('gives the share one side does not need to the other, within what the hub takes', () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`.padEnd(39, '.'));
    // Near the top: the code after the cursor takes what the code before leaves.
    const budget = COMPLETE_DEFAULTS.contextTokens * BYTES_PER_TOKEN;
    const top = extractPrefixSuffix(fileModel(lines), { lineNumber: 3, column: 1 });
    expect(bytes(top.prefix)).toBe(80);
    expect(bytes(top.suffix)).toBeGreaterThan(budget - 80 - 41);
    expect(bytes(top.suffix)).toBeLessThanOrEqual(budget - 80);
    // Near the end: the code before the cursor takes what the code after leaves.
    const end = extractPrefixSuffix(fileModel(lines), { lineNumber: 2000, column: 40 });
    expect(end.suffix).toBe('');
    expect(bytes(end.prefix)).toBeGreaterThan(budget - 41);
    // The setting is honored up to what the hub takes.
    const big = extractPrefixSuffix(fileModel(lines), { lineNumber: 1000, column: 1 }, 3072);
    expect(bytes(big.prefix)).toBeGreaterThan(MAX_PREFIX_BYTES - 41);
    expect(bytes(big.prefix)).toBeLessThanOrEqual(MAX_PREFIX_BYTES);
    expect(bytes(big.suffix)).toBeGreaterThan(MAX_SUFFIX_BYTES - 41);
    const small = extractPrefixSuffix(fileModel(lines), { lineNumber: 1000, column: 1 }, 256);
    expect(bytes(small.prefix) + bytes(small.suffix)).toBeLessThanOrEqual(1024);
  });

  it("cuts only a cursor's line longer than its side, at its far end", () => {
    const long = 'a'.repeat(5000) + 'b'.repeat(5000);
    const { prefix, suffix } = extractPrefixSuffix(fileModel(['before', long, 'after']), { lineNumber: 2, column: 5001 });
    expect(prefix).toBe('a'.repeat(bytes(prefix)));
    expect(prefix.length).toBeGreaterThan(2000);
    expect(suffix).toBe('b'.repeat(bytes(suffix)));
    // An emoji is never split at the cut.
    const emoji = extractPrefixSuffix(fileModel(['😀'.repeat(3000)]), { lineNumber: 1, column: 3001 });
    expect(emoji.prefix).toBe('😀'.repeat(emoji.prefix.length / 2));
    expect(emoji.suffix).toBe('😀'.repeat(emoji.suffix.length / 2));
  });

  it('measures UTF-8 as the hub does', () => {
    for (const s of ['', 'abc', 'é', '中文', '😀x', 'a\ud800b', '\udc00']) expect(utf8Length(s)).toBe(bytes(s));
  });

  it('cuts what the suggestion repeats of the text after the cursor', () => {
    expect(trimOverlap('foo(a, b))', ');')).toBe('foo(a, b)');
    expect(trimOverlap('value', '\nnext')).toBe('value');
    expect(trimOverlap('x', ']')).toBe('x');
  });

  it('typing what a suggestion begins with keeps the rest without asking again; events name the completion', async () => {
    let line = 'const a = ';
    const model = {
      uri: { scheme: 'file', path: '/a.ts' },
      getVersionId: () => 1,
      getLanguageId: () => 'typescript',
      getLineCount: () => 1,
      getLineContent: () => line,
    };
    let pos = { lineNumber: 1, column: line.length + 1 };
    const editor = { getModel: () => model, getPosition: () => pos, getOption: () => false };
    const entry: EditorCompleteEntry = {
      editor: editor as never,
      monaco: { editor: { EditorOption: { readOnly: 99 } } } as never,
      composing: false,
    };
    const runComplete = vi.fn(async () => ({
      task: 'complete' as const,
      provider: 'local',
      model: 'm',
      text: 'compute(1);',
      completionId: 'c1',
      durationMs: 5,
    }));
    const events: unknown[] = [];
    const provider = createInlineCompletionsProvider(new Map([[editor as never, entry]]), {
      tuning: () => ({ ...COMPLETE_DEFAULTS, debounceMs: 1 }),
      isEnabled: () => true,
      isViewOnly: () => false,
      expectedModelVersion: () => '',
      runComplete,
      record: (e) => void events.push(e),
    });
    const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
    const first = await provider.provideInlineCompletions(model as never, pos as never, {} as never, token as never);
    expect(first?.items[0]?.insertText).toBe('compute(1);');
    expect(runComplete).toHaveBeenCalledWith(
      expect.objectContaining({ multiline: false, maxTokens: COMPLETE_DEFAULTS.maxTokens }),
      expect.anything(),
    );
    line = 'const a = comp';
    pos = { lineNumber: 1, column: line.length + 1 };
    const again = await provider.provideInlineCompletions(model as never, pos as never, {} as never, token as never);
    expect(again?.items[0]?.insertText).toBe('ute(1);');
    expect(runComplete).toHaveBeenCalledTimes(1);
    provider.handleItemDidShow?.(again as never, again!.items[0] as never, '', {} as never);
    provider.handleEndOfLifetime?.(again as never, again!.items[0] as never, { kind: 0 } as never, {} as never);
    expect(events).toEqual([
      { type: 'complete.shown', id: 'c1' },
      { type: 'complete.accepted', id: 'c1', chars: 7 },
    ]);
  });

  it('LocalModelsPanel renders LoadingState before status loads', async () => {
    definePlugins([aiPlugin]);
    const prevValues = useSettings.getState().values;
    const prevStatus = useAi.getState().status;
    const prevRefresh = useAi.getState().refreshStatus;
    useSettings.setState({ values: { ...prevValues, 'plugins.ai.enabled': { value: true, source: 'global' } } });
    useAi.setState({ status: undefined, refreshStatus: vi.fn(async () => {}) });
    try {
      await act(async () => {
        root.render(
          createElement(LocalModelsPanel, {
            provider: {
              id: 'local',
              type: 'local',
              name: 'Local',
              enabled: true,
              visibleModels: [],
              manualModels: [],
              caps: [],
              status: { available: true },
            },
            viewOnly: false,
          }),
        );
      });
      expect(host.querySelector('.ui-loading')).not.toBeNull();
    } finally {
      useSettings.setState({ values: prevValues });
      useAi.setState({ status: prevStatus, refreshStatus: prevRefresh });
    }
  });
});
