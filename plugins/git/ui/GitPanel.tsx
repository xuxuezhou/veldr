import { isHtmlElement, isDomNode, useWindow } from '@workspace/ui/window';
// The Git panel, as VS Code's Source Control view in four views (docs/
// features/31-git.md), each a tab or a section of its own stacked with the
// tabs (the kit's PanelViews): Changes (the commit box, then the groups
// Merge Changes, Staged Changes, Changes and Untracked Changes when shown
// apart, as collapsible sections, as a list or a tree of folders, whose rows
// behave as the file explorer's: selection and its mode, keys, context
// menu, file icons, the Git marks' colors), History (every commit, in the
// kit's Table, as VS Code's Source Control Graph), Stashes and Remotes.
// What it shows, in its header's scope row: the repository of the focused
// pane's directory (or one pinned) and its branch, with Sync (ahead and
// behind), Pull and Push; fetch and the rest are in its "⋯". Each view
// says its own part of a header (Select, New, its actions); the panel's
// part is the same for all.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronsDownUp,
  CloudUpload,
  FileDiff,
  FileText,
  FolderGit2,
  GitBranch,
  GitFork,
  GitGraph,
  ListChecks,
  List,
  ListTree,
  Minus,
  Plus,
  RefreshCw,
  Undo2,
} from 'lucide-react';
import { useStore } from '@host/windowState';
import { useWorkbenchTarget } from '@host/panelScope';
import { useGitAiHooks } from './aiHooks';
import { openMenu, type MenuEntry, type MenuItem } from '@workspace/ui/contextMenu';
import { commandItem, commandsFor } from '@host/commands';
import { runCommand } from '@host/keymap';
import { confirmDialog } from '@workspace/ui/dialogState';
import { dirtyGitIndexCopies } from './indexCopy';
import type { WorkingCopy } from '@host/documents';
import { captureWrite } from '@host/writeContext';
import { askUnsaved } from '@host/unsaved';
import { isMac } from '@workspace/input/keys';
import { isDeleteKey } from '@host/rowKeys';
import { t, type MessageKey } from '@host/i18n';
import { setSetting, settingValue, useSettings } from '@host/settings';
import { confirmOrStopAsking } from '@host/askAgain';
import { startVisiblePolling } from '@workspace/ui/scheduler';
import { useSize } from '@host/sizes';
import { usePersistentChoice } from '@workspace/ui/persistentState';
import { revealTop, useScrollView, visibleRange } from '@workspace/ui/windowed';
import type { ObjectRef } from '@workspace/ui/objects';
import {
  Section,
  TreeRow,
  TreeRowHints,
  TypeAhead,
  clearKeepCursor,
  clickAdds,
  clickSelection,
  selectAddRange,
  navigationKey,
  selectAll,
  selectBand,
  selectOnly,
  selectRange,
  selectToggle,
  useSectionOpen,
  type NavRow,
  type Selection,
} from '@host/tree';
import { FileIcon } from '@workspace/session-views/fileIcons';
import { findFiles } from '@host/mentions';
import { useMentionField } from '@workspace/session-views/mentions/useMentions';
import { confirmForcePush, confirmSync, fetchFrom, pickBranch, pickBranchToDelete, pullFrom, pushTo, repoItems } from './pickers';
import { actions } from '@host/workspace';
import { FileExplorerService, FileOpenerService, resolveService, serviceRegistry } from '@host/services';
import { pluginMenuEntries } from '@host/registry';
import { gitApi, type Change, type Stash, type StatusFile, type WorktreeInfo } from './api';
import { folderOf, leafName, letterColor, letterMark } from './shared';
import { baseName, discard, join, openDiff, openGraph, openReviewQueue, openStatusDiff, short } from './ops';
import { onChangeAction, showRepo } from './shownRepo';
import { fileEntries } from './fileMenu';
import { History } from './History';
import { changed, forgetRepos, repoKey, runGit, useGit, useRepo, useReposOf, type RepoState } from './state';
import { lastShown, panelMemory, useCommitDraft, useKept } from './memory';
import { Remotes } from './Remotes';
import { Stashes, useStashes } from './Stashes';
import {
  Badge,
  disabledTriggerProps,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  Marquee,
  NoticeBar,
  PanelViews,
  PlaceholderRows,
  ScopeSelector,
  SelectionBar,
  Spinner,
  Tooltip,
  useMarquee,
  usePanelHeader,
  useSelectionMode,
  type ActionBarItem,
  type DisabledReason,
  type PanelHeaderConfig,
  type PanelView,
} from '@workspace/ui';
import './git.css';

/** The groups of the status, and the last commit's files while Amend is
 * checked (beside the staged ones: amending rewrites that commit with
 * both). */
export type StatusGroup = 'merge' | 'staged' | 'changes' | 'untracked';
export type Group = StatusGroup | 'lastCommit';

/** The setting that asks before a commit with nothing staged stages all. */
const CONFIRM_COMMIT_ALL = 'git.confirmCommitAll';
export const GROUPS: readonly Group[] = ['merge', 'staged', 'lastCommit', 'changes', 'untracked'];

export interface GroupedFile {
  file: StatusFile;
  /** The letter shown (the side the group is about). */
  letter: string;
}

/** The settings of the panel (plugins/git). */
export const CHANGES_VIEW = 'git.changesView';
export const UNTRACKED_CHANGES = 'git.untrackedChanges';
export const AUTO_FETCH = 'git.autoFetch';

/** The status's files in VS Code's groups: conflicts, the index's changes,
 * the working tree's changes (untracked files among them, or apart when
 * separate). */
export function groupFiles(files: StatusFile[], separate = false): Record<StatusGroup, GroupedFile[]> {
  const out: Record<StatusGroup, GroupedFile[]> = { merge: [], staged: [], changes: [], untracked: [] };
  for (const f of files) {
    if (f.kind === 'ignored') continue;
    if (f.kind === 'unmerged') out.merge.push({ file: f, letter: '!' });
    else if (f.kind === 'untracked') out[separate ? 'untracked' : 'changes'].push({ file: f, letter: 'U' });
    else {
      if (f.x !== '.') out.staged.push({ file: f, letter: f.x });
      if (f.y !== '.') out.changes.push({ file: f, letter: f.y });
    }
  }
  for (const g of Object.values(out)) g.sort((a, b) => a.file.path.localeCompare(b.file.path));
  return out;
}

/** A commit's files as the status would show them staged after a soft
 * reset to its parent, which is what amending rewrites: each with the
 * commit's letter. */
function commitFiles(changes: readonly Change[]): GroupedFile[] {
  return changes
    .map((c): GroupedFile => ({
      file: { path: c.path, orig: c.orig, x: c.status, y: '.', kind: c.orig ? 'renamed' : 'changed', submodule: c.submodule },
      letter: c.status,
    }))
    .sort((a, b) => a.file.path.localeCompare(b.file.path));
}

/** A row of a group: a folder of the tree, or a file. */
export type ChangeRow =
  | {
      kind: 'dir';
      id: string;
      group: Group;
      /** The folder's path from the top level; label is what the row
       * shows (folders with a single folder inside joined: a/b). */
      path: string;
      label: string;
      depth: number;
      parent?: string;
      expanded: boolean;
      /** Every file of the group inside it. */
      files: GroupedFile[];
    }
  | { kind: 'file'; id: string; group: Group; g: GroupedFile; depth: number; parent?: string };

/** A row's id: its group and path (a folder's apart from a file's). */
export const rowId = (group: Group, path: string, dir = false) => `${group}\u0000${dir ? 'd' : 'f'}:${path}`;

/** The rows of a group: its files as a list, or as a tree with folders
 * before files and those with a single folder inside joined (as VS Code
 * compacts them); a collapsed folder (its id in collapsed) hides what is
 * inside. */
