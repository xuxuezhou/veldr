// Schemas, size limits and wire types for the Hub AI Assistant routes
// (/api/p/ai/*). Input is validated strictly at the HTTP boundary; the server
// returns error codes, never user-facing prose.
import { z } from '../../backend/shared/vendor/zod.ts';
import { Fail } from '../../backend/plugin-api/errors.ts';
import {
  AI_EVENT_TYPES,
  AI_SURFACES,
  MAX_EVENTS,
  USAGE_RANGES,
  MAX_COMPLETE_PREFIX_BYTES,
  MAX_COMPLETE_SUFFIX_BYTES,
  MAX_REVIEW_HUNKS_PER_FILE,
  MAX_REVIEW_FILES,
  MAX_REVIEW_TOTAL_HUNKS,
  MAX_SURROUNDING_BYTES,
  type AiClientEvent,
  type ClearCacheInput,
  type ReviewFileInput,
} from './shared/contract.ts';
export type {
  AiTaskKind,
  TaskAvailability,
  AiStatusResponse as StatusResponse,
  TextRunResponse,
  ReviewItemResult,
  ReviewRunResponse,
  ReviewItemStatus,
  FallbackFrom,
  UsageRange,
} from './shared/contract.ts';
export { MAX_REVIEW_HUNK_BYTES, MAX_REVIEW_HUNK_LINES } from './shared/contract.ts';

/** Per-task input size caps in UTF-8 bytes. */
export const MAX_EXPLAIN_BYTES = 32 << 10;
export const MAX_TRANSLATE_BYTES = 32 << 10;
export const MAX_POLISH_BYTES = 32 << 10;
export const MAX_RUN_BODY_BYTES = 512 << 10;

const LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/;
const HEX64_RE = /^[a-f0-9]{64}$/;
// Review hunk ids are `h-<16 hex>` with `~2`, `~3`… for identical hunks of one file (plugins/ai/ui/hunks.ts).
const SAFE_ID_RE = /^[A-Za-z0-9._:~-]{1,128}$/;

const optionalLang = z.string().regex(LANG_RE, 'invalid BCP-47 language tag').optional();
const requiredLang = z.string().regex(LANG_RE, 'invalid BCP-47 language tag');

export const commitRunSchema = z.object({
  task: z.literal('commit'),
  machine: z.string().min(1).max(256),
  repo: z.string().min(1).max(4096),
  language: optionalLang,
});

export const explainRunSchema = z.object({
  task: z.literal('explain'),
  text: z.string().refine((s) => s.trim().length > 0, 'text is empty'),
  language: optionalLang,
  filePath: z.string().max(1024).optional(),
  codeLanguage: z.string().max(64).optional(),
  surrounding: z
    .object({
      before: z.string().optional(),
      after: z.string().optional(),
    })
    .optional(),
});

export const translateRunSchema = z.object({
  task: z.literal('translate'),
  text: z.string().refine((s) => s.trim().length > 0, 'text is empty'),
  targetLanguage: requiredLang,
  sourceHint: z.enum(['code_comment', 'chat_message', 'text']).optional(),
  /** The editor's language of a selection from a file (Monaco's id). */
  codeLanguage: z.string().max(64).optional(),
});

/** What a dictation that continues says it follows (the text dictated
 * just before), at most. */
export const MAX_POLISH_CONTEXT_CHARS = 2000;

export const polishRunSchema = z.object({
  task: z.literal('polish'),
  text: z.string().refine((s) => s.trim().length > 0, 'text is empty'),
  language: optionalLang,
  surface: z.enum(['terminal', 'chat', 'editor']).optional(),
  /** The text dictated just before in the same dictation, which this one
   * continues. */
  context: z.string().max(MAX_POLISH_CONTEXT_CHARS).optional(),
});

/** A dictation the user kept (POST /dictation/habits): what was heard and
 * what they kept, each cut to HABIT_MAX_CHARS by the store. */
