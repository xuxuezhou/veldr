// Shared platform registry for AI <-> Git UI extension hooks (commit message
// generation, diff review toolbar/overlay, batch review, and diff hunk jumps).
// Hosted in plugins/platform so neither the AI nor Git plugin imports the other
// and AI can register its hooks at startup without eagerly loading Git.
import { create } from 'zustand';
import { GitAiHooksService, type DiffJumpMatch, type DiffJumpTarget, type GitAiHooksApi, type GitAiHooksState } from './contracts';
import { serviceRegistry } from './services';

export const useGitAiHooks = create<GitAiHooksState>(() => ({}));

let jumpNonce = 0;

export function requestDiffJump(target: Omit<DiffJumpTarget, 'nonce'>): void {
  useGitAiHooks.setState({ pendingJump: { ...target, nonce: ++jumpNonce } });
}

export function consumeDiffJump(match: DiffJumpMatch): DiffJumpTarget | undefined {
  const j = useGitAiHooks.getState().pendingJump;
  if (
    !j ||
    j.machine !== match.machine ||
    j.repo !== match.repo ||
    j.path !== match.path ||
    j.mode !== match.mode ||
    (j.rev ?? '') !== (match.rev ?? '') ||
    (j.rev2 ?? '') !== (match.rev2 ?? '')
  ) {
    return undefined;
  }
  useGitAiHooks.setState({ pendingJump: undefined });
  return j;
}

export function registerGitAiHooks(next: Omit<GitAiHooksState, 'pendingJump'>): () => void {
  useGitAiHooks.setState(next);
  return () => {
    const cur = useGitAiHooks.getState();
    const cleared: Partial<GitAiHooksState> = { pendingJump: undefined };
    if (cur.commitAction === next.commitAction) cleared.commitAction = undefined;
    if (cur.diffToolbarAction === next.diffToolbarAction) cleared.diffToolbarAction = undefined;
    if (cur.diffOverlay === next.diffOverlay) cleared.diffOverlay = undefined;
    if (cur.batchReviewAction === next.batchReviewAction) cleared.batchReviewAction = undefined;
    if (cur.hunkSummary === next.hunkSummary) cleared.hunkSummary = undefined;
    useGitAiHooks.setState(cleared);
  };
}

export const gitAiHooksApi: GitAiHooksApi = {
  register: registerGitAiHooks,
  useHooks: useGitAiHooks,
  requestDiffJump,
  consumeDiffJump,
};

serviceRegistry.provide(GitAiHooksService, gitAiHooksApi);
