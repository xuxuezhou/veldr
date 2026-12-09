// The Git panel's history, docked at the bottom of the panel as VS Code's
// Source Control Graph: a header that stays at the bottom while the
// history is collapsed and, expanded, a list that grows upward from it
// (its height dragged by the header's top edge, kept per browser). The
// list is every commit of the repository's branches, newest first, with
// the graph's lanes and the branches and tags at each commit, loaded a
// page at a time as it scrolls; only the rows in view are drawn. A click
// shows a commit's files under it (a file opens its diff), the context
// menu copies the hash or opens the graph pane there.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, GitBranch, GitCommitHorizontal, GitGraph, ListChecks, Tag as TagIcon } from 'lucide-react';
import { RefBadge } from './RefBadge';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { useSize } from '../../lib/sizes';
import { useScrollView, visibleRange } from '../../lib/windowed';
import { useSectionOpen } from '../../components/tree';
import { useStore } from '../../state/store';
import { gitApi, errorText, type Change, type Commit } from './api';
import { layoutGraph } from './graph';
import { GraphCell, laneColor } from './GraphCell';
import { HISTORY_MAX_BADGES, badgeSummary, menuAnchorOf, refOverflowEntries, splitBadges, useGitLog } from './logModel';
import { ago, folderOf, leafName, letterColor, type Badge } from './shared';
import { FileIcon } from '../../fileIcons';
import { checkoutRemote, copy, deleteTag, openDiff, openGraph, openReviewQueue, short } from './ops';
import { remoteOf } from './pickers';
import { changedFileEntries, commitEntries } from './commitMenu';
import { panelMemory, useKept } from './memory';
import { repoKey, runGit, useGit } from './state';
import { DragClass } from '../../drag';
import { EmptyState, ErrorState, Segmented } from '../../ui';

/** The commits of a page. */
export const PAGE = 200;
/** A lane's width in pixels. */
const LANE = 12;
const HEIGHT_KEY = 'git.historyHeight';
/** Where earlier versions kept whether the history is open: the default
 * of its section's state (section.git.history). */
const OPEN_KEY = 'git.historyOpen';
/** Persisted branch scope ('all' | 'current') and remote-tracking toggle. */
export const HISTORY_SCOPE_KEY = 'git.historyScope';
export const HISTORY_REMOTES_KEY = 'git.historyRemotes';

export type HistoryScope = 'all' | 'current';

/** Remembers which filter produced each repository's cached panelMemory.history
 * so changing scope while unmounted never flashes commits from another scope. */
const memoryFilter = new Map<string, string>();

function loadScope(): HistoryScope {
  return stored<unknown>(HISTORY_SCOPE_KEY, 'all') === 'current' ? 'current' : 'all';
}

function loadRemotes(): boolean {
  const v = stored<unknown>(HISTORY_REMOTES_KEY, true);
  return typeof v === 'boolean' ? v : true;
}

function stored<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}
function store(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* per browser only */
  }
}

type Line =
  | { kind: 'commit'; i: number }
  | { kind: 'file'; i: number; f: Change; hash: string; multi: boolean }
  | { kind: 'note'; i: number; text: string };

/** version is the repository's refs version (state.ts): the list is read
 * again when it moves. */
