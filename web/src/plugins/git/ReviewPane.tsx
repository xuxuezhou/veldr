// The review queue pane ({view: {plugin: 'git', kind: 'review', repo}};
// docs/features/31-git.md#review-queue): the current branch's commits from
// HEAD back, merges left out, PAGE at a time, each commit's hunks under it
// (review.ts), in two sections: Unreviewed, and Reviewed (folded, with its
// count). Each row says in one sentence why the change was made and what it
// does: the AI plugin writes it (its hunkSummary hook) for the rows that came
// into view; without the plugin the row says how to turn it on.
//
// The keys are the pane's own, not bindings of the keymap: ↑/↓ or j/k move,
// Enter folds the row's diff open, Space marks the row reviewed and moves to
// the next one to review, U moves it back, Shift+Space marks its whole
// commit, Cmd/Ctrl+Z undoes the last move. A two-finger sideways swipe on the
// trackpad (wheel events with deltaX and no modifier: with Cmd or Alt held it
// is the app's, swipe.ts) slides a row along and past SWIPE_PX moves it to
// the other section; vertical strokes scroll as ever. Each move is applied at
// once, saved on the hub, and offered for Undo in a toast.
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { Check, CheckCheck, ChevronDown, ChevronRight, GitCommitHorizontal, ListChecks, RefreshCw, Undo2 } from 'lucide-react';
import { t } from '../../i18n';
import { isMac } from '../../keys';
import type { ReviewHunk } from '../../lib/hunks';
import { useStore } from '../../state/store';
import { STROKE_GAP_MS } from '../../swipeSteps';
import { EmptyState, ErrorState, LoadingState, showToast, since, Spinner, undoToast } from '../../ui';
import type { PaneViewProps } from '../api';
import type { GitHunkSummaryProps } from '../platform';
import { useGitAiHooks } from './aiHooks';
import { errorText, gitApi, type Commit, type ReviewMark } from './api';
import { short } from './ops';
import {
  applyMove,
  inverse,
  loadCommit,
  markKey,
  markMove,
  PAGE,
  refOf,
  sections,
  sendMove,
  unmarkMove,
  type CommitHunks,
  type Group,
  type Move,
  type QueueHunk,
} from './review';
import './git.css';

/** How far a row slides under the fingers before it moves (px). */
export const SWIPE_PX = 96;
/** A stroke that stops short of SWIPE_PX for this long slides back (ms). */
const SETTLE_MS = 150;
/** Commits whose hunks are read at once. */
const COMMITS_AT_ONCE = 3;
/** Moves Cmd/Ctrl+Z can undo. */
const UNDO_DEPTH = 100;