export const habitSchema = z.object({
  surface: z.enum(['terminal', 'chat', 'editor']),
  raw: z
    .string()
    .max(8 << 10)
    .refine((s) => s.trim().length > 0, 'raw is empty'),
  final: z
    .string()
    .max(8 << 10)
    .refine((s) => s.trim().length > 0, 'final is empty'),
});

export const reviewHunkSchema = z.object({
  hunkId: z.string().regex(SAFE_ID_RE, 'invalid hunkId'),
  contentHash: z.string().regex(HEX64_RE, 'invalid contentHash'),
  contextHash: z.string().regex(HEX64_RE, 'invalid contextHash'),
  oldStart: z.number().int().min(0),
  oldLines: z.number().int().min(0),
  newStart: z.number().int().min(0),
  newLines: z.number().int().min(0),
  // Bounded overall by MAX_RUN_BODY_BYTES; hunks exceeding MAX_REVIEW_HUNK_BYTES
  // are returned as per-hunk { status: 'unavailable', reason: 'too_large' }.
  diffText: z.string(),
  contextBefore: z.string().optional(),
  contextAfter: z.string().optional(),
  binary: z.boolean().optional(),
  tooLarge: z.boolean().optional(),
});

export const reviewFileSchema = z.object({
  path: z.string().min(1).max(1024),
  mode: z.enum(['worktree', 'staged', 'commit', 'compare']).optional(),
  rev: z.string().max(256).optional(),
  rev2: z.string().max(256).optional(),
  binary: z.boolean().optional(),
  tooLarge: z.boolean().optional(),
  hunks: z.array(reviewHunkSchema).max(MAX_REVIEW_HUNKS_PER_FILE),
}) satisfies z.ZodType<ReviewFileInput>;

export const reviewRunSchema = z
  .object({
    task: z.literal('review'),
    machine: z.string().min(1).max(256),
    repo: z.string().min(1).max(4096),
    language: optionalLang,
    scope: z.enum(['hunk', 'file', 'batch']).default('hunk'),
    cacheOnly: z.boolean().optional(),
    /** One sentence per hunk (the review queue's rows): why the change was
     * made and what it does, cached apart from the full explanations. */
    brief: z.boolean().optional(),
    files: z.array(reviewFileSchema).min(1).max(MAX_REVIEW_FILES),
  })
  .refine((r) => r.files.reduce((n, f) => n + f.hunks.length, 0) <= MAX_REVIEW_TOTAL_HUNKS, {
    message: `at most ${MAX_REVIEW_TOTAL_HUNKS} hunks per request`,
  });

export const completeRunSchema = z.object({
  task: z.literal('complete'),
  filePath: z.string().max(1024).optional(),
  codeLanguage: z.string().max(64).optional(),
  prefix: z.string(),
  suffix: z.string().default(''),
  maxTokens: z.number().int().min(1).max(256).optional(),
  /** Whether the completion may go past the cursor's line (else it ends at a newline). */
  multiline: z.boolean().optional(),
  /** Client editor session identifier used with the authenticated principal to
   * isolate per-session FIM superseding without cross-user cancellation. */
  sessionId: z.string().trim().min(1).max(128).optional(),
});

export const runRequestSchema = z.discriminatedUnion('task', [
  commitRunSchema,
  reviewRunSchema,
  explainRunSchema,
  translateRunSchema,
  polishRunSchema,
  completeRunSchema,
]);
export type RunRequest = z.output<typeof runRequestSchema>;
export type CommitRunRequest = z.output<typeof commitRunSchema>;
export type ReviewRunRequest = z.output<typeof reviewRunSchema>;
export type ExplainRunRequest = z.output<typeof explainRunSchema>;
export type TranslateRunRequest = z.output<typeof translateRunSchema>;
export type PolishRunRequest = z.output<typeof polishRunSchema>;
export type CompleteRunRequest = z.output<typeof completeRunSchema>;

function assertMaxUtf8(value: string | undefined, max: number, label: string): void {
  if (value !== undefined && Buffer.byteLength(value, 'utf8') > max) {
    throw new Fail('too_large', 413, `${label} exceeds ${max} bytes`);
  }
}