export function groupRows(group: Group, files: GroupedFile[], tree: boolean, collapsed: ReadonlySet<string> = new Set()): ChangeRow[] {
  if (!tree) return files.map((g) => ({ kind: 'file', id: rowId(group, g.file.path), group, g, depth: 0 }));
  type Node = { dirs: Map<string, Node>; files: GroupedFile[]; all: GroupedFile[] };
  const node = (): Node => ({ dirs: new Map(), files: [], all: [] });
  const top = node();
  for (const g of files) {
    const parts = g.file.path.replace(/\/$/, '').split('/');
    let n = top;
    for (const p of parts.slice(0, -1)) {
      let next = n.dirs.get(p);
      if (!next) n.dirs.set(p, (next = node()));
      next.all.push(g);
      n = next;
    }
    n.files.push(g);
  }
  const out: ChangeRow[] = [];
  const walk = (n: Node, depth: number, prefix: string, parent?: string) => {
    for (const [name, d] of [...n.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      let label = name;
      let at = d;
      while (at.files.length === 0 && at.dirs.size === 1) {
        const [[k, v]] = [...at.dirs];
        label += '/' + k;
        at = v;
      }
      const path = prefix + label;
      const id = rowId(group, path, true);
      const expanded = !collapsed.has(id);
      out.push({ kind: 'dir', id, group, path, label, depth, parent, expanded, files: at.all });
      if (expanded) walk(at, depth + 1, path + '/', id);
    }
    for (const g of n.files) out.push({ kind: 'file', id: rowId(group, g.file.path), group, g, depth, parent });
  };
  walk(top, 0, '');
  return out;
}

/** The files rows stand for (a folder: those inside), each once. */
export function rowFiles(rows: readonly ChangeRow[]): GroupedFile[] {
  const seen = new Set<string>();
  const out: GroupedFile[] = [];
  for (const r of rows) {
    for (const g of r.kind === 'dir' ? r.files : [r.g]) {
      if (seen.has(g.file.path)) continue;
      seen.add(g.file.path);
      out.push(g);
    }
  }
  return out;
}

/** The repositories of the directory the panel follows: the answer for
 * it, else (while it is asked, or after a failure that says nothing about
 * it) what the panel last showed in this workspace of this machine
 * (memory.ts lastShown), so a terminal's cd inside the repository changes
 * nothing and another workspace or machine never shows this one's. */
function useShownRepos(m: string | undefined, place: string, dir: string | undefined): { roots?: string[]; error?: string } {
  const found = useReposOf(m, dir);
  const known = found.roots !== undefined && !found.error;
  useEffect(() => {
    if (place && known) lastShown.set(place, found.roots!);
  }, [place, known, found.roots]);
  if (known) return found;
  const last = place ? lastShown.get(place) : undefined;
  return last ? { roots: last } : found;
}

/** The panel's view of a repository: its tab, kept in this browser. */
export const GIT_TAB_KEY = 'git.panelTab';
const TABS = ['changes', 'history', 'stashes', 'remotes'] as const;
export type GitTab = (typeof TABS)[number];

/** The commands on a change placed in its own menu section (not repeated
 * under the separator with other plugins' commands on gitChange). */
const CHANGE_HERE: ReadonlySet<string> = new Set(['git.stage', 'git.unstage']);

/** The names of the commands on changes that the files' entries of a
 * change's menu also have, one change and several. */
const CHANGE_LABELS: Record<string, [MessageKey, MessageKey]> = {
  'agent.handTo': ['git.change.handTo', 'git.change.handToMany'],
  'basket.add': ['git.change.addToBasket', 'git.change.addToBasketMany'],
};
export function GitPanel() {
  // What it shows (docs/features/31-git.md): the repository of the pane it
  // follows (via unified WorkbenchTargetScope), or the one pinned in its
  // header's scope row (including repositories on other machines).
  const scope = useWorkbenchTarget('git', { paneKinds: 'any', followOnly: true });
  const machines = useStore((s) => s.machines);
  // The machine followed: the pane's.
  const fm = scope.followed.m ?? undefined;
  const followHome = scope.home;
  // Warm lazy FileExplorerService when GitPanel mounts so file context menus
  // work even when the user opens Git before Files.
  useEffect(() => {
    if (!serviceRegistry.peek(FileExplorerService)) void resolveService(FileExplorerService);
  }, []);
  const shownDir = scope.cwd;
  const { roots, error } = useShownRepos(fm, scope.place, shownDir);
  const reposMap = useGit((s) => s.repos);
  const { allRoots, worktreesMap } = useMemo(() => {
    if (!fm || !roots?.length) return { allRoots: roots, worktreesMap: {} as Record<string, WorktreeInfo> };
    const seen = new Set(roots);
    const out = [...roots];
    const wts: Record<string, WorktreeInfo> = {};
    const collect = (r: string) => {
      const info = reposMap[repoKey(fm, r)]?.info;
      for (const n of info?.nested ?? []) {
        if (!seen.has(n)) {
          seen.add(n);
          out.push(n);
        }
      }
      for (const w of info?.worktrees ?? []) {
        if (w.bare || !w.path) continue;
        if (!wts[w.path] || w.main) wts[w.path] = w;
        if (!seen.has(w.path)) {
          seen.add(w.path);
          out.push(w.path);
        }
      }
    };
    for (const r of roots) collect(r);
    // Also inspect worktrees reported by the currently selected repo (e.g. a nested repo with sibling worktrees).
    for (let i = roots.length; i < out.length; i++) collect(out[i]);
    return { allRoots: out, worktreesMap: wts };
  }, [fm, roots, reposMap]);
  // A repository whose search for nested ones stopped at its bounds.
  const cutShort = fm ? roots?.map((r) => reposMap[repoKey(fm, r)]?.info).find((i) => i?.nestedTruncated) : undefined;
  // Pinned: that repository, on its machine; following: the innermost of
  // the directory followed.
  const pinned = scope.following ? undefined : scope.pinned;
  const pinnedRepo = pinned?.repo;
  const m = pinnedRepo ? pinned!.m : fm;
  const followedRoot = allRoots?.[0];
  const root = pinnedRepo ?? followedRoot;
  const st = useRepo(m, root);
  const pinnedValue = pinnedRepo && pinned ? (pinned.m === fm ? pinnedRepo : `${pinned.m}\0${pinnedRepo}`) : undefined;
  // The repositories it may be pinned to: the one followed with those
  // nested in it and its worktrees, known repositories on other connected
  // machines (so the user can lock directly across machines), and the one pinned.
  const options = useMemo(() => {
    const items = repoItems(allRoots ?? [], {
      kinds: fm ? Object.assign({}, ...(allRoots ?? []).map((r) => reposMap[repoKey(fm, r)]?.info?.nestedKinds)) : undefined,
      worktrees: Object.keys(worktreesMap).length ? worktreesMap : undefined,
      info: (r) => (fm ? reposMap[repoKey(fm, r)]?.info : undefined),
      home: followHome,
    });
    const seenOther = new Set<string>();
    for (const [key, entry] of Object.entries(reposMap)) {
      const sep = key.indexOf('\0');
      if (sep <= 0) continue;
      const otherM = key.slice(0, sep);
      const otherRepo = entry.info?.root ?? key.slice(sep + 1);
      if (!otherRepo || otherM === fm || !machines[otherM]) continue;
      const val = `${otherM}\0${otherRepo}`;
      if (seenOther.has(val)) continue;
      seenOther.add(val);
      items.push({
        value: val,
        label: baseName(otherRepo),
        description: [machines[otherM]?.label ?? otherM, otherRepo].filter(Boolean).join(' · '),
        clipStart: true,
        icon: <FolderGit2 />,
      });
    }
    if (pinnedValue && pinnedRepo && !items.some((i) => i.value === pinnedValue))
      items.push({
        value: pinnedValue,
        label: baseName(pinnedRepo),
        description: [pinned && pinned.m !== fm ? machines[pinned.m]?.label : undefined, pinnedRepo].filter(Boolean).join(' · '),
        clipStart: true,
        icon: <FolderGit2 />,
      });
    return items;
  }, [allRoots, fm, reposMap, worktreesMap, followHome, machines, pinned, pinnedRepo, pinnedValue]);
  /** Pins the repository (on the followed machine or another machine), or
   * follows again. */
  const pin = (val: string | undefined) => {
    if (!val) return scope.pin(undefined);
    const sep = val.indexOf('\0');
    if (sep > 0) {
      scope.pin({ m: val.slice(0, sep), repo: val.slice(sep + 1) });
      return;
    }
    const on = fm ?? m;
    if (on) scope.pin({ m: on, repo: val });
  };
  // A repository nested in the one shown: opened (pinned) from its row.
  const nested = m && root ? reposMap[repoKey(m, root)]?.info?.nested : undefined;
  const openable = useMemo(() => [...new Set([...(m === fm ? (allRoots ?? []) : []), ...(nested ?? [])])], [m, fm, allRoots, nested]);
  const shownWorktrees = useMemo(() => {
    if (m === fm) return worktreesMap;
    const wts: Record<string, WorktreeInfo> = {};
    const list = m && root ? reposMap[repoKey(m, root)]?.info?.worktrees : undefined;
    for (const w of list ?? []) {
      if (w.bare || !w.path) continue;
      if (!wts[w.path] || w.main) wts[w.path] = w;
    }
    return wts;
  }, [m, fm, root, reposMap, worktreesMap]);
  const repoScope = (
    <ScopeSelector<string> options={options} pinned={pinnedValue} followed={followedRoot} label={t('git.repository')} onChange={pin} />
  );

  if (!m) return <GitState repoScope={repoScope}>{<EmptyState>{t('git.noMachine')}</EmptyState>}</GitState>;
  if (!pinnedRepo && allRoots === undefined)
    return <GitState repoScope={repoScope}>{<LoadingState>{t('git.loading')}</LoadingState>}</GitState>;
  if (!root && error)
    return (
      <GitState repoScope={repoScope}>
        <ErrorState onRetry={forgetRepos}>{error}</ErrorState>
      </GitState>
    );
  if (!root)
    return (
      <GitState repoScope={repoScope}>
        <EmptyState icon={<FolderGit2 />} action={{ label: t('git.refresh'), onPress: forgetRepos, 'data-look-again': '' }}>
          {t('git.noRepo')}
          {shownDir && <div className="git-dir ellipsis">{shownDir}</div>}
        </EmptyState>
      </GitState>
    );
  // Its own state (the amend box, the history, the stashes) per repository.
  return (
    <RepoView
      key={repoKey(m, root)}
      m={m}
      root={root}
      st={st}
      allRoots={openable}
      worktrees={shownWorktrees}
      onOpenRepo={(r) => scope.pin({ m, repo: r })}
      repoScope={repoScope}
      cutShort={cutShort ? (cutShort.nested?.length ?? 0) : undefined}
    />
  );
}

/** The panel without a repository to show: why, under its header with the
 * scope row (where one can be pinned) and Refresh. */
function GitState({ repoScope, children }: { repoScope: ReactNode; children: ReactNode }) {
  usePanelHeader({
    scope: <div className="git-scope">{repoScope}</div>,
    menu: () => [{ label: t('git.refresh'), icon: <RefreshCw />, run: forgetRepos }],
  });
  return <div className="git-panel">{children}</div>;
}

const GROUP_TITLE: Record<Group, MessageKey> = {
  merge: 'git.group.merge',
  staged: 'git.group.staged',
  lastCommit: 'git.group.lastCommit',
  changes: 'git.group.changes',
  untracked: 'git.group.untracked',
};

/** What a group's Stage All and Unstage All send: the whole index or
 * working tree when the group is all of it (no paths to list, however
 * many; only tracked files while untracked ones are shown apart), else
 * the group's paths. */
export function groupAction(group: StatusGroup, files: GroupedFile[], whole: boolean, separate = false): Record<string, unknown> {
  if (group === 'staged') return { all: true };
  if (whole && group === 'changes') return separate ? { all: true, tracked: true } : { all: true };
  return { paths: files.map((g) => g.file.path) };
}

function RepoView({
  m,
  root,
  st,
  allRoots,
  worktrees,
  onOpenRepo,
  repoScope,
  cutShort,
}: {
  m: string;
  root: string;
  st?: RepoState;
  /** The repositories a row (a submodule's, a nested one's) opens. */
  allRoots?: readonly string[];
  worktrees?: Readonly<Record<string, WorktreeInfo>>;
  onOpenRepo?(repo: string): void;
  /** The repository's scope selector, first in the header's scope row. */
  repoScope: ReactNode;
  /** How many nested repositories were found when their search stopped
   * at its bounds. */
  cutShort?: number;
}) {
  const document = useWindow()?.document;

  const panelEl = useRef<HTMLDivElement>(null);
  // The repository the Git commands act on from the palette while this
  // panel is the one used last (shownRepo.ts).
  const shownRepo = useRef<ReturnType<typeof showRepo>>(undefined);
  useEffect(() => {
    const s = showRepo({ kind: 'repo', m, repo: root });
    shownRepo.current = s;
    return () => s.end();
  }, [m, root]);
  // The tab shown, the same for every repository, in this browser.
  const [tab, setTab] = usePersistentChoice(GIT_TAB_KEY, 'changes', TABS);
  const separate = useSettings((s) => s.values[UNTRACKED_CHANGES]?.value) === 'separate';
  const status = st?.status;
  const info = st?.info;
  const stashes = useStashes(m, root, st?.refs ?? 0);
  const groups = useMemo(() => groupFiles(status?.files ?? [], separate), [status, separate]);
  const changeCount = groups.merge.length + groups.staged.length + groups.changes.length + groups.untracked.length;
  // The status has the branch (none when detached/unborn); the info only
  // until the first status.
  const branch = status ? status.branch : info?.branch;
  const busy = st?.busy;

  const sync = async () => {
    if (!status?.upstream || !(await confirmSync('sync', status.upstream))) return;
    if (status.behind && !(await runGit(m, root, 'pull', {}))) return;
    if (status.ahead || status.behind) await runGit(m, root, 'push', {});
  };
  /** Pull from the upstream, else from a remote's branch chosen. */
  const pull = async (anchor: Element, rebase = false) => {
    if (!status?.upstream) return pullFrom(m, root, anchor, info, { branch, rebase });
    if (await confirmSync('pull', status.upstream)) await runGit(m, root, 'pull', rebase ? { rebase } : {});
  };
  /** Push to the upstream, else publish the branch (to a remote chosen
   * when there are several). */
  const push = async (anchor: Element, force = false) => {
    if (!status?.upstream) return branch ? pushTo(m, root, anchor, info, branch) : undefined;
    // A force push always asks, whatever git.confirmSync says.
    if (force ? await confirmForcePush(status.upstream) : await confirmSync('push', status.upstream))
      await runGit(m, root, 'push', force ? { forceWithLease: true } : {});
  };

  // Fetches every remote now and then while the panel shows the
  // repository and the page is visible (git.autoFetch, minutes); pauses
  // completely when hidden and resumes cleanly on visible.
  const autoFetch = Number(useSettings((s) => s.values[AUTO_FETCH]?.value) ?? 0);
  const hasRemotes = !!info?.remotes.length;
  useEffect(() => {
    if (!(autoFetch > 0) || !hasRemotes) return;
    const intervalMs = autoFetch * 60_000;
    return startVisiblePolling(
      intervalMs,
      () => {
        if (useGit.getState().repos[repoKey(m, root)]?.busy) return;
        return gitApi.run(m, root, 'fetch', { all: true, prune: true }).then(
          () => changed(m, root),
          () => undefined,
        );
      },
      { maxBackoffMs: intervalMs, immediate: false, runOnShow: false },
    );
  }, [m, root, autoFetch, hasRemotes]);

  const refreshRepo = () => (forgetRepos(), void changed(m, root, { all: true }));

  /** Where what a menu item asks (a remote, a name) opens: at what had the
   * keyboard when the menu closed (its button), else the panel. */
  const anchorNow = (): Element => {
    const at = document.activeElement;
    return isHtmlElement(at) && at !== document.body && at.isConnected ? at : (panelEl.current ?? document.body);
  };

  // ---- the panel's menu: its header's "⋯" and the empty space's ----

  // Pull and Push beside the branch: without an upstream they pull a
  // remote's branch or publish this one, which needs a branch.
  const syncReason: DisabledReason | undefined = busy
    ? 'running'
    : !status?.upstream && !branch
      ? { text: t('git.reason.noBranch') }
      : undefined;
  // The repository, as the Git commands take it (objects.ts).
  const repoRefs: ObjectRef[] = [{ kind: 'repo', m, repo: root }];
  const repoItem = (id: string, label: MessageKey) => commandItem(id, repoRefs, { label: t(label), anchor: anchorNow });
  const panelMenu = (): MenuEntry[] => {
    const remotes = info?.remotes ?? [];
    const noRemotes: DisabledReason | undefined = remotes.length ? undefined : { text: t('git.reason.noRemotes') };
    const noUpstream: DisabledReason | undefined = status?.upstream ? undefined : { text: t('git.reason.noUpstream') };
    const noBranch: DisabledReason | undefined = branch ? undefined : { text: t('git.reason.noBranch') };
    const item = (label: string, reason: DisabledReason | undefined, run: () => void, o: Partial<MenuItem> = {}): MenuItem => ({
      label,
      disabled: reason !== undefined,
      disabledReason: reason,
      run,
      ...o,
    });
    return [
      item(t('git.fetch'), noRemotes, () => void runGit(m, root, 'fetch', { all: true, prune: true })),
      item(t('git.fetchFrom'), noRemotes, () => void fetchFrom(m, root, anchorNow(), info)),
      'sep',
      item(t('git.pull'), noUpstream, () => void pull(anchorNow()), { icon: <ArrowDown /> }),
      item(t('git.pullRebase'), noUpstream, () => void pull(anchorNow(), true)),
      item(t('git.pullFrom'), noRemotes, () => void pullFrom(m, root, anchorNow(), info, { branch })),
      'sep',
      item(t('git.push'), noUpstream, () => void push(anchorNow()), { icon: <ArrowUp /> }),
      item(t('git.pushTo'), noRemotes ?? noBranch, () => void pushTo(m, root, anchorNow(), info, branch!, true)),
      item(t('git.forcePush'), noUpstream, () => void push(anchorNow(), true), { danger: true }),
      'sep',
      repoItem('git.branch.create', 'git.branch.create'),
      repoItem('git.branch.createNoCheckout', 'git.branch.createStay'),
      repoItem('git.branch.rename', 'git.branch.rename'),
      item(t('git.branch.deleteItem'), undefined, () => void pickBranchToDelete(m, root, anchorNow(), { current: branch, remotes }), {
        danger: true,
      }),
      repoItem('git.tag.create', 'git.tag.create'),
      repoItem('git.stash.push', 'git.stash.push'),
      repoItem('git.stash.pushTracked', 'git.stash.pushTracked'),
      'sep',
      { label: t('git.review.open'), icon: <ListChecks />, run: () => void openReviewQueue(m, root) },
      { label: t('git.openGraph'), icon: <GitGraph />, run: () => void openGraph(m, root) },
      { label: t('git.refresh'), icon: <RefreshCw />, run: refreshRepo },
    ];
  };

  // ---- the header: what the panel owns whichever view is the tab shown
  // (its actions folding into the "⋯", New, the scope row); each view says
  // its own (views below) ----
  const headerActions: ActionBarItem[] = [];
  if (busy)
    headerActions.push({
      id: 'git.busy',
      kind: 'custom',
      label: t('git.running', { action: busy }),
      priority: 50,
      render: () => <Spinner className="git-busy" label={t('git.running', { action: busy })} />,
    });
  headerActions.push(
    {
      id: 'git.reviewQueue',
      label: t('git.review.open'),
      icon: ListChecks,
      priority: 25,
      inMenu: true,
      onPress: () => void openReviewQueue(m, root),
    },
    { id: 'git.graph', label: t('git.openGraph'), icon: GitGraph, priority: 30, inMenu: true, onPress: () => void openGraph(m, root) },
    { id: 'git.refresh', label: t('git.refresh'), icon: RefreshCw, priority: 0, inMenu: true, onPress: refreshRepo },
  );
  const isLinkedWorktree =
    (!!info?.gitDir && !!info?.commonDir && info.gitDir !== info.commonDir) || (!!worktrees?.[root] && !worktrees[root].main);
  const mainWorktreePath = Object.values(worktrees ?? {}).find((w) => w.main)?.path;
  // New: a command on this repository (a branch, the panel's; a stash, the
  // Stashes view's).
  const newOf = (id: string, label: MessageKey): NewOne => ({
    onNew: () => runCommand(id, repoRefs, { anchor: anchorNow() }),
    newLabel: t(label),
    newCommand: id,
  });
  const scope = (
    <div className="git-scope">
      {/* The repository's folder: Open in Terminal or VS Code, Copy Path, Reveal… */}
      <span
        className="git-scope-repo"
        onContextMenu={(e) =>
          openMenu(e, fileEntries(m, { paths: [root], root: root.slice(0, root.lastIndexOf('/')) || '/', dirs: new Set([root]) }))
        }
      >
        {repoScope}
      </span>
      <div className="git-branch" data-repo={root}>
        {isLinkedWorktree && (
          <Badge
            title={mainWorktreePath ? t('git.worktree.badgeTitle', { main: baseName(mainWorktreePath) }) : t('git.worktree.badge')}
            data-worktree=""
          >
            <GitFork />
            {t('git.worktree.badge')}
          </Badge>
        )}
        <Tooltip content={t('git.pick.title', { branch: branch ?? short(status?.head ?? '') })}>
          <button
            type="button"
            className="git-branch-pick"

            onClick={(e) => void pickBranch(m, root, e.currentTarget, { current: branch, remotes: info?.remotes ?? [] })}
          >
            <GitBranch aria-hidden />
            <span className="ellipsis">
              {branch ?? (status?.head ? t('git.detached', { commit: short(status.head) }) : t('git.noCommits'))}
            </span>
          </button>
        </Tooltip>
        {status?.upstream ? (
          <Tooltip content={t('git.syncTitle', { upstream: status.upstream })} disabledReason={busy ? 'running' : undefined}>
            <button type="button" className="git-sync" {...disabledTriggerProps(busy ? 'running' : undefined)} onClick={() => void sync()}>
              <ArrowUpDown aria-hidden />
              <span>
                {status.behind}↓ {status.ahead}↑
              </span>
            </button>
          </Tooltip>
        ) : (
          branch &&
          !!info?.remotes.length && (
            <Tooltip content={t('git.publish')} disabledReason={busy ? 'running' : undefined}>
              <button
                type="button"
                className="git-sync"
                {...disabledTriggerProps(busy ? 'running' : undefined)}
                onClick={(e) => void pushTo(m, root, e.currentTarget, info, branch)}
              >
                <CloudUpload aria-hidden />
                <span>{t('git.publish')}</span>
              </button>
            </Tooltip>
          )
        )}
        {hasRemotes && (
          <>
            <IconButton icon={ArrowDown} label={t('git.pull')} disabledReason={syncReason} onPress={(e) => void pull(e.currentTarget)} />
            <IconButton icon={ArrowUp} label={t('git.push')} disabledReason={syncReason} onPress={(e) => void push(e.currentTarget)} />
          </>
        )}
      </div>
    </div>
  );

  // The panel's views (docs/features/31-git.md): each a tab, or a section
  // of its own stacked with the tabs (the kit's PanelViews).
  const views: PanelView<GitTab>[] = [
    {
      id: 'changes',
      label: t('git.tab.changes'),
      badge: changeCount || undefined,
      render: () => (
        <ChangesView
          m={m}
          root={root}
          st={st}
          groups={groups}
          separate={separate}
          allRoots={allRoots}
          onOpenRepo={onOpenRepo}
          panelMenu={panelMenu}
        />
      ),
    },
    {
      id: 'history',
      label: t('git.tab.history'),
      render: () => <HistoryView m={m} root={root} version={st?.refs ?? 0} branch={branch} head={status?.head} />,
    },
    {
      id: 'stashes',
      label: t('git.tab.stashes'),
      badge: stashes.length || undefined,
      render: () => <StashesView m={m} root={root} stashes={stashes} newStash={newOf('git.stash.push', 'git.stash.push')} />,
    },
    {
      id: 'remotes',
      label: t('git.tab.remotes'),
      badge: info?.remotes.length || undefined,
      render: () => (
        <div className="git-tab">
          <Remotes m={m} root={root} info={info} branch={branch} upstream={status?.upstream} />
        </div>
      ),
    },
  ];

  return (
    <div
      className="git-panel"
      ref={panelEl}
      onFocusCapture={() => shownRepo.current?.use()}
      onPointerDownCapture={() => shownRepo.current?.use()}
    >
      {cutShort !== undefined && (
        <div className="git-cut muted small">{cutShort ? t('git.reposTruncated', { n: cutShort }) : t('git.reposTruncatedNone')}</div>
      )}
      {status?.state && <StateBanner m={m} root={root} state={status.state} />}
      {st?.error && <ErrorState onRetry={() => void changed(m, root, { all: true })}>{st.error}</ErrorState>}
      <PanelViews
        id="git"
        idBase="git"
        label={t('git.tabs')}
        views={views}
        value={tab}
        onChange={setTab}
        header={{ ...newOf('git.branch.create', 'git.branch.create'), actions: headerActions, menu: panelMenu, scope }}
      />
    </div>
  );
}

type NewOne = Pick<PanelHeaderConfig, 'onNew' | 'newLabel' | 'newCommand' | 'newDisabledReason'>;

/** The History view: its selection mode is the header's Select. */
function HistoryView(p: { m: string; root: string; version: number; branch?: string; head?: string }) {
  const mode = useSelectionMode();
  usePanelHeader({ selection: mode });
  return (
    <div className="git-tab">
      <History {...p} mode={mode} />
    </div>
  );
}

/** The Stashes view: New stashes the changes. */
function StashesView({ m, root, stashes, newStash }: { m: string; root: string; stashes: readonly Stash[]; newStash: NewOne }) {
  usePanelHeader(newStash);
  return (
    <div className="git-tab">
      <Stashes m={m} root={root} stashes={stashes} />
    </div>
  );
}

/** The commit Amend rewrites: its files as rows, and whether it is a merge. */
interface LastCommit {
  hash: string;
  files: GroupedFile[];
  merge: boolean;
}

/** HEAD's files while Amend is checked (head is given only then). A commit
 * never changes: those read are kept for its hash (memory.ts). Not while a
 * commit is under way (pending): the HEAD it makes ends the Amend. */
function useLastCommit(m: string, root: string, head: string | undefined, pending: boolean): LastCommit | undefined {
  const [read, setRead] = useState(() => panelMemory(m, root).lastCommit);
  useEffect(() => {
    if (!head || pending) return;
    const kept = panelMemory(m, root).lastCommit;
    if (kept?.hash === head) return setRead(kept);
    const ac = new AbortController();
    gitApi.show(m, root, head, { signal: ac.signal }).then(
      ({ commit, files }) => {
        if (ac.signal.aborted) return;
        const done = { hash: head, files, merge: (commit?.parents.length ?? 0) > 1 };
        panelMemory(m, root).lastCommit = done;
        setRead(done);
      },
      // Without its files there is no group; the commit still amends.
      () => undefined,
    );
    return () => ac.abort();
  }, [m, root, head, pending]);
  return useMemo(
    () => (head && read?.hash === head ? { hash: head, files: commitFiles(read.files), merge: read.merge } : undefined),
    [head, read],
  );
}

/** The Changes view: the commit box, then the groups of changes as a list
 * or a tree; its header has Select (its selection mode), Collapse All and
 * the list or the tree, also in its menu. */
function ChangesView({
  m,
  root,
  st,
  groups,
  separate,
  allRoots,
  onOpenRepo,
  panelMenu,
}: {
  m: string;
  root: string;
  st?: RepoState;
  groups: Record<StatusGroup, GroupedFile[]>;
  separate: boolean;
  allRoots?: readonly string[];
  onOpenRepo?(repo: string): void;
  /** The panel's menu, after the view's in the empty space's. */
  panelMenu(): MenuEntry[];
}) {
  const document = useWindow()?.document;

  const rowH = useSize('row');
  // The list's selection mode (the header's Select).
  const mode = useSelectionMode();
  // The toolbar changes the setting. If writing it fails, keep the local choice.
  const viewSetting = useSettings((s) => s.values[CHANGES_VIEW]?.value);
  // What the view shows of the repository is kept while the panel is away
  // (memory.ts): collapsed folders, the selection, the commit box.
  const [viewHere, setViewHere] = useKept(m, root, 'view');
  const tree = (viewHere ?? viewSetting) === 'tree';
  const [collapsed, setCollapsed] = useKept(m, root, 'collapsed');
  const [sel, setSel] = useKept(m, root, 'selection');
  const box = useRef<HTMLTextAreaElement>(null);
  const [boxHeight] = useState(() => panelMemory(m, root).draftHeight);
  useLayoutEffect(() => {
    // The box's height as dragged, kept when the view goes.
    const el = box.current;
    return () => {
      if (el) panelMemory(m, root).draftHeight = el.style.height || undefined;
    };
  }, [m, root]);
  const status = st?.status;
  const info = st?.info;
  const stagedFingerprint = useMemo(
    () =>
      `${st?.version ?? 0}\n${groups.staged
        .map(({ file: f }) => `${f.x}:${f.orig ?? ''}:${f.path}:${f.mtime ?? ''}:${f.size ?? ''}`)
        .join('\n')}`,
    [st?.version, groups.staged],
  );
  const CommitAiAction = useGitAiHooks((s) => s.commitAction);
  const BatchReviewAction = useGitAiHooks((s) => s.batchReviewAction);
  const branch = status ? status.branch : info?.branch;
  const head = status ? status.head : info?.head;
  const { message, amend, edit, toggle, pending, submit } = useCommitDraft(m, root, head);
  const last = useLastCommit(m, root, amend ? head : undefined, pending);
  const lists = useMemo<Record<Group, GroupedFile[]>>(() => ({ ...groups, lastCommit: last?.files ?? [] }), [groups, last]);
  const busy = st?.busy || pending;
  const setDraft = (value: string) => {
    if (box.current) edit(value);
  };
  const view = useScrollView(0, rowH);
  const [anchoredTop, setAnchoredTop] = useState<number>();
  const scrollView = useMemo(
    () => (anchoredTop !== undefined ? { top: anchoredTop, height: view.height } : view),
    [anchoredTop, view.top, view.height],
  );
  const list = useRef<HTMLDivElement | null>(null);
  // The list's scroll position, kept (memory.ts) and given back once per
  // time the list is shown.
  const scrolled = useRef(false);
  const setList = useCallback(
    (el: HTMLDivElement | null) => {
      list.current = el;
      if (el && !scrolled.current) {
        scrolled.current = true;
        el.scrollTop = panelMemory(m, root).scroll;
      }
      if (!el) scrolled.current = false;
      view.ref(el);
    },
    [m, root, view.ref],
  );
  // The groups shown and whether each is open (only open groups' rows
  // take the keyboard).
  const open: Record<Group, boolean> = {
    merge: useSectionOpen('git.merge')[0],
    staged: useSectionOpen('git.staged')[0],
    lastCommit: useSectionOpen('git.lastCommit')[0],
    changes: useSectionOpen('git.changes')[0],
    untracked: useSectionOpen('git.untracked')[0],
  };

  // Scroll anchoring & focus preservation across status updates (staging,
  // unstaging, discarding, background polls): when a section above changes
  // height while scrolled down, adjust scrollTop by the anchor section's shift
  // before paint so the rows under the user's cursor stay put.
  const anchorGroupRef = useRef<Group | undefined>(undefined);
  const restoreFocusRef = useRef(false);
  const prevStatusRef = useRef(status);
  const prevLayoutRef = useRef<Partial<Record<Group, { top: number; height: number }>>>({});
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const cur: Partial<Record<Group, { top: number; height: number }>> = {};
    for (const g of GROUPS) {
      const sec = el.querySelector<HTMLElement>(`.git-section-${g}`);
      if (sec) cur[g] = { top: sec.offsetTop, height: sec.offsetHeight };
    }
    if (prevStatusRef.current !== status) {
      prevStatusRef.current = status;
      const prev = prevLayoutRef.current;
      const stTop = el.scrollTop;
      const acted = anchorGroupRef.current;
      anchorGroupRef.current = undefined;
      if (stTop > 0) {
        let anchor: Group | undefined = acted && prev[acted] && cur[acted] ? acted : undefined;
        if (!anchor) {
          for (const g of GROUPS) {
            const p = prev[g];
            if (p && cur[g] && p.top + p.height > stTop) {
              anchor = g;
              break;
            }
          }
        }
        if (anchor) {
          const delta = cur[anchor]!.top - prev[anchor]!.top;
          if (delta !== 0) {
            el.scrollTop = Math.max(0, stTop + delta);
            const actual = el.scrollTop;
            panelMemory(m, root).scroll = actual;
            setAnchoredTop(actual);
          }
        }
      }
      if (restoreFocusRef.current) {
        restoreFocusRef.current = false;
        if (!document.activeElement || document.activeElement === document.body) {
          el.focus({ preventScroll: true });
        }
      }
    }
    prevLayoutRef.current = cur;
  }, [
    m,
    root,
    status,
    tree,
    separate,
    collapsed,
    open.merge,
    open.staged,
    open.lastCommit,
    open.changes,
    open.untracked,
    rowH,
    view.top,
    view.height,
  ]);

  // `@` in the message names a file of the repository, a machine or a
  // terminal, as plain text (mentions/insert.ts): a commit is read long
  // after the terminal is gone.
  const mention = useMentionField({
    text: message,
    setText: setDraft,
    inputRef: box,
    ctx: { m, dir: root },
    files: (q, signal) => findFiles(m, root, q, signal),
    style: 'plain',
    placement: 'bottom start',
    onError: (msg) => useStore.getState().toast(msg, undefined, undefined, 'error'),
  });
  const typeahead = useMemo(() => new TypeAhead(), []);

  const shown = (g: Group) => g === 'changes' || (g === 'untracked' ? separate && lists.untracked.length > 0 : lists[g].length > 0);
  const rows = useMemo(() => {
    const out = {} as Record<Group, ChangeRow[]>;
    for (const g of GROUPS) out[g] = groupRows(g, lists[g], tree, collapsed);
    return out;
  }, [lists, tree, collapsed]);
  const navigable = GROUPS.filter((g) => shown(g) && open[g]).flatMap((g) => rows[g]);
  const byId = new Map(navigable.map((r) => [r.id, r]));
  const selected = new Set(sel.selection);

  // Leaving the changes' selection mode leaves nothing checked.
  const wasMode = useRef(mode.on);
  useEffect(() => {
    if (wasMode.current && !mode.on) setSel((s) => clearKeepCursor(s));
    wasMode.current = mode.on;
  }, [mode.on, setSel]);

  const commit = () => {
    if (busy) return;
    if (!message.trim() && !amend) {
      useStore.getState().toast(t('git.commit.noMessage'));
      return;
    }
    const target = box.current;
    const permitted = captureWrite(m);
    if (!target || !permitted()) return;
    return submit(async (ownsDraft) => {
      const current = () => target === box.current && permitted() && ownsDraft();
      const dirtyStaged = dirtyGitIndexCopies(m, root);
      let savedDirtyStaged = false;
      if (dirtyStaged.length > 0) {
        const guard = (copy: WorkingCopy) => ({
          name: copy.name,
          resource: copy.uri,
          revision: () => copy.revision,
          save: async () => {
            if (!current() || !(await copy.save(false)) || copy.dirty) return false;
            savedDirtyStaged = true;
            return true;
          },
        });
        // Keep the same guards for the prompt and each subsequent read.
        const guards = new Map(dirtyStaged.map((copy) => [copy, guard(copy)]));
        const read = () => dirtyGitIndexCopies(m, root).map((copy) => guards.get(copy) ?? guard(copy));
        if (!(await askUnsaved([...guards.values()], read)) || !current()) return;
      }
      if (!groups.staged.length && !savedDirtyStaged && !amend) {
        if (!groups.changes.length && !groups.untracked.length) {
          useStore.getState().toast(t('git.commit.nothing'));
          return;
        }
        // Asked unless the setting no longer asks (stage all can be undone).
        const ok =
          settingValue(CONFIRM_COMMIT_ALL) === false ||
          (await confirmOrStopAsking({
            setting: CONFIRM_COMMIT_ALL,
            page: 'git',
            title: t('git.commit.stageAllTitle'),
            message: t('git.commit.stageAll'),
            confirm: t('git.commit.stageAllConfirm'),
          }));
        if (!ok || !current() || dirtyGitIndexCopies(m, root).length || !(await runGit(m, root, 'stage', { all: true }))) return;
        if (dirtyGitIndexCopies(m, root).length) return;
      }
      if (!current()) return;
      return runGit(m, root, 'commit', { message, amend });
    });
  };

  const toggleChangesView = () => {
    const next = tree ? 'list' : 'tree';

    setViewHere(undefined);
    void setSetting(CHANGES_VIEW, next).then((err) => err && setViewHere(next));
  };

  const viewItem = (): MenuItem => ({
    label: t(tree ? 'git.viewList' : 'git.viewTree'),
    icon: tree ? <List /> : <ListTree />,
    run: toggleChangesView,
  });
  // ---- the view's header: Select, Collapse All, the list or the tree ----
  const viewActions: ActionBarItem[] = [];
  if (tree)
    viewActions.push({
      id: 'git.collapseAll',
      label: t('git.collapseAll'),
      icon: ChevronsDownUp,
      priority: 10,
      onPress: () => collapseAll(),
    });
  viewActions.push({
    id: 'git.view',
    label: t(tree ? 'git.viewList' : 'git.viewTree'),
    icon: tree ? List : ListTree,
    priority: 20,
    inMenu: true,
    onPress: toggleChangesView,
  });
  usePanelHeader({ selection: mode, actions: viewActions, menu: () => [viewItem()] });
  // ---- the changes' rows: selection, keys, actions ----

  /** The rows an action on row acts on: the selected rows of its group
   * when it is one of them, else row alone. */
  const targetsOf = (row: ChangeRow): ChangeRow[] =>
    selected.has(row.id) ? [row, ...navigable.filter((r) => r.id !== row.id && r.group === row.group && selected.has(r.id))] : [row];

  const prepareListAction = (group: Group, keepFocus: boolean) => {
    anchorGroupRef.current = group;
    if (keepFocus && list.current && isDomNode(document.activeElement) && list.current.contains(document.activeElement)) {
      restoreFocusRef.current = true;
    }
  };
  useEffect(
    () =>
      onChangeAction((cm, crepo, staged) => {
        if (cm === m && crepo === root) prepareListAction(staged ? 'staged' : 'changes', true);
      }),
    [m, root],
  );
  const stage = (files: GroupedFile[], group: StatusGroup) => {
    prepareListAction(group, true);
    runCommand(
      'git.stage',
      files.map((g) => changeRef(g, group)),
    );
  };
  const unstage = (files: GroupedFile[], group: StatusGroup) => {
    prepareListAction(group, true);
    runCommand(
      'git.unstage',
      files.map((g) => changeRef(g, group)),
    );
  };
  const discardFiles = (files: GroupedFile[], group: Group) => {
    void discard(
      m,
      root,
      files.map((g) => g.file),
      { onConfirmed: () => prepareListAction(group, true) },
    );
  };
  /** Opens a file's diff: of the index, the working tree or the last
   * commit (a merge's against its first parent, as amending keeps them). */
  const openDiffOf = (g: GroupedFile, group: Group, own: boolean) => {
    if (group !== 'lastCommit' || !last) return openStatusDiff(m, root, g.file, group === 'staged', { own });
    const { path, orig } = g.file;
    return openDiff(m, { repo: root, path, orig, mode: 'commit', rev: last.hash, parent: last.merge ? 1 : undefined }, undefined, { own });
  };
  /** Opens the diffs of files: one reuses Source Control's diff pane,
   * several open each in its own. back: the keyboard stays in the list. */
  const openDiffs = async (files: GroupedFile[], group: Group, back = false) => {
    const own = files.length > 1;
    for (const g of files) await openDiffOf(g, group, own);
    if (back) list.current?.focus();
  };
  /** Opens files in the explorer's editors (deleted ones have none). */
  const openFiles = (files: GroupedFile[]) => {
    const paths = files.filter((g) => g.letter !== 'D').map((g) => join(root, g.file.path));
    const opener = serviceRegistry.peek(FileOpenerService);
    if (opener) {
      void opener.openFiles(m, paths);
      return;
    }
    void paths.reduce((p, path) => p.then(() => actions.openPreview(m, path)), Promise.resolve<unknown>(undefined));
  };

  const toggleDir = (id: string, expand?: boolean) =>
    setCollapsed((c) => {
      const next = new Set(c);
      if (expand ?? next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  function collapseAll() {
    const all = new Set<string>();
    for (const g of GROUPS) for (const r of groupRows(g, lists[g], true)) if (r.kind === 'dir') all.add(r.id);
    setCollapsed(all);
  }

  const onRowClick = (ev: React.MouseEvent, row: ChangeRow) => {
    list.current?.focus();
    const how = clickSelection(ev);
    // In the selection mode a click checks the row, and opens nothing.
    if (how === 'toggle' || (mode.on && how === 'only')) return setSel((s) => selectToggle(s, row.id));
    if (how === 'range') {
      const ids = navigable.map((r) => r.id);
      // With ⌘/Ctrl too, the range is added to what is selected.
      const add = clickAdds(ev);
      return setSel((s) => (add ? selectAddRange(s, ids, row.id) : selectRange(s, ids, row.id)));
    }
    setSel(selectOnly(row.id));
    if (row.kind === 'dir') toggleDir(row.id);
    // The diff, as VS Code's preview: the keyboard stays here (submodules
    // and untracked nested repos are directories, not diffable text files).
    else if (!row.g.file.submodule && !row.g.file.path.endsWith('/')) void openDiffs([row.g], row.group, true);
  };

  const onKey = (ev: React.KeyboardEvent) => {
    if (ev.target !== ev.currentTarget) return;
    const handled = () => {
      ev.preventDefault();
      ev.stopPropagation();
    };
    const page = view.height ? Math.max(1, Math.floor(view.height / rowH) - 1) : undefined;
    const nav = navigationKey(ev, navRows(navigable), sel.cursor, { page, multi: true, typeahead });
    if (nav) {
      handled();
      if (nav.kind === 'move') {
        setSel((s) =>
          nav.extend
            ? selectRange(
                s,
                navigable.map((r) => r.id),
                nav.to,
              )
            : // In the selection mode the keyboard moves without changing what is checked.
              mode.on
              ? { ...s, cursor: nav.to, anchor: nav.to }
              : selectOnly(nav.to),
        );
        reveal(nav.to);
      } else if (nav.kind === 'expand' || nav.kind === 'collapse') toggleDir(nav.id, nav.kind === 'expand');
      else if (nav.kind === 'selectAll')
        setSel((s) =>
          selectAll(
            s,
            navigable.map((r) => r.id),
          ),
        );
      return;
    }
    // Escape ends the selection mode, else selects nothing, as in every
    // list; the keyboard's row stays.
    if (ev.key === 'Escape' && mode.on) {
      handled();
      mode.set(false);
      return;
    }
    if (ev.key === 'Escape' && sel.selection.length) {
      handled();
      setSel((s) => clearKeepCursor(s));
      return;
    }
    const row = sel.cursor ? byId.get(sel.cursor) : undefined;
    if (!row) return;
    if (ev.key === ' ' && mode.on) {
      handled();
      setSel((s) => selectToggle(s, row.id));
    } else if (ev.key === 'Enter') {
      handled();
      // Folders open and close; a single submodule/nested repo opens that
      // repository; otherwise regular files selected open their diffs.
      const targets = targetsOf(row);
      if (targets.length === 1 && row.kind === 'file' && isDirFile(row.g.file)) {
        const subRoot = entryPathOf(row.g.file.path);
        if (onOpenRepo && allRoots?.includes(subRoot)) onOpenRepo(subRoot);
        return;
      }
      const files = targets.filter((r) => r.kind === 'file' && !isDirFile(r.g.file));
      if (!files.length) return row.kind === 'dir' ? toggleDir(row.id) : undefined;
      void openDiffs(rowFiles(files), row.group);
    } else if (ev.key === ' ' && row.kind === 'file' && !isDirFile(row.g.file)) {
      handled();
      void openDiffs([row.g], row.group, true);
    } else if (isDeleteKey(ev)) {
      const targets = targetsOf(row);
      if (targets.length && targets.every((r) => r.group === 'changes' || r.group === 'untracked')) {
        const files = rowFiles(targets);
        if (files.length) {
          handled();
          discardFiles(files, row.group);
        }
      }
    }
  };

  /** Where group g's rows start in the list's content, while it shows
   * them (the list is positioned, ui-marquee-host). */
  const rowsTop = (g: Group) => list.current?.querySelector<HTMLElement>(`.git-section-${g} .git-rows`)?.offsetTop;

  /** Scrolls the list so that a row shows, from the rows' heights: a row
   * out of view has no element (Home, End, a page away). */
  const reveal = (id: string) => {
    const el = list.current;
    const row = byId.get(id);
    const at = row && rowsTop(row.group);
    if (!el || !row || at === undefined) return;
    const top = at + rows[row.group].indexOf(row) * rowH;
    el.scrollTop = revealTop(el.scrollTop, el.clientHeight, top, top + rowH);
  };

  // A band dragged over the open groups' rows selects them; rows are not
  // dragged, so a press on one sweeps too. Rows out of view have no
  // elements: the band is measured against each group's rows' heights.
  const bandBase = useRef<Selection>({ selection: [] });
  const marquee = useMarquee({
    scroller: list,
    sweep: true,
    rowSelector: '.git-row',
    rowsIn: (top, bottom) =>
      GROUPS.filter((g) => shown(g) && open[g]).flatMap((g) => {
        const at = rowsTop(g);
        if (at === undefined) return [];
        const first = Math.max(0, Math.floor((top - at) / rowH));
        return rows[g].slice(first, Math.max(first, Math.ceil((bottom - at) / rowH))).map((r) => r.id);
      }),
    onStart: () => {
      bandBase.current = sel;
      list.current?.focus({ preventScroll: true });
    },
    onBand: (ids, additive) => setSel(selectBand(bandBase.current, ids, additive)),
    onCancel: () => setSel(bandBase.current),
  });

  const isDirFile = (f: StatusFile) => !!(f.submodule || f.path.endsWith('/'));
  const entryPathOf = (p: string) => join(root, p.replace(/\/+$/, ''));
  /** A change's reference (objects.ts), for commands and plugins' items. */
  const changeRef = (g: GroupedFile, group: StatusGroup): ObjectRef => ({
    kind: 'gitChange',
    m,
    repo: root,
    path: g.file.path,
    staged: group === 'staged',
  });

  const rowMenu = (ev: React.MouseEvent, row: ChangeRow) => {
    if (!selected.has(row.id)) setSel(selectOnly(row.id));
    const targets = targetsOf(row);
    const files = rowFiles(targets);
    const group = row.group;
    // Open Changes: the files selected (a folder or submodule opens or closes).
    const own = rowFiles(targets.filter((r) => r.kind === 'file' && !isDirFile(r.g.file)));
    const git: MenuEntry[] = [];
    if (targets.length === 1 && row.kind === 'file' && isDirFile(row.g.file) && onOpenRepo) {
      const subRoot = entryPathOf(row.g.file.path);
      if (allRoots?.includes(subRoot)) git.push({ label: t('git.openRepo'), run: () => onOpenRepo(subRoot) });
    }
    // Commands and plugins' items for the changes (objects.ts gitChange).
    // The last commit's files are no changes to stage: they open their diffs.
    const refs = group === 'lastCommit' ? [] : files.map((g) => changeRef(g, group));
    if (own.length) git.push({ label: t('git.openDiff'), hint: '↵', run: () => void openDiffs(own, group) });
    if (group === 'staged') git.push(commandItem('git.unstage', refs, { label: t('git.unstage') }));
    else if (group !== 'lastCommit') git.push(commandItem('git.stage', refs, { label: t('git.stage') }));
    if (group === 'changes' || group === 'untracked')
      git.push({ label: t('git.discard'), danger: true, run: () => discardFiles(files, group) });
    // Named as the changes', apart from the same commands on the files
    // below (the explorer's entries): Hand Change to Agent gives the diff.
    const changeLabel = (id: string): string | undefined => {
      const keys = CHANGE_LABELS[id];
      return keys && (refs.length > 1 ? t(keys[1], { n: refs.length }) : t(keys[0]));
    };
    const cmds = refs.length
      ? commandsFor(refs)
          .filter((id) => !CHANGE_HERE.has(id))
          .map((id) => {
            const label = changeLabel(id);
            return commandItem(id, refs, label ? { label } : {});
          })
      : [];
    const plugin = refs.length === 1 ? pluginMenuEntries(refs[0]) : [];
    if (cmds.length || plugin.length) git.push('sep', ...cmds, ...plugin);
    // The explorer's file entries for the rows: files, submodules, and the tree's folders.
    const paths = targets.map((r) => entryPathOf(r.kind === 'dir' ? r.path : r.g.file.path));
    const dirs = new Set(
      targets.flatMap((r) => (r.kind === 'dir' || isDirFile(r.g.file) ? [entryPathOf(r.kind === 'dir' ? r.path : r.g.file.path)] : [])),
    );
    const gone = new Set(targets.flatMap((r) => (r.kind === 'file' && r.g.letter === 'D' ? [entryPathOf(r.g.file.path)] : [])));
    openMenu(ev, [...git, 'sep', ...fileEntries(m, { paths, root, dirs, gone, el: list.current })]);
  };

  const drawRow = (row: ChangeRow, top: number): ReactNode => {
    const style = { top, height: rowH };
    const path = row.kind === 'dir' ? row.path : row.g.file.path;
    const common = {
      style,
      depth: row.depth,
      selected: selected.has(row.id),
      cursor: sel.cursor === row.id,
      checked: mode.on ? selected.has(row.id) : undefined,
      'data-id': row.id,
      'data-path': path,
      onClick: (ev: React.MouseEvent) => onRowClick(ev, row),
      onContextMenu: (ev: React.MouseEvent) => rowMenu(ev, row),
    };
    const group = row.group;
    const act = (files: () => GroupedFile[]) =>
      group === 'lastCommit' ? null : (
        <>
          {(group === 'changes' || group === 'untracked') && (
            <IconButton icon={Undo2} label={t('git.discard')} danger onPress={() => discardFiles(files(), group)} />
          )}
          {group === 'staged' ? (
            <IconButton icon={Minus} label={t('git.unstage')} onPress={() => unstage(files(), group)} />
          ) : (
            <IconButton icon={Plus} label={t('git.stage')} onPress={() => stage(files(), group)} />
          )}
        </>
      );
    if (row.kind === 'dir') {
      return (
        <TreeRow
          key={row.id}
          fullPath={row.path}
          {...common}
          className="git-row git-dir-row"
          expanded={row.expanded}
          onToggle={() => toggleDir(row.id)}
          icon={<FileIcon name={leafName(row.label)} kind="dir" open={row.expanded} />}
          label={row.label}
          actions={act(() => rowFiles(targetsOf(row)))}
        />
      );
    }
    const f = row.g.file;
    const deleted = row.g.letter === 'D';
    const isDirEntry = isDirFile(f);
    const subRoot = isDirEntry ? entryPathOf(f.path) : '';
    const canOpenRepo = isDirEntry && !!onOpenRepo && !!allRoots?.includes(subRoot);
    const mark = letterMark(row.g.letter);
    const folder = folderOf(f.path);
    return (
      <TreeRow
        key={row.id}
        fullPath={f.path}
        detail={f.orig ? `${f.orig} → ${f.path}` : undefined}
        {...common}
        className={`git-row${deleted ? ' deleted' : ''}`}
        icon={<FileIcon name={leafName(f.path)} kind={isDirEntry ? 'dir' : 'file'} />}
        label={leafName(f.path)}
        description={!tree && folder ? folder : undefined}
        decoration={{ badge: row.g.letter, color: letterColor(row.g.letter), tooltip: t(`git.mark.${mark}` as MessageKey) }}
        onDoubleClick={() => {
          if (mode.on) return;
          if (canOpenRepo) onOpenRepo(subRoot);
          else if (!isDirEntry) void openDiffs([row.g], group);
        }}
        actions={
          <>
            {!deleted && canOpenRepo && <IconButton icon={FolderGit2} label={t('git.openRepo')} onPress={() => onOpenRepo(subRoot)} />}
            {!deleted && !isDirEntry && (
              <IconButton icon={FileText} label={t('git.openFile')} onPress={() => openFiles(rowFiles(targetsOf(row)))} />
            )}
            {act(() => rowFiles(targetsOf(row)))}
          </>
        }
      />
    );
  };

  const groupActions = (group: Group): ReactNode => {
    if (group === 'lastCommit') return undefined;
    const files = groups[group];
    if (!files.length) return undefined;
    const reviewableFiles =
      group === 'staged' || group === 'changes'
        ? files
            .filter(({ file: f }) => !f.submodule && !f.path.endsWith('/'))
            .map(({ file: f }) => ({ path: f.path, orig: f.orig, untracked: f.kind === 'untracked' }))
        : [];
    const reviewBtn =
      BatchReviewAction && reviewableFiles.length > 0 ? (
        <BatchReviewAction machine={m} repo={root} mode={group === 'staged' ? 'staged' : 'worktree'} files={reviewableFiles} />
      ) : null;

    const whole = group === 'changes' && !groups.merge.length;
    return (
      <>
        {reviewBtn}
        {(group === 'changes' || group === 'untracked') && (
          <IconButton icon={Undo2} label={t('git.discardAll')} danger onPress={() => discardFiles(files, group)} />
        )}
        {group === 'staged' ? (
          <IconButton
            icon={Minus}
            label={t('git.unstageAll')}
            onPress={() => {
              prepareListAction(group, true);
              void runGit(m, root, 'unstage', groupAction(group, files, true));
            }}
          />
        ) : (
          <IconButton
            icon={Plus}
            label={t('git.stageAll')}
            onPress={() => {
              prepareListAction(group, true);
              void runGit(m, root, 'stage', groupAction(group, files, whole, separate));
            }}
          />
        )}
      </>
    );
  };

  // ---- the selection mode's bar: what the rows checked take, each
  // counting the rows it applies to (docs/features/52, Selection) ----
  const checked = navigable.filter((r) => selected.has(r.id));
  const byGroup = (gs: readonly Group[]) => rowFiles(checked.filter((r) => gs.includes(r.group)));
  const toStage = byGroup(['merge', 'changes', 'untracked']);
  const toUnstage = byGroup(['staged']);
  const toDiscard = byGroup(['changes', 'untracked']);
  // Each file its own group's diff (one checked in two groups opens both).
  const toOpen = checked.filter((r): r is Extract<ChangeRow, { kind: 'file' }> => r.kind === 'file' && !isDirFile(r.g.file));
  const none: DisabledReason = { text: t('git.reason.none') };
  const batch: ActionBarItem[] = [
    {
      id: 'git.batch.open',
      label: t('git.batch.open', { n: toOpen.length }),
      icon: FileDiff,
      priority: 10,
      disabledReason: toOpen.length ? undefined : none,
      onPress: () =>
        void toOpen.reduce((p, r) => p.then(() => openDiffOf(r.g, r.group, toOpen.length > 1)), Promise.resolve<unknown>(undefined)),
    },
    {
      id: 'git.batch.stage',
      label: t('git.batch.stage', { n: toStage.length }),
      icon: Plus,
      priority: 30,
      disabledReason: toStage.length ? undefined : none,
      onPress: () => stage(toStage, 'changes'),
    },
    {
      id: 'git.batch.unstage',
      label: t('git.batch.unstage', { n: toUnstage.length }),
      icon: Minus,
      priority: 20,
      disabledReason: toUnstage.length ? undefined : none,
      onPress: () => unstage(toUnstage, 'staged'),
    },
    {
      id: 'git.batch.discard',
      label: t('git.batch.discard', { n: toDiscard.length }),
      icon: Undo2,
      priority: 0,
      danger: true,
      disabledReason: toDiscard.length ? undefined : none,
      onPress: () => discardFiles(toDiscard, 'changes'),
    },
  ];

  const commitKey = isMac ? '⌘↵' : 'Ctrl+Enter';
  // One line that never wraps, the amend box giving way first: what an AI
  // action adds goes below it (its notes), never into it.
  const commitRow = (aiButton?: ReactNode) => (
    <div className="git-commit-row">
      <label className="git-amend small">
        <input type="checkbox" checked={amend} onChange={(e) => toggle(e.target.checked)} />
        <span className="ellipsis">{t('git.commit.amend')}</span>
      </label>
      <span className="spacer" />
      {aiButton}
      <Tooltip content={t('git.commit.button')} shortcut={commitKey} disabledReason={busy ? 'running' : undefined}>
        <button type="button" className="primary" {...disabledTriggerProps(busy ? 'running' : undefined)} onClick={() => void commit()}>
          <Check aria-hidden /> {t(amend ? 'git.commit.amendButton' : 'git.commit.button')}
        </button>
      </Tooltip>
    </div>
  );

  return (
    <div className="git-tab">
      {mode.on && (
        <SelectionBar
          count={checked.length}
          total={navigable.length}
          onSelectAll={(all) =>
            setSel((s) =>
              all
                ? selectAll(
                    s,
                    navigable.map((r) => r.id),
                  )
                : clearKeepCursor(s),
            )
          }
          onDone={() => mode.set(false)}
          actions={batch}
        />
      )}
      <div className="git-commit">
        <textarea
          ref={box}
          className="git-message"
          style={boxHeight ? { height: boxHeight } : undefined}
          rows={Math.min(8, Math.max(2, message.split('\n').length))}
          spellCheck={false}
          value={message}
          placeholder={t('git.commit.placeholder', { branch: branch ?? 'HEAD', key: commitKey })}
          {...mention.fieldProps}
          onChange={(e) => {
            setDraft(e.target.value);
            mention.onCaret(e.target.selectionStart);
          }}
          onSelect={(e) => mention.onCaret(e.currentTarget.selectionStart)}
          onKeyDown={(e) => {
            if (mention.onKeyDown(e)) return;
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              e.stopPropagation();
              void commit();
            }
          }}
        />
        {mention.popup}
        {CommitAiAction ? (
          <CommitAiAction
            machine={m}
            repo={root}
            stagedCount={groups.staged.length}
            stagedFingerprint={stagedFingerprint}
            draft={message}
            amend={amend}
            busy={!!busy}
            onApplyDraft={setDraft}
            layout={(button, notes) => (
              <>
                {commitRow(button)}
                {notes}
              </>
            )}
          />
        ) : (
          commitRow()
        )}
      </div>
      <div
        ref={setList}
        className="git-groups tree ui-marquee-host"
        role="tree"
        tabIndex={0}
        aria-label={t('git.changes')}
        aria-multiselectable
        data-selecting={mode.on ? '' : undefined}
        onKeyDown={onKey}
        onPointerDown={marquee.onPointerDown}
        onScroll={(e) => {
          setAnchoredTop(undefined);
          panelMemory(m, root).scroll = e.currentTarget.scrollTop;
          view.onScroll(e);
        }}
        // The empty space's menu: the view's, then the panel's.
        onContextMenu={(e) => {
          if (!e.defaultPrevented && !(e.target as Element).closest('.tree-row')) openMenu(e, [viewItem(), 'sep', ...panelMenu()]);
        }}
      >
        <TreeRowHints container={list} />
        {status?.truncated && <div className="git-cut muted small">{t('git.truncated')}</div>}
        {!status && !st?.error ? (
          <PlaceholderRows rowHeight={rowH} />
        ) : (
          GROUPS.filter(shown).map((g) => (
            <ChangeSection
              key={g}
              group={g}
              count={lists[g].length}
              rows={rows[g]}
              actions={groupActions(g)}
              view={scrollView}
              rowH={rowH}
              drawRow={drawRow}
            />
          ))
        )}
        <Marquee rect={marquee.rect} />
      </div>
    </div>
  );
}

/** The keyboard's view of the rows. */
function navRows(rows: readonly ChangeRow[]): NavRow[] {
  return rows.map((r) => ({
    id: r.id,
    parent: r.parent,
    expanded: r.kind === 'dir' ? r.expanded : undefined,
    label: r.kind === 'dir' ? r.label : leafName(r.g.file.path),
  }));
}

/** A group of changes: a collapsible section whose rows are drawn only
 * while in view of the list (view: its scroll position and height). */
function ChangeSection(p: {
  group: Group;
  count: number;
  rows: ChangeRow[];
  actions?: ReactNode;
  view: { top: number; height: number };
  rowH: number;
  drawRow(row: ChangeRow, top: number): ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  // Where the rows start in the list, measured once drawn (sections above
  // open and close).
  const [offset, setOffset] = useState(0);
  useLayoutEffect(() => {
    const o = body.current?.offsetTop ?? 0;
    if (o !== offset) setOffset(o);
  });
  const n = p.rows.length;
  const [first, end] = visibleRange(n, p.rowH, p.view.top - offset, p.view.height || n * p.rowH);
  const last = Math.max(first, end);
  return (
    <Section id={`git.${p.group}`} className={`git-section-${p.group}`} title={t(GROUP_TITLE[p.group])} count={p.count} actions={p.actions}>
      <div ref={body} className="git-rows" style={{ height: n * p.rowH }}>
        {p.rows.slice(first, last).map((r, i) => p.drawRow(r, (first + i) * p.rowH))}
      </div>
    </Section>
  );
}

/** Abort of a merge, rebase, cherry-pick or revert under way, after asking:
 * the conflicts resolved so far and what it applied are given up. */
async function abortOp(m: string, root: string, state: string) {
  const ok = await confirmDialog({
    title: t('git.abort.title'),
    message: t(`git.abort.${state}` as 'git.abort.merge'),
    confirm: t('git.abort'),
    danger: true,
  });
  if (ok) await runGit(m, root, 'abort', { op: state });
}

function StateBanner({ m, root, state }: { m: string; root: string; state: string }) {
  return (
    <NoticeBar
      data-git-state={state}
      tone="warning"
      text={t(`git.state.${state}` as 'git.state.merge')}
      actions={[
        { label: t('git.abort'), onPress: () => void abortOp(m, root, state) },
        { label: t('git.continue'), primary: true, onPress: () => void runGit(m, root, 'continue', { op: state }) },
      ]}
    />
  );
}