/** Runs fn over items, at most n at a time. */
async function pool<T>(items: readonly T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

const fileName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const dirName = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** Opens the settings where the AI assistant is turned on. */
const openAiSettings = () => useStore.getState().openSettings({ page: 'ai' });

export function ReviewPane({ m, view, focused }: PaneViewProps) {
  const repo = String(view.repo ?? '');
  const [commits, setCommits] = useState<Commit[]>([]);
  const [page, setPage] = useState({ skip: 0, more: false, loading: false });
  const [branch, setBranch] = useState<string>();
  const [loaded, setLoaded] = useState<Record<string, CommitHunks>>({});
  const [marks, setMarks] = useState<ReadonlyMap<string, ReviewMark>>(new Map());
  const [error, setError] = useState<string>();
  const [ready, setReady] = useState(false);
  const [sel, setSel] = useState<string>();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [showReviewed, setShowReviewed] = useState(false);
  const [swipe, setSwipe] = useState<{ id: string; dx: number }>();
  const marksRef = useRef(marks);
  marksRef.current = marks;
  const undoStack = useRef<Move[]>([]);
  const ctrl = useRef<AbortController | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const Summary = useGitAiHooks((s) => s.hunkSummary);

  /** Reads a page of the history from skip and the hunks of its commits. */
  const loadPage = useCallback(
    async (skip: number, signal: AbortSignal) => {
      setPage((p) => ({ ...p, loading: true }));
      const log = await gitApi.log(m, repo, { branches: ['HEAD'], skip, limit: PAGE, signal });
      if (signal.aborted) return;
      const fresh = log.commits.filter((c) => c.parents.length <= 1);
      if (skip === 0) setBranch(log.branch ?? '');
      setCommits((cs) => (skip === 0 ? fresh : [...cs, ...fresh]));
      setPage({ skip: skip + log.commits.length, more: log.more, loading: false });
      await pool(fresh, COMMITS_AT_ONCE, async (c) => {
        let res: CommitHunks;
        try {
          res = await loadCommit(m, repo, c.hash, signal);
        } catch (e) {
          res = { state: 'error', error: errorText(e) };
        }
        if (!signal.aborted) setLoaded((l) => ({ ...l, [c.hash]: res }));
      });
    },
    [m, repo],
  );

  const reload = useCallback(() => {
    ctrl.current?.abort();
    const c = (ctrl.current = new AbortController());
    setError(undefined);
    setReady(false);
    setLoaded({});
    void Promise.all([
      gitApi.reviewed(m, repo, c.signal).then((r) => {
        if (!c.signal.aborted) setMarks(new Map(r.marks.map((mk) => [markKey(mk), mk])));
      }),
      loadPage(0, c.signal),
    ])
      .then(() => !c.signal.aborted && setReady(true))
      .catch((e) => {
        if (c.signal.aborted) return;
        setError(errorText(e));
        setPage((p) => ({ ...p, loading: false }));
      });
  }, [m, repo, loadPage]);

  useEffect(() => {
    reload();
    return () => ctrl.current?.abort();
  }, [reload]);

  const loadMore = () => {
    const c = ctrl.current;
    if (!c || page.loading) return;
    loadPage(page.skip, c.signal).catch((e) => {
      if (c.signal.aborted) return;
      showToast(errorText(e), 'error');
      setPage((p) => ({ ...p, loading: false }));
    });
  };

  const { unreviewed, reviewed } = useMemo(() => sections(commits, loaded, marks), [commits, loaded, marks]);
  const todoRows = useMemo(() => unreviewed.flatMap((g) => g.hunks), [unreviewed]);
  const doneRows = useMemo(() => reviewed.flatMap((g) => g.hunks), [reviewed]);
  const rows = useMemo(() => (showReviewed ? [...todoRows, ...doneRows] : todoRows), [todoRows, doneRows, showReviewed]);
  const current = rows.find((r) => r.id === sel) ?? rows[0];
  const isDone = (r: QueueHunk) => marks.has(markKey(refOf(r)));

  /** Applies a move, saves it on the hub (puts it back when that fails)
   * and, unless it is an undo, keeps it for Cmd/Ctrl+Z and the toast's Undo. */
  const perform = useCallback(
    (mv: Move, o: { undoable: boolean }) => {
      if (!mv.marks.length) return;
      setMarks((held) => applyMove(held, mv));
      sendMove(m, repo, mv).catch((e) => {
        setMarks((held) => applyMove(held, inverse(mv)));
        showToast(t('git.review.saveFailed', { reason: errorText(e) }), 'error');
      });
      if (!o.undoable) return;
      undoStack.current = [...undoStack.current.slice(1 - UNDO_DEPTH), mv];
      const n = mv.marks.length;
      const key =
        mv.kind === 'mark'
          ? n === 1
            ? 'git.review.marked'
            : 'git.review.markedMany'
          : n === 1
            ? 'git.review.unmarked'
            : 'git.review.unmarkedMany';
      undoToast(t(key, { n }), () => {
        // Undone once: by the toast or by the keys, whichever comes first.
        if (!undoStack.current.includes(mv)) return;
        undoStack.current = undoStack.current.filter((x) => x !== mv);
        perform(inverse(mv), { undoable: false });
        // The clicked toast goes away and would leave focus on the page's
        // body: give the keys back to the queue so review goes on.
        rootRef.current?.focus({ preventScroll: true });
      });
    },
    [m, repo],
  );

  const undoLast = () => {
    const mv = undoStack.current.at(-1);
    if (!mv) return;
    undoStack.current = undoStack.current.slice(0, -1);
    perform(inverse(mv), { undoable: false });
  };

  /** The row after r in list that is not the same hunk (which moves with
   * it), else the one before. */
  const neighbour = (list: readonly QueueHunk[], r: QueueHunk, gone: ReadonlySet<string>) => {
    const i = list.indexOf(r);
    const keep = (x: QueueHunk) => !gone.has(markKey(refOf(x)));
    return list.slice(i + 1).find(keep) ?? list.slice(0, Math.max(0, i)).reverse().find(keep);
  };

  const markRows = (target: readonly QueueHunk[], from: QueueHunk) => {
    const mv = markMove(target);
    const gone = new Set(mv.marks.map(markKey));
    setSel(neighbour(todoRows, from, gone)?.id ?? from.id);
    perform(mv, { undoable: true });
  };

  const unmarkRows = (target: readonly QueueHunk[], from: QueueHunk) => {
    const mv = unmarkMove(target, marksRef.current);
    const gone = new Set(mv.marks.map(markKey));
    setSel(neighbour(doneRows, from, gone)?.id ?? from.id);
    perform(mv, { undoable: true });
  };

  /** The row's commit's hunks left to review. */
  const commitRows = (r: QueueHunk) => unreviewed.find((g) => g.commit.hash === r.rev)?.hunks ?? [];

  const toggle = (id: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  /** Moves a row to the other section (a swipe, its button). */
  const flip = (r: QueueHunk) => (isDone(r) ? unmarkRows([r], r) : markRows([r], r));

  // The swipe's listener is bound once; it calls what this render made.
  const flipRef = useRef(flip);
  flipRef.current = flip;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const hasList = !error && (ready || commits.length > 0);

  const onKeyDown = (e: React.KeyboardEvent) => {
    // A control in the pane keeps its keys: a field all, a button Space and Enter.
    const own = e.target === e.currentTarget ? undefined : (e.target as HTMLElement);
    if (own?.closest('input, textarea, select, [contenteditable]')) return;
    if (own?.closest('button, a') && (e.key === ' ' || e.key === 'Enter')) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      undoLast();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || !current) return;
    const i = rows.indexOf(current);
    const go = (j: number) => {
      const r = rows[Math.max(0, Math.min(rows.length - 1, j))];
      if (r) setSel(r.id);
    };
    switch (e.key) {
      case 'ArrowDown':
      case 'j':
        go(i + 1);
        break;
      case 'ArrowUp':
      case 'k':
        go(i - 1);
        break;
      case 'Enter':
        toggle(current.id);
        break;
      case ' ':
        if (isDone(current)) break;
        markRows(e.shiftKey ? commitRows(current) : [current], current);
        break;
      case 'u':
      case 'U':
        if (isDone(current)) unmarkRows([current], current);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  // Two fingers sideways over a row slide it; past SWIPE_PX it moves. A
  // stroke keeps the axis of its first event, and what is left of it after
  // the move (its momentum) moves nothing more.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    let stroke: { id?: string; axis?: 'x' | 'y'; dx: number; done: boolean; at: number } | undefined;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const onWheel = (e: WheelEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const now = e.timeStamp || performance.now();
      if (!stroke || now - stroke.at > STROKE_GAP_MS) {
        const row = (e.target as Element | null)?.closest?.<HTMLElement>('[data-hunk]');
        stroke = { id: row?.dataset.hunk, dx: 0, done: false, at: now };
      }
      stroke.at = now;
      stroke.axis ??= Math.abs(e.deltaX) > Math.abs(e.deltaY) ? 'x' : 'y';
      if (stroke.axis !== 'x' || !stroke.id) return;
      e.preventDefault();
      clearTimeout(settle);
      settle = setTimeout(() => {
        stroke = undefined;
        setSwipe(undefined);
      }, SETTLE_MS);
      if (stroke.done) return;
      stroke.dx -= e.deltaX;
      if (Math.abs(stroke.dx) < SWIPE_PX) {
        setSwipe({ id: stroke.id, dx: stroke.dx });
        return;
      }
      stroke.done = true;
      setSwipe(undefined);
      const r = rowsRef.current.find((x) => x.id === stroke!.id);
      if (r) flipRef.current(r);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      clearTimeout(settle);
    };
  }, [hasList]);

  // The keys reach the pane when it is focused; the selected row is shown.
  useEffect(() => {
    const root = rootRef.current;
    if (focused && root && !root.contains(document.activeElement)) root.focus({ preventScroll: true });
  }, [focused]);
  useEffect(() => {
    // Row ids are hashes and hunk ids (review.ts): nothing to quote.
    if (current) listRef.current?.querySelector<HTMLElement>(`[data-hunk="${current.id}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [current?.id]);

  const rowProps = (r: QueueHunk, done: boolean) => ({
    m,
    repo,
    row: r,
    done,
    selected: r.id === current?.id,
    open: open.has(r.id),
    dx: swipe?.id === r.id ? swipe.dx : undefined,
    Summary,
    onClick: () => {
      setSel(r.id);
      toggle(r.id);
    },
    onFlip: () => flip(r),
  });

  return (
    <div className="git-review" ref={rootRef} tabIndex={0} onKeyDown={onKeyDown}>
      <div className="git-graph-bar">
        <ListChecks className="muted" />
        <span className="ellipsis">{branch ? t('git.review.branch', { branch }) : t('git.review.detached')}</span>
        <span className="git-review-keys muted ellipsis">{t('git.review.keys', { undo: isMac ? '⌘Z' : 'Ctrl+Z' })}</span>
        <button className="icon" title={t('git.refresh')} aria-label={t('git.refresh')} onClick={reload}>
          <RefreshCw />
        </button>
      </div>
      {error && <ErrorState onRetry={reload}>{error}</ErrorState>}
      {!error && !ready && !commits.length && <LoadingState>{t('git.loading')}</LoadingState>}
      {hasList && (
        <div className="git-review-list" ref={listRef} aria-label={t('git.review.list')}>
          <Section id="unreviewed" title={t('git.review.unreviewed')} count={todoRows.length} open>
            {!unreviewed.length && ready && <EmptyState>{t('git.review.allReviewed')}</EmptyState>}
            {unreviewed.map((g) => (
              <CommitGroup key={g.commit.hash} g={g} onMarkAll={g.hunks.length ? () => markRows(g.hunks, g.hunks[0]!) : undefined}>
                {g.hunks.map((r) => (
                  <Row key={r.id} {...rowProps(r, false)} />
                ))}
              </CommitGroup>
            ))}
            {page.more && (
              <button className="git-review-more" disabled={page.loading} onClick={loadMore}>
                {page.loading ? <Spinner /> : t('git.review.loadMore', { n: PAGE })}
              </button>
            )}
          </Section>
          <Section
            id="reviewed"
            title={t('git.review.reviewed')}
            count={doneRows.length}
            open={showReviewed}
            onToggle={() => setShowReviewed((v) => !v)}
          >
            {!reviewed.length && <EmptyState>{t('git.review.noneReviewed')}</EmptyState>}
            {reviewed.map((g) => (
              <CommitGroup key={g.commit.hash} g={g}>
                {g.hunks.map((r) => (
                  <Row key={r.id} {...rowProps(r, true)} />
                ))}
              </CommitGroup>
            ))}
          </Section>
        </div>
      )}
    </div>
  );
}

function Section(props: { id: string; title: string; count: number; open: boolean; onToggle?: () => void; children: React.ReactNode }) {
  const { id, title, count, open, onToggle, children } = props;
  return (
    <section className="git-review-section" data-section={id}>
      <button className="section-head git-review-head" aria-expanded={open} onClick={onToggle} disabled={!onToggle}>
        {open ? <ChevronDown /> : <ChevronRight />}
        <span>{title}</span>
        <span className="muted">{count}</span>
      </button>
      {open && children}
    </section>
  );
}

function CommitGroup({ g, onMarkAll, children }: { g: Group; onMarkAll?: () => void; children: React.ReactNode }) {
  return (
    <div className="git-review-commit" role="group" aria-label={g.commit.subject}>
      <div className="git-review-commit-head">
        <GitCommitHorizontal className="muted" />
        <span className="ellipsis">{g.commit.subject}</span>
        <code className="muted">{short(g.commit.hash)}</code>
        <span className="muted">{since(g.commit.date * 1000)}</span>
        {onMarkAll && (
          <button className="icon sm" title={t('git.review.markCommit')} aria-label={t('git.review.markCommit')} onClick={onMarkAll}>
            <CheckCheck />
          </button>
        )}
      </div>
      {g.state === 'loading' && (
        <div className="git-review-note muted">
          <Spinner /> {t('git.review.loadingCommit')}
        </div>
      )}
      {g.state === 'error' && <div className="git-review-note error">{g.error}</div>}
      {children}
      {g.skipped.map((s) => (
        <div key={s.path} className="git-review-note muted">
          <span className="ellipsis">{s.path}</span> · {t(`git.review.skipped.${s.why}`)}
        </div>
      ))}
      {g.more > 0 && <div className="git-review-note muted">{t('git.review.more', { n: g.more })}</div>}
    </div>
  );
}

/** Whether an element has been in view: a row asks for its sentence then. */
function useSeen(ref: React.RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const el = ref.current;
    if (seen || !el) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((x) => x.isIntersecting)) setSeen(true);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [ref, seen]);
  return seen;
}

function Row(props: {
  m: string;
  repo: string;
  row: QueueHunk;
  done: boolean;
  selected: boolean;
  open: boolean;
  dx?: number;
  Summary?: ComponentType<GitHunkSummaryProps>;
  onClick: () => void;
  onFlip: () => void;
}) {
  const { m, repo, row, done, selected, open, dx, Summary, onClick, onFlip } = props;
  const ref = useRef<HTMLDivElement>(null);
  const seen = useSeen(ref);
  const { hunk } = row;
  const dir = dirName(row.path);
  return (
    <div
      ref={ref}
      className={`git-review-row${selected ? ' sel' : ''}${dx !== undefined ? ' swiping' : ''}`}
      data-hunk={row.id}
      aria-selected={selected}
      style={
        dx !== undefined ? { transform: `translateX(${dx}px)`, opacity: Math.max(0.4, 1 - Math.abs(dx) / (SWIPE_PX * 1.5)) } : undefined
      }
      onClick={onClick}
    >
      <div className="git-review-line">
        <span className="git-review-path ellipsis" title={row.path}>
          {fileName(row.path)}
          {dir && <span className="muted"> {dir}</span>}
        </span>
        <span className="git-stat">
          <span className="add">+{hunk.newLines}</span> <span className="del">−{hunk.oldLines}</span>
        </span>
        <button
          className="icon sm"
          title={done ? t('git.review.unmark') : t('git.review.mark')}
          aria-label={done ? t('git.review.unmark') : t('git.review.mark')}
          onClick={(e) => {
            e.stopPropagation();
            onFlip();
          }}
        >
          {done ? <Undo2 /> : <Check />}
        </button>
      </div>
      <div className="git-review-sentence" onClick={(e) => e.stopPropagation()}>
        {seen &&
          (Summary ? (
            <Summary machine={m} repo={repo} rev={row.rev} path={row.path} hunk={hunk} />
          ) : (
            <button type="button" className="link" onClick={openAiSettings}>
              {t('git.review.aiOff')}
            </button>
          ))}
      </div>
      {open && <HunkDiff hunk={hunk} />}
    </div>
  );
}

const lines = (text?: string) => (text ? text.split('\n') : []);

/** The hunk's lines, its surroundings dim. */
function HunkDiff({ hunk }: { hunk: ReviewHunk }) {
  return (
    <pre className="git-review-diff">
      {lines(hunk.contextBefore).map((l, i) => (
        <div key={`b${i}`} className="ctx">
          {' ' + l}
        </div>
      ))}
      {lines(hunk.diffText).map((l, i) => (
        <div key={i} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : 'ctx'}>
          {l}
        </div>
      ))}
      {lines(hunk.contextAfter).map((l, i) => (
        <div key={`a${i}`} className="ctx">
          {' ' + l}
        </div>
      ))}
      {hunk.tooLarge && <div className="muted">{t('git.review.truncated')}</div>}
    </pre>
  );
}