export function History({ m, root, version, branch, head }: { m: string; root: string; version: number; branch?: string; head?: string }) {
  const rowH = useSize('row');
  const viewOnly = useStore((s) => s.viewOnly);
  const remoteNames = useGit((s) => s.repos[repoKey(m, root)]?.info?.remotes);
  // Kept as the panel's sections are (components/tree useSectionOpen).
  const [open, setOpen] = useSectionOpen('git.history', stored(OPEN_KEY, true));
  const [height, setHeight] = useState(() => stored<number | undefined>(HEIGHT_KEY, undefined));
  const [scope, setScope] = useState<HistoryScope>(loadScope);
  const [remotes, setRemotes] = useState<boolean>(loadRemotes);
  const logScopeKey = `${m}\u0000${root}\u0000${scope}\u0000${scope === 'all' ? remotes : ''}`;
  // The list, the commit opened and the scroll position are kept while the
  // panel is away (memory.ts): shown again at once if the filter matches, then
  // read again.
  const mem = panelMemory(m, root);
  const memMatches = memoryFilter.get(`${m}\u0000${root}`) === logScopeKey;
  const [expanded, setExpanded] = useKept(m, root, 'opened');
  const [files, setFiles] = useState<{ hash: string; files?: Change[]; error?: string } | undefined>(() =>
    mem.openedFiles && mem.openedFiles.hash === expanded ? mem.openedFiles : undefined,
  );
  const scroll = useScrollView(0, rowH, 10);
  const list = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);

  const log = useGitLog({
    m,
    repo: root,
    version,
    enabled: open,
    pageSize: PAGE,
    scopeKey: logScopeKey,
    branches: scope === 'current' ? ['HEAD'] : undefined,
    fetchRemotes: scope === 'all' && remotes,
    badgeRemotes: remotes,
    branch,
    head,
    initial: memMatches && mem.history ? { ...mem.history, loaded: true } : undefined,
    onScopeChange: () => {
      panelMemory(m, root).historyScroll = 0;
      if (list.current) list.current.scrollTop = 0;
    },
    // On an unborn branch, HEAD points to no commit yet: show an empty list cleanly.
    onBadRef: () => (scope === 'current' ? 'empty' : undefined),
  });
  const { commits, refs, more, loaded, error, badges, loadMore } = log;

  useEffect(() => {
    memoryFilter.set(`${m}\u0000${root}`, logScopeKey);
    panelMemory(m, root).history = { commits, refs, more };
  }, [m, root, logScopeKey, commits, refs, more]);

  const updateScope = (next: HistoryScope) => {
    setScope(next);
    store(HISTORY_SCOPE_KEY, next);
  };
  const updateRemotes = (next: boolean) => {
    setRemotes(next);
    store(HISTORY_REMOTES_KEY, next);
  };

  // A commit's files, under it (a commit never changes: those kept are
  // shown again).
  useEffect(() => {
    if (!expanded) return setFiles(undefined);
    const kept = panelMemory(m, root).openedFiles;
    if (kept?.hash === expanded) return setFiles(kept);
    const ac = new AbortController();
    setFiles({ hash: expanded });
    gitApi
      .show(m, root, expanded, { signal: ac.signal })
      .then((s) => {
        if (ac.signal.aborted) return;
        panelMemory(m, root).openedFiles = { hash: expanded, files: s.files };
        setFiles({ hash: expanded, files: s.files });
      })
      .catch((e) => !ac.signal.aborted && setFiles({ hash: expanded, error: errorText(e) }));
    return () => {
      ac.abort();
    };
  }, [m, root, expanded]);

  const graph = useMemo(() => layoutGraph(commits), [commits]);
  const lines = useMemo(() => {
    const out: Line[] = [];
    commits.forEach((c, i) => {
      out.push({ kind: 'commit', i });
      if (c.hash !== expanded) return;
      if (files?.error) out.push({ kind: 'note', i, text: files.error });
      else if (!files?.files) out.push({ kind: 'note', i, text: t('git.loading') });
      else for (const f of files.files) out.push({ kind: 'file', i, f, hash: c.hash, multi: c.parents.length > 1 });
    });
    return out;
  }, [commits, expanded, files]);

  const setList = useCallback(
    (el: HTMLDivElement | null) => {
      list.current = el;
      // Where the list was scrolled to when it was last shown.
      if (el) el.scrollTop = panelMemory(m, root).historyScroll;
      scroll.ref(el);
    },
    [m, root, scroll.ref],
  );
  useEffect(() => {
    if (more && scroll.top + scroll.height > lines.length * rowH - 20 * rowH) void loadMore();
  });

  const toggle = () => {
    setOpen(!open);
  };

  // The header's top edge sets the height; far down, it collapses.
  const resize = (ev: React.PointerEvent) => {
    if (ev.button !== 0 || !open) return;
    ev.preventDefault();
    const panel = section.current?.parentElement;
    const start = ev.clientY;
    const startH = list.current?.parentElement?.clientHeight ?? 0;
    const max = (panel?.clientHeight ?? 600) - 4 * rowH;
    let h = startH;
    document.body.classList.add(DragClass.ResizingRow);
    const move = (e: PointerEvent) => {
      h = Math.max(2 * rowH, Math.min(max, startH - (e.clientY - start)));
      setHeight(h);
    };
    const up = () => {
      document.body.classList.remove(DragClass.ResizingRow);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      store(HEIGHT_KEY, h);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const refActions = (b: Badge): MenuEntry[] => {
    if (b.kind === 'branch') {
      return [
        {
          label: t('git.graph.checkoutBranch', { branch: b.name }),
          disabled: viewOnly || b.current,
          run: () => void runGit(m, root, 'checkout', { name: b.name }),
        },
        { label: t('git.graph.copyName'), run: () => copy(b.name) },
        { label: t('git.openGraph'), run: () => void openGraph(m, root) },
      ];
    }
    if (b.kind === 'remote') {
      const remote = remoteOf(b.name, remoteNames ?? []);
      return [
        {
          label: t('git.graph.checkoutRemote', { branch: b.name }),
          disabled: viewOnly,
          run: () => void checkoutRemote(m, root, b.name, remote),
        },
        { label: t('git.graph.copyName'), run: () => copy(b.name) },
      ];
    }
    if (b.kind === 'tag') {
      return [
        { label: t('git.graph.checkout'), disabled: viewOnly, run: () => void runGit(m, root, 'checkout', { rev: b.name }) },
        { label: t('git.tag.delete'), danger: true, disabled: viewOnly, run: () => void deleteTag(m, root, b.name) },
        { label: t('git.graph.copyName'), run: () => copy(b.name) },
      ];
    }
    return [{ label: t('git.graph.copyName'), run: () => copy(b.name) }];
  };

  const refIcon = (b: Badge) => (b.kind === 'tag' ? <TagIcon /> : b.kind === 'head' ? <GitCommitHorizontal /> : <GitBranch />);

  const openRefOverflow = (e: React.MouseEvent<HTMLButtonElement>, all: readonly Badge[]) => {
    e.stopPropagation();
    openMenu(menuAnchorOf(e), refOverflowEntries(all, { actionsFor: refActions, iconFor: refIcon }));
  };

  const [first, last] = visibleRange(lines.length, rowH, scroll.top, scroll.height || 600, 10);
  // The lanes as wide as the rows drawn need, not the whole history.
  let lanes = 1;
  for (let k = first; k < last; k++) {
    const l = lines[k];
    if (l.kind === 'commit') lanes = Math.max(lanes, graph.rows[l.i]?.width ?? 1);
  }

  const commitRow = (c: Commit, i: number, top: number) => {
    const row = graph.rows[i];
    const allBadges = badges.get(c.hash) ?? [];
    const { visible, overflow } = splitBadges(allBadges, HISTORY_MAX_BADGES);
    const isOpen = c.hash === expanded;
    return (
      <div
        key={c.hash}
        className={`git-history-row ${isOpen ? 'open' : ''}`}
        style={{ top, height: rowH }}
        title={`${short(c.hash)} · ${c.author} · ${new Date(c.date * 1000).toLocaleString()}\n${c.subject}`}
        onClick={() => setExpanded(isOpen ? undefined : c.hash)}
        onContextMenu={(e) => {
          e.preventDefault();
          openMenu(
            e,
            commitEntries(m, root, c, {
              viewOnly,
              current: branch,
              head,
              more: [{ label: t('git.graph.showInGraph'), run: () => void openGraph(m, root, c.hash) }],
            }),
          );
        }}
      >
        <GraphCell row={row} width={lanes} height={rowH} lane={LANE} kind={c.hash === head ? 'head' : 'commit'} />
        <span className="git-history-subject ellipsis">{c.subject}</span>
        {visible.map((x) => (
          <RefBadge key={x.kind + x.name} b={x} color={laneColor(row?.color ?? 0)} onContextMenu={(e) => openMenu(e, refActions(x))} />
        ))}
        {overflow.length > 0 && (
          <button
            type="button"
            className="git-ref-more"
            aria-label={t('git.refs.more', { n: allBadges.length })}
            aria-haspopup="menu"
            title={t('git.refs.moreTitle', { n: overflow.length, refs: badgeSummary(overflow) })}
            onClick={(e) => openRefOverflow(e, allBadges)}
            onContextMenu={(e) => openRefOverflow(e, allBadges)}
          >
            +{overflow.length}
          </button>
        )}
        <span className="git-history-meta">{ago(c.date)}</span>
      </div>
    );
  };

  const fileRow = (l: Extract<Line, { kind: 'file' }>, top: number) => {
    const f = l.f;
    const openChanges = () =>
      void openDiff(m, { repo: root, path: f.path, orig: f.orig, mode: 'commit', rev: l.hash, parent: l.multi ? 1 : undefined });
    return (
      <div
        key={`${l.hash}:${f.path}`}
        className="git-history-file"
        style={{ top, height: rowH }}
        title={f.orig ? `${f.orig} → ${f.path}` : f.path}
        onClick={openChanges}
        onContextMenu={(e) => openMenu(e, changedFileEntries(m, root, f.path, { openChanges, deleted: f.status === 'D' }))}
      >
        <GraphCell row={graph.rows[l.i]} width={lanes} height={rowH} lane={LANE} through />
        <FileIcon name={leafName(f.path)} kind="file" />
        <span className={`ellipsis${f.status === 'D' ? ' git-deleted' : ''}`} style={{ color: letterColor(f.status) }}>
          {leafName(f.path)}
        </span>
        <span className="git-path ellipsis muted">{folderOf(f.path)}</span>
        <span className="spacer" />
        {!f.binary && (
          <span className="git-stat">
            <span className="add">+{f.added}</span> <span className="del">−{f.deleted}</span>
          </span>
        )}
        <span className="git-letter" style={{ color: letterColor(f.status) }}>
          {f.status}
        </span>
      </div>
    );
  };

  return (
    <section ref={section} className={`git-history ${open ? 'open' : ''}`} aria-label={t('git.group.recent')}>
      <div className="section-head git-history-head" onClick={toggle}>
        <div className="git-history-resizer" onPointerDown={resize} onClick={(e) => e.stopPropagation()} />
        {open ? <ChevronDown /> : <ChevronRight />}
        <span className="ellipsis">{t('git.group.recent')}</span>
        <span className="section-actions" onClick={(e) => e.stopPropagation()}>
          <button
            className="icon sm"
            title={t('git.review.open')}
            aria-label={t('git.review.open')}
            onClick={() => void openReviewQueue(m, root)}
          >
            <ListChecks />
          </button>
          <button className="icon sm" title={t('git.openGraph')} aria-label={t('git.openGraph')} onClick={() => void openGraph(m, root)}>
            <GitGraph />
          </button>
        </span>
      </div>
      {open && (
        <div className="git-history-body" style={height ? { height } : undefined}>
          <div className="git-history-bar" role="toolbar" aria-label={t('git.history.filter')}>
            <Segmented<HistoryScope>
              size="sm"
              aria-label={t('git.history.scope')}
              value={scope}
              onChange={updateScope}
              options={[
                { value: 'all', label: t('git.history.allBranches'), title: t('git.history.allBranchesTitle') },
                {
                  value: 'current',
                  label: t('git.history.currentBranch'),
                  title: branch ? t('git.history.currentBranchName', { branch }) : t('git.history.currentBranchTitle'),
                },
              ]}
            />
            <label className="small git-check git-history-remotes" title={t('git.history.remotesTitle')}>
              <input type="checkbox" checked={remotes} onChange={(e) => updateRemotes(e.target.checked)} /> {t('git.history.remotes')}
            </label>
          </div>
          {error && <ErrorState>{error}</ErrorState>}
          <div
            className="git-history-list"
            ref={setList}
            onScroll={(e) => {
              panelMemory(m, root).historyScroll = e.currentTarget.scrollTop;
              scroll.onScroll(e);
            }}
          >
            {loaded && !error && commits.length === 0 ? (
              <EmptyState>{t('git.noCommits')}</EmptyState>
            ) : (
              <div style={{ position: 'relative', height: lines.length * rowH }}>
                {lines.slice(first, last).map((l, k) => {
                  const top = (first + k) * rowH;
                  if (l.kind === 'commit') return commitRow(commits[l.i], l.i, top);
                  if (l.kind === 'file') return fileRow(l, top);
                  return (
                    <div key={`note:${first + k}`} className="git-history-file muted" style={{ top, height: rowH }}>
                      <GraphCell row={graph.rows[l.i]} width={lanes} height={rowH} lane={LANE} through />
                      {l.text}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
