// Re-exports shared AI <-> Git extension hooks from plugins/platform so
// internal Git callers and tests keep working without cross-plugin imports.
export {
  consumeDiffJump,
  gitAiHooksApi,
  registerGitAiHooks,
  requestDiffJump,
  useGitAiHooks,
  type DiffJumpMatch,
  type DiffJumpTarget,
  type GitAiHooksApi,
  type GitAiHooksState,
  type GitBatchReviewProps,
  type GitCommitActionProps,
  type GitDiffReviewContext,
  type GitHunkSummaryProps,
} from '../platform';
