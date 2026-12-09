// Git DiffPane hunk-by-hunk AI review integration:
// - Hydrates cached hunk explanations on open/update (cacheOnly: true, 0 LLM calls).
// - Renders a header row above each hunk with its Explain/Show/Hide chip,
//   and inline expandable Markdown review cards below it, both in Monaco
//   view zones: they take rows of their own (the diff editor gives the
//   other side as much room), so nothing covers code, in side-by-side and
//   inline diff modes and across hideUnchangedRegions toggles. The chips are
//   updated in place as reviews run. (The diff editor's modified side has no
//   glyph margin: the rows are the hunks' only controls.)
// - Hunks come from the editor's two models through the same algorithm as
//   batch review (lib/hunks.ts) and are matched strictly by (hunkId, contentHash)
//   against the active snapshot, dropping stale annotations on diff update/edit.
// - Shows the file's cached explanations: the toolbar's "Cached n" (the hub's
//   entries for the file, which it clears) and each card's "Cached · age"
//   badge; every card names the provider and model that wrote it. "Review
//   File" sends ONLY cache misses.
// - Reviews run in diffReviews.ts, not in the pane's components: they go on
//   while the pane is not shown and show in any pane of the same diff.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Database, RefreshCw, Sparkles, Square, X } from 'lucide-react';
import type * as MonacoNs from 'monaco-editor';
import { confirmDialog } from '../../dialog';
import { locale, t } from '../../i18n';
import { Markdown } from '../../markdown/Markdown';
import { selectScope } from '../../selectionScope';
import { useStore } from '../../state/store';
import { hasBinaryNul, isDiffSafeText, MAX_DIFF_BYTES } from '../../lib/lineDiff';
import { GitAiHooksService, serviceRegistry, useService, type GitDiffReviewContext } from '../platform';
import { AiError, aiApi, aiErrorText, fixedInSettings, notReadyTitle, openTaskSettings, sourceLabel, type ReviewItemResult } from './api';
import { extractReviewHunks, hunkKey, type ReviewHunk } from '../../lib/hunks';
import { chunkReviewFiles } from './hunks';
import { useAi } from './state';
import { Badge } from '../../ui/Badge';
import { CopyButton } from '../../ui/CopyButton';
import { cancelDiffReview, diffReview, reviewKey, startReview, updateDiffReview, useDiffReview, watchDiffReview } from './diffReviews';

/** A pane's toolbar and overlay: one bus per pane and diff. */
const fileKey = (c: GitDiffReviewContext) => `${c.pane ?? ''}\0${reviewKey(c)}`;

/** Fast guard before running synchronous extractReviewHunks / matchLines in DiffReview. */
export function classifyReviewTexts(left: string, right: string): 'ok' | 'binary' | 'tooLarge' {
  if (hasBinaryNul(left) || hasBinaryNul(right)) return 'binary';
  if (!isDiffSafeText(left) || !isDiffSafeText(right)) return 'tooLarge';
  return 'ok';
}

/** Shared controller map per mounted DiffPane key so toolbar and overlay stay in sync. */
interface ReviewBus {
  reviewFile: () => void;
  clearFile: () => void;
  /** The file's cached explanations on the hub (what clearFile removes). */
  cacheCount: number;
  hunkCount: number;
  unavailable?: 'binary' | 'tooLarge';
}

const buses = new Map<string, ReviewBus>();
const listeners = new Set<() => void>();
const notifyBuses = () => {
  for (const fn of listeners) fn();
};

function useBus(key: string): ReviewBus | undefined {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = () => bump((n) => n + 1);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  return buses.get(key);
}

const AGE_UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ['week', 7 * 86_400_000],
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1000],
];

/** How long ago a time (ms since the epoch) was, in the locale's words ("3 hours ago"). */
export function relativeAge(at: number, now = Date.now(), loc = locale): string {
  const ms = Math.min(0, at - now);
  const [unit, size] = AGE_UNITS.find(([, s]) => -ms >= s) ?? AGE_UNITS[AGE_UNITS.length - 1]!;
  try {
    return new Intl.RelativeTimeFormat(loc, { numeric: 'auto' }).format(Math.round(ms / size), unit);
  } catch {
    return new Date(at).toLocaleString();
  }
}

/** A cached item's badge ("Cached · 3 hours ago"); undefined for others. */
export function cachedBadge(item: ReviewItemResult, now = Date.now()): { label: string; title?: string } | undefined {
  if (item.status !== 'cached') return undefined;
  if (!item.createdAt) return { label: t('ai.review.cached') };
  return {
    label: t('ai.review.cachedAge', { age: relativeAge(item.createdAt, now) }),
    title: t('ai.review.cachedAt', { date: new Date(item.createdAt).toLocaleString(locale) }),
  };
}

/** Which provider and model wrote an explanation ("OpenAI · gpt-4.1-mini"),
 * for every item with one (computed, joined or cached); undefined for others. */
export function reviewSource(item: ReviewItemResult): string | undefined {
  if (!item.summary) return undefined;
  return sourceLabel(item.provider, item.model) || undefined;
}

/** The provider and model of an explanation, beside its badge. */
export function ReviewSource({ item }: { item: ReviewItemResult }) {
  const source = reviewSource(item);
  if (!source) return null;
  return (
    <span className="ai-review-source muted ellipsis" title={t('ai.generatedBy', { source })}>
      {source}
    </span>
  );
}

