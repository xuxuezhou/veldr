// AI route failures carry the provider, model and any actionable detail.
import { answer, ApiError, errorText, failureCode, failureDetail, jsonInit, request, withDetail, type AnswerBody } from '@host/http';
import { t, type MessageKey } from '@host/i18n';
import { ProviderError, providerFailureText, providerInfoOf, useProviders } from '@host/providers';

import { nameOf } from '@host/aiLabels';
import type {
  AiTaskKind,
  SubscriptionIsolation,
  AiStatusResponse,
  TextRunResponse,
  ReviewFileInput,
  ReviewItemResult as WireItem,
  ReviewRunResponse as WireReview,
  ModelStatusView,
  RuntimeInstallStatus,
  UsageRange,
  AiStatsResponse,
  AiUsageResponse,
  AiCacheSummary,
  AiCacheFilesResponse,
  ClearCacheInput,
} from '../shared/contract.ts';

/** A failure of the assistant's routes: a provider's failure, with which
 * entry and model (ProviderError's provider) and what was said (detail). */
export class AiError extends ProviderError {}

const fail = (r: Response, j: AnswerBody) =>
  new AiError(failureCode(r, j), j.message ?? r.statusText, providerInfoOf(j), failureDetail(j), r.status);

/** Added by the client when an explanation came from the backup. */
export interface ReviewItemResult extends WireItem {
  fallback?: boolean;
}
export interface ReviewRunResponse extends WireReview {
  items: ReviewItemResult[];
}

export function defaultTargetLanguage(uiLocale: string, settingValue?: string): string {
  const custom = (settingValue ?? '').trim();
  if (custom) return custom;
  if (uiLocale.toLowerCase().startsWith('zh')) return 'zh-CN';
  return 'en';
}

/** An entry's name in the registry, else its id. */
export function entryName(id: string): string {
  const p = useProviders.getState().providers.find((x) => x.id === id);
  return p ? nameOf(p) : id;
}

/** Between the entry's name and the model in sourceLabel. */
const SOURCE_SEPARATOR = ' · ';

/** Which entry and model wrote a result, as people read it ("OpenAI ·
 * gpt-4.1-mini"): the entry's name, and the model when it is known (an
 * agent on its own default model may name none), marked when the task's
 * backup wrote it. '' when neither is known. */
export function sourceLabel(provider: string | undefined, model: string | undefined, fallback = false): string {
  const label = [provider ? entryName(provider) : '', model ?? ''].filter(Boolean).join(SOURCE_SEPARATOR);
  return label && fallback ? t('ai.source.fallback', { source: label }) : label;
}

/** The items of a review response, each explanation with the entry that
 * wrote it: the response's (the cache's key holds the entry), or the
 * backup's that a cacheOnly lookup names on the item. */
function withProvider(res: WireReview): ReviewRunResponse {
  return {
    ...res,
    items: res.items.map((i) => {
      if (!i.summary) return i;
      if (i.provider) return i.provider === res.provider ? i : { ...i, fallback: true };
      return { ...i, provider: res.provider, ...(res.fallbackFrom ? { fallback: true } : {}) };
    }),
  };
}

/** A failure as the user reads it: the assistant's text for the code (else
 * the registry's, else the common one), then which provider and model, and
 * what the provider or its agent said (its HTTP status and message: their
 * own words about the user's request, such as a usage limit's). */
export function aiErrorText(e: unknown): string {
  if (!(e instanceof ApiError)) return e instanceof Error && e.message ? errorText(e) : t('ai.error.failed');
  return providerFailureText(e, entryName, 'ai.error', 'aiProviders.error');
}

/** Why a reviewed hunk has no explanation: its reason's text, with what
 * the provider said when it failed. */
export function reviewItemText(reason: string, detail?: string): string {
  return withDetail(reasonText(reason), detail);
}

export function reasonText(code?: string): string {
  if (!code) return '';
  return aiErrorText(new AiError(code, code));
}

function postInit(body: unknown, signal?: AbortSignal): RequestInit {
  return { ...jsonInit('POST', body), signal };
}

function deleteInit(body: unknown, signal?: AbortSignal): RequestInit {
  return { ...jsonInit('DELETE', body), signal };
}

/** The reasons a task cannot run that its settings fix (a model to choose,
 * a provider to turn on or sign in to, a model to download). */
