import { changeFiles } from '@host/documents';
import { getUnsaved } from '@host/panes';
// What the Git panel and graph do: open the diff and graph panes, and the
// changes that ask first (discards, deletions, a hard reset) or ask for
// names, each in a quick input (a line with its check, under what asked
// for it, else at the top of the window): a dialog is for confirmations and
// forms of many fields (docs/features/31-git.md).

import { actions } from '@host/workspace';
import { captureView, guardClose } from '@host/actionContext';
import { captureMachine } from '@host/writeContext';
import { confirmDialog } from '@workspace/ui/dialogState';
import { terms } from '@host/terminals';
import * as L from '@host/layout';
import { confirmUnsaved, hasUnsaved } from '@host/unsaved';
import { t, type MessageKey } from '@host/i18n';
import { FileOpenerService, serviceRegistry } from '@host/services';
import type { Stash, StatusFile } from './api';
import { badRefName } from './prompt';
import { runGit } from './state';
import { requestJump } from './graphJump';
import { copyWithFeedback, quickInput, type PickAnchor } from '@workspace/ui';

import { baseName, diffOf, join, short, type DiffMode, type DiffView } from './manifest';
export { baseName, diffOf, join, short, type DiffMode, type DiffView };

export const diffIdentity = (d: DiffView) =>
  JSON.stringify([d.repo, d.path, d.mode, d.rev, d.rev2, d.parent, d.orig, d.revOrig, d.untracked]);

/** Opens a file's diff in a tab of the workspace, as editors open,
 * reusing the pane that shows the same one; a change of the working tree
 * or the index (Source Control's rows) takes over a preview without
 * unsaved edits, as VS Code's preview editor does, so going through the
 * changes opens one pane. With own (several files opened at once) only
 * the file's own pane is reused. With beside (the graph's files), it opens
 * split beside from, and a diff of from's tab without unsaved edits shows
 * the next file. */
export function openDiff(m: string, d: DiffView, from?: string, o: { own?: boolean; beside?: boolean } = {}) {
  const identity = diffIdentity(d);
  const same = (v: Record<string, unknown>) => diffIdentity(diffOf(v)) === identity;
  const local = (mode: unknown) => mode === 'worktree' || mode === 'staged';
  // Beside the graph, any diff of its tab without unsaved edits shows the
  // next file, as a preview does.
  const reuse = (v: Record<string, unknown>) =>
    same(v) || (v.preview === true && !o.own && (o.beside || (local(d.mode) && local(v.mode))) && !hasUnsaved(m, `view:${String(v.id)}`));
  // Fields of the other file it showed are dropped.
  const view = { rev: undefined, rev2: undefined, orig: undefined, revOrig: undefined, parent: undefined, untracked: undefined, ...d };
  return actions.openView(m, { plugin: 'git', kind: 'diff', preview: !o.own, ...view }, { from, reuse, tab: !o.beside });
}

/** Opens the graph of a repository in a tab of its own (one pane per
 * repository); with hash, the graph selects that commit or stash. */
export function openGraph(m: string, repo: string, hash?: string) {
  requestJump(hash ? { m, repo, hash } : undefined);
  return actions.openView(m, { plugin: 'git', kind: 'graph', repo }, { reuse: (v) => v.repo === repo, tab: true });
}

/** Opens a repository's review queue in a tab of its own (one pane per
 * repository). */
export function openReviewQueue(m: string, repo: string) {
  return actions.openView(m, { plugin: 'git', kind: 'review', repo }, { reuse: (v) => v.repo === repo, tab: true });
}

/** Opens a file of the working tree in the file explorer's editor (or preview fallback). */
export function openFile(m: string, repo: string, path: string) {
  const full = join(repo, path);
  const opener = serviceRegistry.peek(FileOpenerService);
  return opener ? opener.openEditor(m, full) : actions.openPreview(m, full);
}

/** The diff of a file of the status: of the index (staged) or of the
 * working tree. */
export function openStatusDiff(m: string, repo: string, f: StatusFile, staged: boolean, o: { own?: boolean; beside?: boolean } = {}) {
  return openDiff(
    m,
    {
      repo,
      path: f.path,
      mode: staged ? 'staged' : 'worktree',
      orig: staged && f.orig ? f.orig : undefined,
      untracked: f.kind === 'untracked' || undefined,
    },
    undefined,
    o,
  );
}

/** The panes of a layout that show files of repo (paths from its top
 * level; one ending in / a directory and what is inside): the Git
 * plugin's diffs of the working tree and the file explorer's editors, in
 * every workspace. */