/** Toolbar buttons mounted inside DiffPane's `.git-diff-bar`. */
export function DiffToolbarReview({ ctx }: { ctx: GitDiffReviewContext }) {
  const viewOnly = useStore((s) => s.viewOnly);
  const reviewTask = useAi((s) => s.status?.tasks.review);
  const bus = useBus(fileKey(ctx));
  const busy = useDiffReview(reviewKey(ctx)).fileBusy;

  const unavailable = ctx.binary ? 'binary' : ctx.tooLarge ? 'tooLarge' : bus?.unavailable;
  if (unavailable) {
    return (
      <span
        className="muted small ai-diff-unavail"
        title={t(unavailable === 'binary' ? 'ai.review.unavailableBinary' : 'ai.review.unavailableLarge')}
      >
        {t('ai.review.unavailable')}
      </span>
    );
  }
  if (!ctx.ready) return null;

  const ready = reviewTask?.ready ?? false;
  const setup = !busy && !ready && fixedInSettings(reviewTask?.reason ?? 'not_configured');
  const disabled = !setup && (!bus || bus.hunkCount === 0 || (!busy && !ready));
  const title = busy ? t('ai.cancel') : !ready ? notReadyTitle('review', reviewTask?.reason) : t('ai.review.fileHint');
  const cached = bus?.cacheCount ?? 0;
  const cacheTitle =
    cached === 0 ? t('ai.review.cacheNone') : t(viewOnly ? 'ai.review.cacheCountViewHint' : 'ai.review.cacheCountHint', { n: cached });

  return (
    <>
      <button
        type="button"
        className={`btn sm ai-diff-review-btn${busy ? ' is-loading' : ''}`}
        disabled={disabled && !busy}
        title={title}
        aria-label={title}
        onClick={() => (setup ? openTaskSettings('review') : busy ? cancelDiffReview(reviewKey(ctx)) : bus?.reviewFile())}
      >
        {busy ? <Square size={11} /> : <Sparkles size={12} />}
        <span>{t(busy ? 'ai.cancel' : 'ai.review.file')}</span>
      </button>
      {bus && (
        <button
          type="button"
          className={`btn sm ai-review-cache-btn${cached > 0 ? ' has-cache' : ''}`}
          disabled={cached === 0 || viewOnly}
          title={cacheTitle}
          aria-label={cacheTitle}
          onClick={() =>
            // The explanations cost model calls to get back: asked first.
            void confirmDialog({
              title: t('ai.review.clearFileTitle'),
              message: t('ai.review.clearFileBody', { n: cached }),
              confirm: t('ai.review.clearConfirm'),
              danger: true,
            }).then((ok) => {
              if (ok) bus.clearFile();
            })
          }
        >
          <Database size={12} />
          <span>{t('ai.review.cacheCount', { n: cached })}</span>
          {cached > 0 && !viewOnly && <X size={11} className="ai-review-cache-x" />}
        </button>
      )}
    </>
  );
}

interface ReviewCardProps {
  hunk: ReviewHunk;
  item: ReviewItemResult;
  viewOnly: boolean;
  inline: boolean;
  cardRef?: (el: HTMLDivElement | null) => void;
  onJump: () => void;
  onRegenerate: () => void;
  onClose: () => void;
}

function ReviewCard({ hunk, item, viewOnly, inline, cardRef, onJump, onRegenerate, onClose }: ReviewCardProps) {
  const badge = cachedBadge(item);
  return (
    <div
      ref={cardRef}
      className={inline ? 'ai-viewzone-card' : 'ai-review-card'}
      data-hunk-key={hunkKey(hunk.hunkId, hunk.contentHash)}
      {...selectScope}
    >
      <div className="ai-review-card-head small">
        <button type="button" className="link" onClick={onJump}>
          @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
        </button>
        {badge && (
          <Badge tone="success" className="ai-review-cached" title={badge.title}>
            {badge.label}
          </Badge>
        )}
        <ReviewSource item={item} />
        <span className="spacer" />
        <CopyButton text={item.summary ?? ''} />
        {!viewOnly && (
          <button
            type="button"
            className="icon"
            title={t('ai.review.regenerateHunk')}
            aria-label={t('ai.review.regenerateHunk')}
            onClick={onRegenerate}
          >
            <RefreshCw size={12} />
          </button>
        )}
        <button type="button" className="icon" title={t('ai.close')} aria-label={t('ai.close')} onClick={onClose}>
          <X size={12} />
        </button>
      </div>
      {item.summary && (
        <div className="ai-review-card-body small">
          <Markdown text={item.summary} variant="compact" />
        </div>
      )}
    </div>
  );
}

/** A view zone's bounds: the card scrolls inside beyond the maximum. */
export const ZONE_MIN_PX = 72;
export const ZONE_MAX_PX = 320;
/** `.ai-viewzone-host`'s vertical and horizontal padding around its card (ai.css). */
const ZONE_PAD_PX = 10;
const ZONE_HPAD_PX = 20;

const clampZone = (px: number) => Math.min(ZONE_MAX_PX, Math.max(ZONE_MIN_PX, Math.round(px)));

/** A first guess of a card's zone height from its text, until the card is measured. */
export function estimateZoneHeight(summary: string | undefined): number {
  const lines = Math.ceil((summary?.length ?? 80) / 72) + 1;
  return clampZone(lines * 19 + 44);
}

/** Whether a wheel over `target` scrolls an element between it and `root`
 * (the card, a code block): then the editor must not take it. */
export function canScrollWithin(target: Element | null, root: Element, dx: number, dy: number): boolean {
  for (let el: Element | null = target; el; el = el.parentElement) {
    if (el instanceof HTMLElement) {
      const st = getComputedStyle(el);
      if (dy !== 0 && /auto|scroll/.test(st.overflowY) && el.scrollHeight > el.clientHeight + 1) {
        if (dy > 0 ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : el.scrollTop > 0) return true;
      }
      if (dx !== 0 && /auto|scroll/.test(st.overflowX) && el.scrollWidth > el.clientWidth + 1) {
        if (dx > 0 ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1 : el.scrollLeft > 0) return true;
      }
    }
    if (el === root) break;
  }
  return false;
}