const FIXED_IN_SETTINGS = new Set([
  'not_configured',
  'provider_missing',
  'provider_disabled',
  'model_unavailable',
  'auth_required',
  'opt_in_required',
  'model_not_installed',
]);
export const fixedInSettings = (code: string | undefined): boolean => !!code && FIXED_IN_SETTINGS.has(code);

/** Opens Settings › AI at the purpose of task (its model). */
export function openTaskSettings(task: AiTaskKind): void {
  void import('@host/windowState').then(({ useStore }) =>
    useStore.getState().openSettings({ page: 'aiproviders', row: `purpose.ai.${task}` }),
  );
}

/** What a task's button says while the task cannot run: why, and that a
 * click opens its settings when they fix it. */
export function notReadyTitle(task: AiTaskKind, reason: string | undefined): string {
  const why = reasonText(reason ?? 'not_configured');
  return fixedInSettings(reason ?? 'not_configured') ? `${why} ${t('ai.setupHint', { task: taskLabel(task) })}` : why;
}

/** The assistant's routes (plugins/ai). */
const BASE = '/api/p/ai';
const RUN_URL = `${BASE}/run`;
const CACHE_URL = `${BASE}/cache`;
const HABITS_URL = `${BASE}/dictation/habits`;
const RUNTIME_URL = `${BASE}/runtime`;
const modelUrl = (id: string) => `${BASE}/models/${encodeURIComponent(id)}`;

