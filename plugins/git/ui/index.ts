import { provideGitAiHooks } from './aiHooks';
// Git (docs/features/31-git.md): VS Code's Source Control and the Git
// Graph extension in one, without VS Code. A panel of the right sidebar
// for the focused pane's repository, a graph pane and a diff pane in
// Monaco, and the file explorer's colors for changed files. The hub's
// side is plugins/git, the machine's
// plugins/git/machine/index.ts.
import type { PluginDef } from '@host/contributions';
import { manifestBase } from '@host/manifest';
import { GitRepoService } from '@host/services';
import { loadSides } from './diffSides';
import { focusedRepo, gitCommands } from './commands';
import { gitContext } from './context';
import { followFiles } from './follow';
import { DiffPane, registerIndexWriter } from './DiffPane';
import { diffMenu } from './diffMenu';
import { GitPanel } from './GitPanel';
import { GraphPane } from './GraphPane';
import { ReviewPane } from './ReviewPane';
import { diffOf, gitManifest } from './manifest';
import { bindPanelMemory } from './memory';
import { openDiff, openGraph, openReviewQueue } from './ops';
import { getRepoBranch, watchRepoBranch, getReposOf, watchReposOf, gitWatchMessage, followGitActivity } from './state';

/** Opens a view of the focused pane's repository (its graph, its review queue). */
async function ofFocused(open: (m: string, repo: string) => unknown) {
  const at = await focusedRepo();
  if (at) await open(at.ref.m, at.ref.repo);
}

export const gitPlugin: PluginDef = {
  ...manifestBase(gitManifest),
  activate(ctx) {
    ctx.onDeactivate(registerIndexWriter());
    const { signal } = ctx;
    const requestSignal = (other?: AbortSignal) => (other ? AbortSignal.any([signal, other]) : signal);
    const observe = (subscribe: typeof watchRepoBranch) => (m: string, path: string, update: () => void) => {
      if (signal.aborted) return () => {};
      const listener = ctx.onDeactivate(subscribe(m, path, update));
      return () => listener.dispose();
    };
    ctx.services.provide(GitRepoService, {
      getRepoBranch,
      getReposOf,
      watchRepoBranch: observe(watchRepoBranch),
      watchReposOf: observe(watchReposOf),
      openDiff: (m, view, from, opts) => (signal.aborted ? undefined : openDiff(m, view, from, opts)),
      readDiff: (m, view, other, maxBytes) => loadSides(m, view, requestSignal(other), { maxBytes }),
    });
    provideGitAiHooks(ctx);
    bindPanelMemory(ctx);
    followGitActivity(ctx);
    followFiles(ctx);
  },
  onMessage(m, data) {
    gitWatchMessage(m, data);
  },
  panels: [{ ...gitManifest.panels[0], component: GitPanel }],
  agentContext: gitContext,
  paneViews: {
    graph: {
      ...gitManifest.paneViews.graph,
      component: GraphPane,
    },
    review: {
      ...gitManifest.paneViews.review,
      component: ReviewPane,
    },
    diff: {
      ...gitManifest.paneViews.diff,
      // The file's actions, as its row in the Git panel has them.
      menu: (m, v) => diffMenu(m, v, diffOf(v)),
      component: DiffPane,
    },
  },
  commands: {
    'git.graph': { ...gitManifest.commands['git.graph'], run: () => void ofFocused(openGraph) },
    'git.reviewQueue': { ...gitManifest.commands['git.reviewQueue'], run: () => void ofFocused(openReviewQueue) },
    ...gitCommands,
  },
};