/** Zones at one line go in ordinal order: a hunk's header above the diff
 * editor's own (the inline diff's deleted lines, the side-by-side spacer of
 * a deletion, ordinal 10000), its card below them. */
export const HEADER_ORDINAL = 0;
export const CARD_ORDINAL = 20_000;

/** The line a hunk's header follows: the one above its first added line,
 * or the line its deletion follows (0: the top of the file). */
export function headerAfterLine(h: Pick<ReviewHunk, 'newStart' | 'newLines'>): number {
  return Math.max(0, h.newLines > 0 ? h.newStart - 1 : h.newStart);
}

/** What ReviewZones needs of the modified editor. */
export interface ZoneEditor {
  changeViewZones(cb: (acc: MonacoNs.editor.IViewZoneChangeAccessor) => void): void;
}

export interface ZoneEntry {
  key: string;
  /** The modified editor's line the card follows. */
  afterLine: number;
  /** Height until the card is measured (px). */
  estimate: number;
}

interface Zone {
  id: string;
  spec: MonacoNs.editor.IViewZone;
  domNode: HTMLDivElement;
  card?: HTMLElement;
  offWheel?: () => void;
}

/** The review cards' view zones in one editor, keyed by hunk key: sync adds,
 * moves and removes only what changed, so open cards neither jump nor
 * flicker when another opens or the diff updates. A zone is as high as its
 * card (observed: Markdown that renders late, a narrower editor), within
 * ZONE_MIN_PX..ZONE_MAX_PX, and `heights` keeps what was measured for a
 * zone shown again. */
export class ReviewZones {
  private readonly zones = new Map<string, Zone>();
  private readonly refs = new Map<string, (el: HTMLElement | null) => void>();
  private readonly observer?: ResizeObserver;
  private cardMax?: string;
  private disposed = false;

  constructor(
    private readonly editor: ZoneEditor,
    private readonly heights: Map<string, number> = new Map(),
  ) {
    if (typeof ResizeObserver !== 'undefined') this.observer = new ResizeObserver((entries) => this.measured(entries));
  }

  /** Gives exactly `entries` a zone; whether zones were added or removed. */
  sync(entries: readonly ZoneEntry[]): boolean {
    if (this.disposed) return false;
    const want = new Map(entries.map((e) => [e.key, e]));
    const removed = [...this.zones.keys()].filter((k) => !want.has(k));
    const added = entries.filter((e) => !this.zones.has(e.key));
    const moved = entries.filter((e) => {
      const z = this.zones.get(e.key);
      return z && z.spec.afterLineNumber !== e.afterLine;
    });
    if (removed.length === 0 && added.length === 0 && moved.length === 0) return false;
    this.editor.changeViewZones((acc) => {
      for (const k of removed) {
        const z = this.zones.get(k)!;
        acc.removeZone(z.id);
        this.release(z);
        this.zones.delete(k);
        this.refs.delete(k);
      }
      for (const e of moved) {
        const z = this.zones.get(e.key)!;
        z.spec.afterLineNumber = e.afterLine;
        acc.layoutZone(z.id);
      }
      for (const e of added) {
        const domNode = document.createElement('div');
        domNode.className = 'ai-viewzone-host';
        domNode.dataset.hunkKey = e.key;
        if (this.cardMax) domNode.style.setProperty('--ai-zone-card-max', this.cardMax);
        const spec: MonacoNs.editor.IViewZone = {
          afterLineNumber: e.afterLine,
          // Below the diff editor's own zones at the line (a deletion's lines).
          ordinal: CARD_ORDINAL,
          heightInPx: this.heights.get(e.key) ?? clampZone(e.estimate),
          domNode,
          // The editor leaves the card's clicks and text selection to the page.
          suppressMouseDown: false,
        };
        this.zones.set(e.key, { id: acc.addZone(spec), spec, domNode });
      }
    });
    return removed.length > 0 || added.length > 0;
  }

  /** The zones' nodes the cards render into, in the order they were added. */
  nodes(): Array<{ key: string; domNode: HTMLDivElement }> {
    return [...this.zones].map(([key, z]) => ({ key, domNode: z.domNode }));
  }

  /** The zone's height (px), as last laid out. */
  height(key: string): number | undefined {
    return this.zones.get(key)?.spec.heightInPx;
  }

  /** A stable ref callback for the card rendered in a zone. */
  cardRef(key: string): (el: HTMLElement | null) => void {
    let ref = this.refs.get(key);
    if (!ref) {
      ref = (el) => this.attach(key, el);
      this.refs.set(key, ref);
    }
    return ref;
  }

  /** The editor's visible content width (px): Monaco makes zones as wide as
   * its longest line, the cards wrap within what is seen. */
  setWidth(px: number): void {
    const max = `${Math.max(160, Math.floor(px) - ZONE_HPAD_PX)}px`;
    if (this.disposed || max === this.cardMax) return;
    this.cardMax = max;
    for (const z of this.zones.values()) z.domNode.style.setProperty('--ai-zone-card-max', max);
  }