export function panesOfFiles(layout: L.Layout, repo: string, paths: readonly string[]): string[] {
  const covers = (list: readonly string[], p: string) => list.some((x) => (x.endsWith('/') ? p.startsWith(x) : p === x));
  const abs = paths.map((p) => join(repo, p));
  const out: string[] = [];
  for (const ws of layout.workspaces) {
    for (const v of L.pluginViews(ws, 'git', 'diff')) {
      const { repo: r, mode, path } = v.view;
      if (r === repo && mode === 'worktree' && typeof path === 'string' && covers(paths, path)) out.push(v.key);
    }
    for (const v of L.pluginViews(ws, 'files', 'editor')) {
      if (typeof v.view.path === 'string' && covers(abs, v.view.path)) out.push(v.key);
    }
  }
  return out;
}

/** Discards the changes of files of the working tree, after asking; the
 * panes that show them (diffs of the working tree, editors) close once
 * discarded, those with unsaved text asked about first as closing would.
 * Resolves with whether it discarded them. */
export async function discard(m: string, repo: string, files: StatusFile[], o?: { onConfirmed?: () => void }): Promise<boolean> {
  if (!files.length) return false;
  const current = captureMachine(m);
  const untracked = files.filter((f) => f.kind === 'untracked').map((f) => f.path);
  const tracked = files.filter((f) => f.kind !== 'untracked').map((f) => f.path);
  const what = files.length === 1 ? baseName(files[0].path) : t('git.files', { n: files.length });
  const ok = await confirmDialog({
    title: t('git.discard.title'),
    message: t(untracked.length ? 'git.discard.untracked' : 'git.discard.message', { what }),
    confirm: t(untracked.length && !tracked.length ? 'git.discard.delete' : 'git.discard'),
    danger: true,
  });
  if (!ok || !current()) return false;
  const layout = terms.presented(m);
  const items = files.map((file) => {
    const keys = layout ? panesOfFiles(layout, repo, [file.path]).filter((p) => !L.isHeld(p)) : [];
    const views = keys.map((p) => captureView(m, p));
    const valid = guardClose(m, keys);
    return { file, keys, path: join(repo, file.path).replace(/\/+$/, ''), valid: () => valid(keys) && views.every((v) => v.current()) };
  });
  const other = items.flatMap((i) => i.keys).filter((k) => !getUnsaved(m, k)?.resource);
  if (!(await confirmUnsaved(m, other)) || !current()) return false;
  return (
    (await changeFiles(
      m,
      [],
      items.map((i) => i.path),
      async (change) => {
        if (!current()) return false;
        o?.onConfirmed?.();
        let all = true;
        const close: string[] = [];
        // A failed multi-path Git command does not identify its successful prefix.
        for (const { file, keys, path, valid } of items) {
          if (!current()) return false;
          const untracked = file.kind === 'untracked';
          if (!(await runGit(m, repo, 'discard', { paths: untracked ? [] : [file.path], untracked: untracked ? [file.path] : [] }))) {
            all = false;
            continue;
          }
          if (keys.length && valid()) close.push(...keys);
          change.replaced(path);
        }
        const eligible = items.filter((i) => i.valid() && i.keys.some((k) => close.includes(k))).flatMap((i) => i.keys);
        if (eligible.length) await terms.closePresentations(m, [...new Set(eligible)]);
        return all;
      },
    )) ?? false
  );
}

/** A new branch at a commit (HEAD by default), checked out unless checkout
 * is false, named in a quick input under anchor. */
export async function createBranch(m: string, repo: string, at?: string, anchor?: PickAnchor, checkout = true) {
  const name = await quickInput({
    title: at ? t('git.quick.branchAt', { commit: short(at) }) : t(checkout ? 'git.quick.branch' : 'git.quick.branchStay'),
    placeholder: t('git.branch.name'),
    validate: badRefName,
    anchor,
  });
  if (name) await runGit(m, repo, 'branchCreate', { name: name.trim(), at, checkout });
}

/** Renames a branch, its new name in a quick input under anchor. */
export async function renameBranch(m: string, repo: string, name: string, anchor?: PickAnchor) {
  const to = await quickInput({
    title: t('git.quick.rename', { branch: name }),
    placeholder: t('git.branch.name'),
    value: name,
    validate: badRefName,
    anchor,
  });
  if (to && to.trim() !== name) await runGit(m, repo, 'branchRename', { name, to: to.trim() });
}