export const aiApi = {
  status: async (signal?: AbortSignal): Promise<AiStatusResponse> =>
    answer<AiStatusResponse>(await request(`${BASE}/status`, { signal }), fail),

  runCommit: async (params: { machine: string; repo: string; language?: string }, signal?: AbortSignal): Promise<TextRunResponse> =>
    answer<TextRunResponse>(await request(RUN_URL, postInit({ task: 'commit', ...params }, signal)), fail),

  runExplain: async (
    params: {
      text: string;
      language?: string;
      filePath?: string;
      codeLanguage?: string;
      surrounding?: { before?: string; after?: string };
    },
    signal?: AbortSignal,
  ): Promise<TextRunResponse> => answer<TextRunResponse>(await request(RUN_URL, postInit({ task: 'explain', ...params }, signal)), fail),

  runTranslate: async (
    params: { text: string; targetLanguage: string; sourceHint?: 'code_comment' | 'chat_message' | 'text'; codeLanguage?: string },
    signal?: AbortSignal,
  ): Promise<TextRunResponse> => answer<TextRunResponse>(await request(RUN_URL, postInit({ task: 'translate', ...params }, signal)), fail),

  runPolish: async (
    params: { text: string; language?: string; surface?: 'terminal' | 'chat' | 'editor'; context?: string },
    signal?: AbortSignal,
  ): Promise<TextRunResponse> => answer<TextRunResponse>(await request(RUN_URL, postInit({ task: 'polish', ...params }, signal)), fail),

  runComplete: async (
    params: {
      filePath?: string;
      codeLanguage?: string;
      prefix: string;
      suffix?: string;
      maxTokens?: number;
      multiline?: boolean;
      sessionId?: string;
    },
    signal?: AbortSignal,
  ): Promise<TextRunResponse> => answer<TextRunResponse>(await request(RUN_URL, postInit({ task: 'complete', ...params }, signal)), fail),

  runReview: async (
    params: {
      machine: string;
      repo: string;
      language?: string;
      scope: 'hunk' | 'file' | 'batch';
      cacheOnly?: boolean;
      /** One sentence per hunk (Git's review queue), cached apart. */
      brief?: boolean;
      files: ReviewFileInput[];
    },
    signal?: AbortSignal,
  ): Promise<ReviewRunResponse> =>
    withProvider(await answer<WireReview>(await request(RUN_URL, postInit({ task: 'review', ...params }, signal)), fail)),

  models: async (signal?: AbortSignal): Promise<{ models: ModelStatusView[] }> =>
    answer<{ models: ModelStatusView[] }>(await request(`${BASE}/models`, { signal }), fail),

  installModel: async (id: string, signal?: AbortSignal): Promise<ModelStatusView> =>
    answer<ModelStatusView>(await request(`${modelUrl(id)}/install`, { method: 'POST', signal }), fail),

  cancelModelInstall: async (id: string, signal?: AbortSignal): Promise<{ ok: boolean; cancelled: boolean }> =>
    answer<{ ok: boolean; cancelled: boolean }>(await request(`${modelUrl(id)}/install`, { method: 'DELETE', signal }), fail),

  removeModel: async (id: string, signal?: AbortSignal): Promise<{ ok: boolean; removed: boolean }> =>
    answer<{ ok: boolean; removed: boolean }>(await request(modelUrl(id), { method: 'DELETE', signal }), fail),

  installRuntime: async (signal?: AbortSignal): Promise<RuntimeInstallStatus> =>
    answer<RuntimeInstallStatus>(await request(`${RUNTIME_URL}/install`, { method: 'POST', signal }), fail),

  cancelRuntimeInstall: async (signal?: AbortSignal): Promise<{ ok?: boolean; cancelled: boolean }> =>
    answer<{ ok?: boolean; cancelled: boolean }>(await request(`${RUNTIME_URL}/install`, { method: 'DELETE', signal }), fail),

  removeRuntime: async (signal?: AbortSignal): Promise<{ ok?: boolean; removed: boolean }> =>
    answer<{ ok?: boolean; removed: boolean }>(await request(RUNTIME_URL, { method: 'DELETE', signal }), fail),

  /** Loads the local completion model ahead of the first completion. */
  warmComplete: async (signal?: AbortSignal): Promise<{ state: 'ready' | 'loading' | 'unavailable'; reason?: string }> =>
    answer(await request(`${BASE}/complete/warm`, postInit({}, signal)), fail),

  stats: async (range: UsageRange, signal?: AbortSignal): Promise<AiStatsResponse> =>
    answer<AiStatsResponse>(await request(`${BASE}/stats?range=${encodeURIComponent(range)}`, { signal }), fail),

  usage: async (range: UsageRange, signal?: AbortSignal): Promise<AiUsageResponse> =>
    answer<AiUsageResponse>(await request(`${BASE}/usage?range=${encodeURIComponent(range)}`, { signal }), fail),

  cache: async (signal?: AbortSignal): Promise<AiCacheSummary> => answer<AiCacheSummary>(await request(CACHE_URL, { signal }), fail),

  /** A repository's cached review explanations per file, only `paths` when given (at most 64). */
  cacheFiles: async (machine: string, repo: string, paths: readonly string[] = [], signal?: AbortSignal): Promise<AiCacheFilesResponse> => {
    const q = new URLSearchParams({ machine, repo });
    for (const p of paths) q.append('path', p);
    return answer<AiCacheFilesResponse>(await request(`${CACHE_URL}?${q}`, { signal }), fail);
  },

  clearCache: async (input: ClearCacheInput, signal?: AbortSignal): Promise<{ ok: boolean; removed: number }> =>
    answer<{ ok: boolean; removed: number }>(await request(CACHE_URL, deleteInit(input, signal)), fail),

  /** The user's last dictations, which polishing learns from. */
  habits: async (signal?: AbortSignal): Promise<DictationHabitsResponse> =>
    answer<DictationHabitsResponse>(await request(HABITS_URL, { signal }), fail),

  addHabit: async (habit: Omit<DictationHabit, 'at'>, signal?: AbortSignal): Promise<void> => {
    await answer(await request(HABITS_URL, postInit(habit, signal)), fail);
  },

  clearHabits: async (signal?: AbortSignal): Promise<{ removed: number }> =>
    answer<{ removed: number }>(await request(HABITS_URL, { method: 'DELETE', signal }), fail),

  /** Forgets one, by the id the list gave. */
  deleteHabit: async (id: number, signal?: AbortSignal): Promise<{ removed: boolean }> =>
    answer<{ removed: boolean }>(await request(`${HABITS_URL}/${id}`, { method: 'DELETE', signal }), fail),
};

/** A dictation the user kept: what was heard and what they kept of it. */
export interface DictationHabit {
  surface: 'chat' | 'terminal' | 'editor';
  raw: string;
  final: string;
  at: number;
  /** Its row, to forget it alone; hubs of earlier releases give none. */
  id?: number;
}

export interface DictationHabitsResponse {
  habits: DictationHabit[];
  /** How many are kept, at most, and for how many days. */
  limit: number;
  days: number;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatTokensCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function taskLabel(task: string): string {
  const key = `ai.task.${task}` as MessageKey;
  return t(key);
}

export function isolationLabel(tier: SubscriptionIsolation): string {
  return t(`ai.isolation.${tier}` as MessageKey);
}