  /** Lays every zone out again (the diff's inline/fold options changed). */
  relayout(): void {
    if (this.disposed || this.zones.size === 0) return;
    this.editor.changeViewZones((acc) => {
      for (const z of this.zones.values()) acc.layoutZone(z.id);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.observer?.disconnect();
    const all = [...this.zones.values()];
    this.zones.clear();
    this.refs.clear();
    for (const z of all) this.release(z);
    if (all.length > 0) {
      this.editor.changeViewZones((acc) => {
        for (const z of all) acc.removeZone(z.id);
      });
    }
  }

  private attach(key: string, el: HTMLElement | null): void {
    const z = this.zones.get(key);
    if (!z || z.card === el) return;
    if (z.card) this.release(z);
    if (!el || this.disposed) return;
    z.card = el;
    this.observer?.observe(el);
    const onWheel = (e: WheelEvent) => {
      if (canScrollWithin(e.target as Element | null, el, e.deltaX, e.deltaY)) e.stopPropagation();
    };
    el.addEventListener('wheel', onWheel, { passive: true });
    z.offWheel = () => el.removeEventListener('wheel', onWheel);
    this.layout([z]);
  }

  private release(z: Zone): void {
    if (z.card) this.observer?.unobserve(z.card);
    z.offWheel?.();
    z.card = undefined;
    z.offWheel = undefined;
  }

  private measured(entries: readonly ResizeObserverEntry[]): void {
    const targets = new Set(entries.map((e) => e.target));
    this.layout([...this.zones.values()].filter((z) => z.card && targets.has(z.card)));
  }

  /** Fits the zones to their cards' heights. */
  private layout(list: readonly Zone[]): void {
    if (this.disposed) return;
    const changed: Zone[] = [];
    for (const z of list) {
      const h = z.card?.offsetHeight ?? 0;
      // Not laid out (a folded region, not yet shown): keep the height.
      if (h <= 0) continue;
      const px = clampZone(h + ZONE_PAD_PX);
      const key = z.domNode.dataset.hunkKey!;
      this.heights.set(key, px);
      if (z.spec.heightInPx === px) continue;
      z.spec.heightInPx = px;
      changed.push(z);
    }
    if (changed.length === 0) return;
    this.editor.changeViewZones((acc) => {
      for (const z of changed) acc.layoutZone(z.id);
    });
  }
}

export interface HeaderEntry {
  key: string;
  /** The modified editor's line the header follows (headerAfterLine). */
  afterLine: number;
}

/** What a hunk's chip shows. */
export interface ChipState {
  text: string;
  className: string;
  disabled: boolean;
}

/** The hunks' header rows in one editor, keyed by hunk key: a view zone of
 * one row above each hunk holding its chip, so the chip has a row of its
 * own and never covers code (a content widget floats over the text). sync
 * adds, moves and removes only what changed, and update changes the chips
 * in place, so reviews that run neither re-create nor flicker them. */
export class HunkHeaders {
  private readonly zones = new Map<string, { id: string; spec: MonacoNs.editor.IViewZone; chip: HTMLButtonElement }>();
  private height = 0;
  private disposed = false;

  constructor(
    private readonly editor: ZoneEditor,
    private readonly onChip: (key: string) => void,
  ) {}

  /** Gives exactly `entries` a header of heightInPx. */
  sync(entries: readonly HeaderEntry[], heightInPx: number): void {
    if (this.disposed) return;
    const want = new Map(entries.map((e) => [e.key, e]));
    const removed = [...this.zones.keys()].filter((k) => !want.has(k));
    const added = entries.filter((e) => !this.zones.has(e.key));
    const resized = heightInPx !== this.height;
    this.height = heightInPx;
    const moved = entries.filter((e) => {
      const z = this.zones.get(e.key);
      return z && (z.spec.afterLineNumber !== e.afterLine || resized);
    });
    if (removed.length === 0 && added.length === 0 && moved.length === 0) return;
    this.editor.changeViewZones((acc) => {
      for (const k of removed) {
        acc.removeZone(this.zones.get(k)!.id);
        this.zones.delete(k);
      }
      for (const e of moved) {
        const z = this.zones.get(e.key)!;
        z.spec.afterLineNumber = e.afterLine;
        z.spec.heightInPx = heightInPx;
        acc.layoutZone(z.id);
      }
      for (const e of added) {
        // Monaco sets the zone's node's display (and size): the row inside lays the chip out.
        const domNode = document.createElement('div');
        domNode.className = 'ai-hunk-head';
        domNode.dataset.hunkKey = e.key;
        const row = document.createElement('div');
        row.className = 'ai-hunk-row';
        domNode.appendChild(row);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'ai-hunk-chip';
        chip.onclick = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this.onChip(e.key);
        };
        row.appendChild(chip);
        const spec: MonacoNs.editor.IViewZone = {
          afterLineNumber: e.afterLine,
          ordinal: HEADER_ORDINAL,
          heightInPx,
          domNode,
          // The editor leaves the row's clicks to the page (true would have it
          // take the mouse down: focus, place the cursor and capture the
          // pointer, so that the chip never got its click).
          suppressMouseDown: false,
        };
        this.zones.set(e.key, { id: acc.addZone(spec), spec, chip });
      }
    });
  }

  /** Shows state on the chip of key. */
  update(key: string, state: ChipState): void {
    const chip = this.zones.get(key)?.chip;
    if (!chip) return;
    if (chip.textContent !== state.text) chip.textContent = state.text;
    if (chip.className !== state.className) chip.className = state.className;
    chip.disabled = state.disabled;
  }

  /** The chip of key (tests, focus). */
  chip(key: string): HTMLButtonElement | undefined {
    return this.zones.get(key)?.chip;
  }

  /** Lays every header out again (the diff's inline/fold options changed). */
  relayout(): void {
    if (this.disposed || this.zones.size === 0) return;
    this.editor.changeViewZones((acc) => {
      for (const z of this.zones.values()) acc.layoutZone(z.id);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const all = [...this.zones.values()];
    this.zones.clear();
    if (all.length > 0) {
      this.editor.changeViewZones((acc) => {
        for (const z of all) acc.removeZone(z.id);
      });
    }
  }
}

/** The height of a hunk's header row: a line of the editor's, a little more
 * for the chip's border. */
export const headerHeight = (lineHeight: number | undefined) => Math.max(22, Math.round((lineHeight || 18) + 4));

/** Overlay + Monaco inline hunk controls/zones mounted beside DiffPane's editor. */
export function DiffHunkOverlay({ ctx }: { ctx: GitDiffReviewContext }) {
  const viewOnly = useStore((s) => s.viewOnly);
  const reviewTask = useAi((s) => s.status?.tasks.review);
  const gitAiHooks = useService(GitAiHooksService);
  const pendingJump = useSyncExternalStore(
    useCallback((onChange) => gitAiHooks?.useHooks.subscribe(onChange) ?? (() => {}), [gitAiHooks]),
    () => gitAiHooks?.useHooks.getState().pendingJump,
    () => undefined,
  );
  const key = fileKey(ctx);
  // The diff's reviews (diffReviews.ts): they outlive this component and
  // show in every pane of the diff.
  const rkey = reviewKey(ctx);
  const state = useDiffReview(rkey);
  const cacheRev = useAi((s) => s.cacheRev);
  const prevCacheRevRef = useRef(cacheRev);
  const expanded = state.expanded;
  const lang = locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';

  const [hunks, setHunks] = useState<ReviewHunk[]>([]);
  // The hub's cached explanations of this file (undefined: not known), read
  // again after each review and clear (cacheTick).
  const [cacheCount, setCacheCount] = useState<number>();
  const [cacheTick, setCacheTick] = useState(0);
  const refreshCacheCount = useCallback(() => setCacheTick((n) => n + 1), []);

  const keyRef = useRef(key);
  keyRef.current = key;
  const hunksRef = useRef<ReviewHunk[]>([]);
  hunksRef.current = hunks;
  // Measured zone heights by hunk key, kept across re-renders and zone re-creation.
  const zoneHeights = useRef(new Map<string, number>());

  const setExpanded = useCallback(
    (fn: (prev: ReadonlySet<string>) => ReadonlySet<string>) => updateDiffReview(rkey, (s) => ({ ...s, expanded: fn(s.expanded) })),
    [rkey],
  );

  // The pane shows this diff: its reviews are kept while it does.
  useEffect(() => watchDiffReview(rkey), [rkey]);

  // A reused DiffPane switched files or modes: what this pane holds of the
  // previous one goes (its reviews go on, diffReviews.ts).
  useEffect(() => {
    setHunks([]);
    setCacheCount(undefined);
    zoneHeights.current.clear();
  }, [key]);

  // Classify editor texts synchronously before running extractReviewHunks or
  // fetching cache counts so binary/oversized/minified files never touch Myers
  // or trigger wasted requests.
  const textState = useMemo((): { kind: 'ok'; origVal: string; modVal: string } | { kind: 'binary' | 'tooLarge' } | { kind: 'none' } => {
    if (!ctx.ready || !ctx.editor) return { kind: 'none' };
    if (ctx.binary) return { kind: 'binary' };
    if (ctx.tooLarge) return { kind: 'tooLarge' };
    const origModel = ctx.editor.getOriginalEditor().getModel();
    const modModel = ctx.editor.getModifiedEditor().getModel();
    // Fast O(1) length guard before materializing huge Monaco model strings.
    const origLen = origModel?.getValueLength?.() ?? ctx.leftText.length;
    const modLen = modModel?.getValueLength?.() ?? ctx.rightText.length;
    if (origLen > MAX_DIFF_BYTES || modLen > MAX_DIFF_BYTES) return { kind: 'tooLarge' };
    const origVal = origModel?.getValue() ?? ctx.leftText;
    const modVal = modModel?.getValue() ?? ctx.rightText;
    const kind = classifyReviewTexts(origVal, modVal);
    if (kind !== 'ok') return { kind };
    return { kind: 'ok', origVal, modVal };
  }, [ctx.ready, ctx.binary, ctx.tooLarge, ctx.editor, ctx.leftText, ctx.rightText, ctx.diffVersion]);

  const unavailable = textState.kind === 'binary' || textState.kind === 'tooLarge' ? textState.kind : undefined;

  // Extract hunks from the editor's two models (what it shows, unsaved edits
  // included) whenever the diff updates: the same algorithm as batch review.
  useEffect(() => {
    if (textState.kind !== 'ok') {
      setHunks([]);
      return;
    }
    let cancelled = false;
    void extractReviewHunks({ path: ctx.path, leftText: textState.origVal, rightText: textState.modVal }).then((list) => {
      if (cancelled) return;
      setHunks(list);
      // Drop any cached/expanded entries whose (hunkId, contentHash) no longer matches current snapshot.
      const valid = new Set(list.map((h) => hunkKey(h.hunkId, h.contentHash)));
      const s = diffReview(rkey);
      const stale = Object.keys(s.items).some((k) => !valid.has(k)) || [...s.expanded].some((k) => !valid.has(k));
      if (!stale) return;
      updateDiffReview(rkey, (prev) => ({
        ...prev,
        items: Object.fromEntries(Object.entries(prev.items).filter(([k]) => valid.has(k))),
        expanded: new Set([...prev.expanded].filter((k) => valid.has(k))),
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [rkey, ctx.path, textState]);

  // The hunk set's identity: a diff update that keeps every hunk asks nothing again.
  const hunkSig = useMemo(() => hunks.map((h) => hunkKey(h.hunkId, h.contentHash)).join('\n'), [hunks]);

  // Auto-hydrate cached explanations for current hunks (cacheOnly: true -> 0 LLM calls),
  // chunked within Hub protocol limits so large files (>64 hunks or >384 KiB) restore cleanly.
  useEffect(() => {
    if (!ctx.ready || !hunkSig || reviewTask?.reason === 'not_configured') return;
    const eligible = hunksRef.current.filter((h) => !h.tooLarge);
    if (eligible.length === 0) return;
    const reqKey = key;
    const ac = new AbortController();
    const chunks = chunkReviewFiles([{ path: ctx.path, mode: ctx.mode, rev: ctx.rev, rev2: ctx.rev2, hunks: eligible }]);
    void (async () => {
      try {
        const allItems: ReviewItemResult[] = [];
        for (const chunk of chunks) {
          if (ac.signal.aborted || keyRef.current !== reqKey) return;
          const res = await aiApi.runReview(
            {
              machine: ctx.machine,
              repo: ctx.repo,
              language: lang,
              scope: 'file',
              cacheOnly: true,
              files: chunk,
            },
            ac.signal,
          );
          allItems.push(...res.items);
        }
        if (ac.signal.aborted || keyRef.current !== reqKey) return;
        const cacheChanged = prevCacheRevRef.current !== cacheRev;
        prevCacheRevRef.current = cacheRev;
        const valid = new Set(hunksRef.current.map((h) => hunkKey(h.hunkId, h.contentHash)));
        const have = diffReview(rkey).items;
        const hits: Record<string, ReviewItemResult> = {};
        const stillCached = new Set<string>();
        for (const it of allItems) {
          const hk = hunkKey(it.hunkId, it.contentHash);
          if (it.status === 'cached' && it.summary && valid.has(hk)) {
            stillCached.add(hk);
            if (!have[hk]?.summary) hits[hk] = it;
          }
        }
        const evicted = cacheChanged
          ? Object.entries(have)
              .filter(([hk, it]) => it.status === 'cached' && !stillCached.has(hk))
              .map(([hk]) => hk)
          : [];
        if (Object.keys(hits).length > 0 || evicted.length > 0) {
          const evictedSet = new Set(evicted);
          updateDiffReview(rkey, (prev) => {
            const nextItems = { ...prev.items, ...hits };
            for (const hk of evictedSet) {
              if (nextItems[hk]?.status === 'cached') delete nextItems[hk];
            }
            const nextExpanded = new Set([...prev.expanded, ...Object.keys(hits)]);
            for (const hk of evictedSet) {
              if (!nextItems[hk]) nextExpanded.delete(hk);
            }
            return { ...prev, items: nextItems, expanded: nextExpanded };
          });
        }
      } catch (e) {
        if (ac.signal.aborted || keyRef.current !== reqKey) return;
        if (e instanceof AiError && (e.code === 'not_configured' || e.code === 'not_implemented' || e.code === 'plugin_disabled')) return;
        updateDiffReview(rkey, (prev) => ({ ...prev, error: aiErrorText(e) }));
      }
    })();
    return () => ac.abort();
  }, [
    key,
    rkey,
    ctx.ready,
    ctx.machine,
    ctx.repo,
    ctx.path,
    ctx.mode,
    ctx.rev,
    ctx.rev2,
    hunkSig,
    lang,
    reviewTask?.provider,
    reviewTask?.model,
    reviewTask?.reason,
    cacheRev,
  ]);

  // The hub's count of this file's cached explanations (every language, model
  // and earlier version), read again when a review wrote some (also one that
  // ended while the pane was not shown).
  useEffect(() => {
    if (!ctx.ready || ctx.binary || ctx.tooLarge || unavailable) return;
    const reqKey = key;
    const ac = new AbortController();
    aiApi
      .cacheFiles(ctx.machine, ctx.repo, [ctx.path], ac.signal)
      .then((res) => {
        if (ac.signal.aborted || keyRef.current !== reqKey) return;
        setCacheCount(res.files.find((f) => f.path === ctx.path)?.entries ?? 0);
      })
      .catch(() => {
        if (!ac.signal.aborted && keyRef.current === reqKey) setCacheCount(undefined);
      });
    return () => ac.abort();
  }, [key, ctx.ready, ctx.binary, ctx.tooLarge, unavailable, ctx.machine, ctx.repo, ctx.path, cacheTick, cacheRev, state.wrote]);

  // Jump to a clicked hunk opened from BatchReview and expand it if cached.
  useEffect(() => {
    if (!ctx.ready || !ctx.editor || hunks.length === 0) return;
    const jump = serviceRegistry.get(GitAiHooksService)?.consumeDiffJump({
      machine: ctx.machine,
      repo: ctx.repo,
      path: ctx.path,
      mode: ctx.mode,
      rev: ctx.rev,
      rev2: ctx.rev2,
    });
    if (!jump) return;
    const targetHunk =
      (jump.hunkId && jump.contentHash ? hunks.find((h) => h.hunkId === jump.hunkId && h.contentHash === jump.contentHash) : undefined) ??
      hunks.find((h) => h.startLine === jump.startLine);
    // The hunk's line as this diff has it (unsaved edits move it from where
    // the batch read it).
    ctx.editor.getModifiedEditor()?.revealLineInCenter?.(targetHunk?.startLine ?? jump.startLine);
    if (targetHunk) {
      const hk = hunkKey(targetHunk.hunkId, targetHunk.contentHash);
      setExpanded((prev) => new Set([...prev, hk]));
    }
  }, [ctx.ready, ctx.editor, ctx.machine, ctx.repo, ctx.path, ctx.mode, ctx.rev, ctx.rev2, hunks, pendingJump, setExpanded]);

  /** Explains hunks of this diff (diffReviews.ts: it goes on while the pane is away). */
  const runForHunks = useCallback(
    (targets: ReviewHunk[], scope: 'hunk' | 'file') =>
      startReview(rkey, {
        machine: ctx.machine,
        repo: ctx.repo,
        path: ctx.path,
        mode: ctx.mode,
        rev: ctx.rev,
        rev2: ctx.rev2,
        language: lang,
        scope,
        hunks: targets,
      }),
    [rkey, ctx.machine, ctx.repo, ctx.path, ctx.mode, ctx.rev, ctx.rev2, lang],
  );

  const clearHunk = useCallback(
    async (hunk: ReviewHunk, regenerate: boolean) => {
      const hk = hunkKey(hunk.hunkId, hunk.contentHash);
      if (!viewOnly) {
        try {
          await aiApi.clearCache({ scope: 'hunk', machine: ctx.machine, repo: ctx.repo, path: ctx.path, hunkDigest: hunk.contentHash });
          refreshCacheCount();
        } catch (e) {
          updateDiffReview(rkey, (prev) => ({ ...prev, error: aiErrorText(e) }));
          return;
        }
      }
      updateDiffReview(rkey, (prev) => {
        const items = { ...prev.items };
        delete items[hk];
        return { ...prev, items };
      });
      if (regenerate) void runForHunks([hunk], 'hunk');
    },
    [rkey, ctx.machine, ctx.repo, ctx.path, viewOnly, runForHunks, refreshCacheCount],
  );

  const reviewFile = useCallback(() => {
    const eligible = hunksRef.current.filter((h) => !h.tooLarge);
    if (eligible.length === 0) return;
    // Batch-review sends ONLY cache-missed eligible hunks.
    const have = diffReview(rkey).items;
    const missed = eligible.filter((h) => !have[hunkKey(h.hunkId, h.contentHash)]?.summary);
    if (missed.length === 0) {
      // All hunks are already cached: expand them so the action gives immediate feedback.
      setExpanded((prev) => new Set([...prev, ...eligible.map((h) => hunkKey(h.hunkId, h.contentHash))]));
      return;
    }
    void runForHunks(missed, 'file');
  }, [rkey, runForHunks, setExpanded]);

  const clearFile = useCallback(() => {
    if (viewOnly) return;
    const reqKey = keyRef.current;
    void aiApi
      .clearCache({ scope: 'file', machine: ctx.machine, repo: ctx.repo, path: ctx.path })
      .then((res) => {
        updateDiffReview(rkey, (prev) => ({ ...prev, items: {}, expanded: new Set(), error: undefined }));
        if (keyRef.current !== reqKey) return;
        setCacheCount(0);
        refreshCacheCount();
        useStore.getState().toast(t('ai.review.cacheCleared', { n: res.removed }));
      })
      .catch((e) => updateDiffReview(rkey, (prev) => ({ ...prev, error: aiErrorText(e) })));
  }, [rkey, ctx.machine, ctx.repo, ctx.path, viewOnly, refreshCacheCount]);

  // The file's cached explanations: the hub's count, at least those shown
  // here as stored (until the count is read again after a review).
  const storedHere = useMemo(
    () => Object.values(state.items).filter((it) => it.summary && (it.status === 'cached' || (!viewOnly && it.status === 'ok'))).length,
    [state.items, viewOnly],
  );
  const shownCacheCount = Math.max(cacheCount ?? 0, storedHere);

  // Publish bus handle for toolbar button.
  useEffect(() => {
    buses.set(key, {
      reviewFile,
      clearFile,
      cacheCount: shownCacheCount,
      hunkCount: hunks.filter((h) => !h.tooLarge).length,
      unavailable,
    });
    notifyBuses();
    return () => {
      buses.delete(key);
      notifyBuses();
    };
  }, [key, reviewFile, clearFile, shownCacheCount, hunks, unavailable]);

  const triggerHunkAction = useCallback(
    (h: ReviewHunk) => {
      const hk = hunkKey(h.hunkId, h.contentHash);
      const s = diffReview(rkey);
      if (h.tooLarge || s.loadingKeys.has(hk)) return;
      if (s.items[hk]?.summary) {
        setExpanded((prev) => {
          const next = new Set(prev);
          if (next.has(hk)) next.delete(hk);
          else next.add(hk);
          return next;
        });
      } else if (reviewTask?.ready) {
        void runForHunks([h], 'hunk');
      }
    },
    [rkey, reviewTask?.ready, runForHunks, setExpanded],
  );
  const triggerRef = useRef(triggerHunkAction);
  triggerRef.current = triggerHunkAction;

  const modEditor = ctx.editor?.getModifiedEditor?.();
  const supportsViewZones = typeof modEditor?.changeViewZones === 'function';

  // The hunks' header rows (their chips), one manager per modified editor
  // and file.
  const [headers, setHeaders] = useState<HunkHeaders>();
  useEffect(() => {
    if (!modEditor || !supportsViewZones || !ctx.ready) return;
    const hh = new HunkHeaders(modEditor, (hk) => {
      const h = hunksRef.current.find((x) => hunkKey(x.hunkId, x.contentHash) === hk);
      if (h) triggerRef.current(h);
    });
    setHeaders(hh);
    return () => {
      hh.dispose();
      setHeaders(undefined);
    };
  }, [modEditor, supportsViewZones, ctx.ready, key]);

  // A hunk has a header while the review can run or it has something to
  // show: where the purpose is not set up, a row of disabled chips over
  // every hunk would only take room (Review File offers to set it up).
  const reviewReady = reviewTask?.ready ?? false;
  const lineHeight =
    ctx.monaco && typeof modEditor?.getOption === 'function' ? modEditor.getOption(ctx.monaco.editor.EditorOption.lineHeight) : undefined;
  useEffect(() => {
    if (!headers) return;
    const shown = hunks.filter((h) => {
      const hk = hunkKey(h.hunkId, h.contentHash);
      return reviewReady || Boolean(state.items[hk]?.summary) || state.loadingKeys.has(hk);
    });
    headers.sync(
      shown.map((h) => ({ key: hunkKey(h.hunkId, h.contentHash), afterLine: headerAfterLine(h) })),
      headerHeight(lineHeight),
    );
    for (const h of shown) {
      const hk = hunkKey(h.hunkId, h.contentHash);
      const item = state.items[hk];
      const loading = state.loadingKeys.has(hk);
      headers.update(hk, {
        text: h.tooLarge
          ? t('ai.review.unavailable')
          : loading
            ? t('ai.running')
            : item?.summary
              ? t(expanded.has(hk) ? 'ai.review.hideHunk' : 'ai.review.showHunk')
              : t('ai.review.explainHunk'),
        className: `ai-hunk-chip${item?.summary ? ' has-summary' : ''}${loading ? ' is-loading' : ''}${h.tooLarge ? ' is-unavail' : ''}`,
        disabled: h.tooLarge || (!item?.summary && !loading && !reviewReady),
      });
    }
  }, [headers, hunks, state.items, state.loadingKeys, expanded, reviewReady, lineHeight]);

  // The diff's inline/fold options move lines: the headers are laid out again.
  useEffect(() => {
    headers?.relayout();
  }, [headers, ctx.inline, ctx.fold]);

  const openItems = useMemo(
    () =>
      hunks
        .filter((h) => {
          const hk = hunkKey(h.hunkId, h.contentHash);
          return expanded.has(hk) && Boolean(state.items[hk]?.summary);
        })
        .map((h) => {
          const hk = hunkKey(h.hunkId, h.contentHash);
          return { key: hk, hunk: h, item: state.items[hk]! };
        }),
    [hunks, expanded, state.items],
  );

  // The cards' view zones, one manager per modified editor and file.
  const [zones, setZones] = useState<ReviewZones>();
  const [zoneNodes, setZoneNodes] = useState<Array<{ key: string; domNode: HTMLDivElement }>>([]);
  useEffect(() => {
    if (!modEditor || !supportsViewZones || !ctx.ready) return;
    const z = new ReviewZones(modEditor, zoneHeights.current);
    setZones(z);
    return () => {
      z.dispose();
      setZones(undefined);
      setZoneNodes([]);
    };
  }, [modEditor, supportsViewZones, ctx.ready, key]);

  // Only what changed: opened cards get a zone, closed ones lose theirs, moved ones follow their hunk.
  useEffect(() => {
    if (!zones) return;
    const entries = openItems.map((o) => ({ key: o.key, afterLine: o.hunk.anchorLine, estimate: estimateZoneHeight(o.item.summary) }));
    if (zones.sync(entries)) setZoneNodes(zones.nodes());
  }, [zones, openItems]);

  // The diff's inline/fold options move lines: the zones are laid out again (kept, not re-created).
  useEffect(() => {
    zones?.relayout();
  }, [zones, ctx.inline, ctx.fold]);

  // Cards wrap within the editor's visible width, followed as the editor resizes.
  useEffect(() => {
    if (!zones || !modEditor || typeof modEditor.getLayoutInfo !== 'function') return;
    const fit = () => {
      const info = modEditor.getLayoutInfo();
      zones.setWidth(info.contentWidth - info.verticalScrollbarWidth);
    };
    fit();
    const sub = typeof modEditor.onDidLayoutChange === 'function' ? modEditor.onDidLayoutChange(fit) : undefined;
    return () => sub?.dispose();
  }, [zones, modEditor]);

  const renderCard = (hk: string, hunk: ReviewHunk, item: ReviewItemResult, inlineCard: boolean) => (
    <ReviewCard
      key={hk}
      hunk={hunk}
      item={item}
      viewOnly={viewOnly}
      inline={inlineCard}
      cardRef={inlineCard ? zones?.cardRef(hk) : undefined}
      onJump={() => ctx.editor?.getModifiedEditor().revealLineInCenter(hunk.startLine)}
      onRegenerate={() => void clearHunk(hunk, true)}
      onClose={() =>
        setExpanded((prev) => {
          const next = new Set(prev);
          next.delete(hk);
          return next;
        })
      }
    />
  );

  const openByKey = new Map(openItems.map((o) => [o.key, o]));
  const showFallbackTray = !supportsViewZones && openItems.length > 0;

  return (
    <>
      {zones &&
        zoneNodes.map((z) => {
          const o = openByKey.get(z.key);
          return o ? createPortal(renderCard(z.key, o.hunk, o.item, true), z.domNode, z.key) : null;
        })}
      {(state.error || showFallbackTray) && (
        <div className="ai-diff-review-tray" role="region" aria-label={t('ai.review.trayTitle')}>
          {state.error && (
            <div className="ai-commit-banner is-error small" role="alert">
              <span>{state.error}</span>
              <button
                type="button"
                className="icon"
                aria-label={t('ai.close')}
                onClick={() => updateDiffReview(rkey, (p) => ({ ...p, error: undefined }))}
              >
                <X size={12} />
              </button>
            </div>
          )}
          {showFallbackTray && openItems.map(({ key: hk, hunk, item }) => renderCard(hk, hunk, item, false))}
        </div>
      )}
    </>
  );
}