export async function deleteBranch(m: string, repo: string, name: string, remote?: string) {
  const ok = await confirmDialog({
    title: t('git.branch.delete'),
    message: t(remote ? 'git.branch.deleteRemote' : 'git.branch.deleteMessage', { name: remote ? `${remote}/${name}` : name }),
    confirm: t('git.branch.delete'),
    danger: true,
  });
  if (!ok) return;
  if (remote) return runGit(m, repo, 'branchDelete', { name, remote });
  // Not merged: asked again before forcing.
  const done = await runGit(m, repo, 'branchDelete', { name });
  if (done) return;
  const force = await confirmDialog({
    title: t('git.branch.delete'),
    message: t('git.branch.forceMessage', { name }),
    confirm: t('git.branch.forceDelete'),
    danger: true,
  });
  if (force) await runGit(m, repo, 'branchDelete', { name, force: true });
}

/** Checks a remote branch out as a local one that tracks it (named as
 * on the remote: without the remote's name, remote when it has a /). */
export async function checkoutRemote(m: string, repo: string, remoteBranch: string, remote?: string) {
  const local = remote ? remoteBranch.slice(remote.length + 1) : remoteBranch.slice(remoteBranch.indexOf('/') + 1);
  return runGit(m, repo, 'branchCreate', { name: local, at: remoteBranch, checkout: true });
}

/** A tag at a commit (HEAD when none): its name, then its message (none: a
 * lightweight tag), each in a quick input. */
export async function createTag(m: string, repo: string, at?: string, anchor?: PickAnchor) {
  const name = (
    await quickInput({
      title: t('git.quick.tag', { commit: at ? short(at) : 'HEAD' }),
      placeholder: t('git.tag.name'),
      validate: badRefName,
      anchor,
    })
  )?.trim();
  if (!name) return;
  const message = await quickInput({
    title: t('git.quick.tagMessage', { tag: name }),
    placeholder: t('git.tag.messageHint'),
    optional: true,
    anchor,
  });
  if (message !== undefined) await runGit(m, repo, 'tagCreate', { name, at, message });
}

export async function deleteTag(m: string, repo: string, name: string) {
  const ok = await confirmDialog({
    title: t('git.tag.delete'),
    message: t('git.tag.deleteMessage', { name }),
    confirm: t('git.tag.delete'),
    danger: true,
  });
  if (ok) await runGit(m, repo, 'tagDelete', { name });
}

export async function reset(m: string, repo: string, rev: string, mode: 'soft' | 'mixed' | 'hard', branch?: string) {
  const ok = await confirmDialog({
    title: t('git.reset.title'),
    message: t(`git.reset.${mode}Message` as MessageKey, { branch: branch || 'HEAD', commit: short(rev) }),
    confirm: t('git.reset.confirm'),
    danger: mode === 'hard',
  });
  if (ok) await runGit(m, repo, 'reset', { rev, mode });
}

/** Stashes the changes (untracked files too, unless untracked is false),
 * its message (optional) in a quick input. */
export async function stashPush(m: string, repo: string, o: { untracked?: boolean; anchor?: PickAnchor } = {}) {
  const untracked = o.untracked ?? true;
  const message = await quickInput({
    title: t(untracked ? 'git.quick.stash' : 'git.quick.stashTracked'),
    placeholder: t('git.stash.message'),
    optional: true,
    anchor: o.anchor,
  });
  if (message !== undefined) await runGit(m, repo, 'stashPush', { message, includeUntracked: untracked });
}

/** The stash's actions name the entry with its commit: one pushed or
 * dropped meanwhile renumbers them, and the machine refuses (stale). */
export const stashParams = (s: Stash) => ({ index: s.index, hash: s.hash });

/** Drop All: every stash, after asking; the oldest first, so the newer
 * keep their numbers until their turn. */
export async function stashDropAll(m: string, repo: string, stashes: readonly Stash[]) {
  if (!stashes.length) return;
  const ok = await confirmDialog({
    title: t('git.stash.dropAll'),
    message: t('git.stash.dropAllMessage', { n: stashes.length }),
    confirm: t('git.stash.dropAll'),
    danger: true,
  });
  if (!ok) return;
  for (const s of [...stashes].sort((a, b) => b.index - a.index)) if (!(await runGit(m, repo, 'stashDrop', stashParams(s)))) return;
}

export async function stashDrop(m: string, repo: string, s: Stash) {
  const ok = await confirmDialog({
    title: t('git.stash.drop'),
    message: t('git.stash.dropMessage', { n: s.index }),
    confirm: t('git.stash.drop'),
    danger: true,
  });
  if (ok) await runGit(m, repo, 'stashDrop', stashParams(s));
}

/** Copies text, and says that it did or why it could not. */
export function copy(text: string) {
  void copyWithFeedback(text, { done: t('git.copied') });
}