/** Enforces per-field UTF-8 byte caps with canonical HTTP 413 too_large.
 * Oversized review hunk diffText is intentionally left for ReviewService so
 * it marks that single hunk unavailable without rejecting the whole batch. */
export function checkRunPayloadBounds(req: RunRequest): void {
  switch (req.task) {
    case 'explain':
      assertMaxUtf8(req.text, MAX_EXPLAIN_BYTES, 'text');
      assertMaxUtf8(req.surrounding?.before, MAX_SURROUNDING_BYTES, 'surrounding.before');
      assertMaxUtf8(req.surrounding?.after, MAX_SURROUNDING_BYTES, 'surrounding.after');
      break;
    case 'translate':
      assertMaxUtf8(req.text, MAX_TRANSLATE_BYTES, 'text');
      break;
    case 'polish':
      assertMaxUtf8(req.text, MAX_POLISH_BYTES, 'text');
      break;
    case 'complete':
      assertMaxUtf8(req.prefix, MAX_COMPLETE_PREFIX_BYTES, 'prefix');
      assertMaxUtf8(req.suffix, MAX_COMPLETE_SUFFIX_BYTES, 'suffix');
      break;
    case 'review':
      for (const f of req.files) {
        for (const h of f.hunks) {
          assertMaxUtf8(h.contextBefore, MAX_SURROUNDING_BYTES, 'contextBefore');
          assertMaxUtf8(h.contextAfter, MAX_SURROUNDING_BYTES, 'contextAfter');
        }
      }
      break;
    case 'commit':
      break;
  }
}

export const usageRangeSchema = z.enum(USAGE_RANGES);

export const clearCacheSchema = z.object({
  scope: z.enum(['all', 'machine', 'repo', 'file', 'hunk']),
  machine: z.string().min(1).max(256).optional(),
  repo: z.string().min(1).max(4096).optional(),
  path: z.string().min(1).max(1024).optional(),
  hunkDigest: z.string().regex(HEX64_RE).optional(),
}) satisfies z.ZodType<ClearCacheInput>;
export type ClearCacheRequest = z.output<typeof clearCacheSchema>;

/** At most this many `path` parameters narrow `GET /api/p/ai/cache`'s per-file listing. */
export const MAX_CACHE_QUERY_PATHS = 64;

/** `GET /api/p/ai/cache?machine=&repo=[&path=…]`: a repository's per-file listing. */
export const cacheFilesQuerySchema = z.object({
  machine: z.string().min(1).max(256),
  repo: z.string().min(1).max(4096),
  paths: z.array(z.string().min(1).max(1024)).max(MAX_CACHE_QUERY_PATHS),
});

export const eventsSchema = z.object({
  events: z
    .array(
      z.object({
        type: z.enum(AI_EVENT_TYPES),
        id: z.string().regex(SAFE_ID_RE).optional(),
        chars: z
          .number()
          .int()
          .min(0)
          .max(1 << 20)
          .optional(),
        surface: z.enum(AI_SURFACES).optional(),
      }),
    )
    .max(MAX_EVENTS),
}) satisfies z.ZodType<{ events: AiClientEvent[] }>;

/** Public HTTP/protocol error codes emitted by the AI assistant feature. */
export const ERROR_CODES = [
  'already_downloading',
  'bad_request',
  'busy',
  'cancelled',
  'conflict',
  'engine_unavailable',
  'internal',
  'io',
  'isolation_unverified',
  'model_not_installed',
  'model_unavailable',
  'not_configured',
  'not_found',
  'nothing_staged',
  'offline',
  'opt_in_required',
  'provider_disabled',
  'provider_error',
  'provider_missing',
  'provider_unavailable',
  'read_only',
  'service_unavailable',
  'timeout',
  'too_large',
  'unsupported',
  'upgrade_required',
  'version_unsupported',
  'warming',
] as const;
