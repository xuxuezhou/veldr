import { commandWindow, isDomElement } from '@workspace/ui/window';
// Switching the right sidebar's tools, the workspaces and the workspace's
// tabs with a swipe: with Cmd held (Alt on Windows and Linux, whose Ctrl
// with the wheel zooms), two fingers moved up or down on a trackpad, or the
// wheel turned, pick a tool of the sidebar in the rail's order, or, with the
// pointer over the left sidebar, a row of its: the agents its Agents section
// lists, above them the workspaces of its list, in its order; moved left or
// right, a tab of the bar: the workspace's tabs shown, then the settings
// tab while it is open, as tab.next counts them (commands.ts). A swipe keeps
// to the direction of its first event; which way it goes through the items
// is a setting of each direction (layout.swipeTools up and down,
// layout.swipeTabs left and right; swipeSign), since the same move of the
// fingers scrolls the other way on Windows than on macOS.
// swipeSteps.ts turns the events into steps either way, so the fingers may
// go back and forth while the key is held; the list stops at its ends. The
// pick shows at once, in a list beside the rail (components/PanelSwitcher.tsx)
// and on the rail, on the left sidebar's row with a note under the list
// (components/Sidebar.tsx), or on the tab bar with a note under it
// (Workspace.tsx), and is felt as a tick of the trackpad in the desktop app
// on macOS (DesktopShell.haptic). Nothing else changes until the key is seen
// released (a keyup, or a pointer move, a key or a wheel event without it;
// in the frames of the page's origin the keyboard is in, a VS Code pane's,
// the keys are followed as the page's, and the desktop app's shell passes on
// the key's release in a browser pane's webview): then the sidebar, the
// workspace or the tab is shown, or the agent's pane, which marks its turn
// read. When the page cannot see the release (the keyboard in a frame of
// another origin, or the page without it), IDLE_MS after the last swipe
// takes the pick too,
// and so does the window losing the focus, but an agent's: it waits for the
// release, or is dropped. Escape leaves all as it was. A hidden sidebar's
// first step opens it on the tool it showed last, as view.panel.next does.
// With panels placed at the bottom too, the rail has two groups: a swipe
// steps through the group of the panel shown last (the right sidebar's or
// the dock's, railPool.ts swipePlace), as the dock shows the one picked.
// What is left of a stroke after the pick (its momentum) scrolls nothing,
// and picks nothing while the key is held on; once the key was let go, a
// wheel event with it held again starts the next swipe at once.
// Anywhere in the main window but a VS Code pane, whose frame keeps its
// events; nothing while a dialog is open.
import { create } from 'zustand';
import { actions, attentionList, current, focusAttention } from '../actions';
import { isDetachedWindow, shownTabs } from '../workbench/detachedWindow';
import { keyContext } from './keymap';
import { isMac } from '@workspace/input/keys';
import { getPrefs, type SwipeDirection } from '../core/prefs';
import { host, hostCaps } from '../host';
import { dockPanel, railPool, sidebarPanel, swipePlace } from '../workbench/railPool';
import { panelPlace, useStore } from '../state/store';
import { STREAM_GAP_MS, STROKE_GAP_MS, SwipeSteps, type Step } from '@workspace/input/swipeSteps';

/** Without a swipe or a release seen for this long, the pick is taken. */
export const IDLE_MS = 1200;

/** What a swipe picks: a tool of the sidebar or, over the left sidebar, an
 * agent or a workspace of its (up and down), or a tab (left and right). */
export type SwipeTarget = 'panel' | 'workspace' | 'tab';

/** The swipe under way, as the UI shows it. */
export interface SwipePick {
  /** What it picks; undefined while no swipe is under way. */
  target?: SwipeTarget;
  /** The items in order, by id: tools, the left sidebar's agents
   * (agentKey) and workspaces (workspaceKey), or tabs by id. */
  ids: string[];
  /** The item picked. */
  index: number;
  /** Whether the pick is to be shown: the sidebar shows a tool, or a hidden
   * one's first step was made. */
  open: boolean;
}

export const useSwipe = create<SwipePick>(() => ({ ids: [], index: -1, open: false }));

/** The row a swipe through the left sidebar picked (swipe.ts), marked until
 * it is shown. */
export const useSidebarPick = () => useSwipe((s) => (s.target === 'workspace' && s.open ? s.ids[s.index] : undefined));

/** The settings tab's id among the tabs a swipe goes through, as the bar
 * names its row (Workspace.tsx); the bar's last while it is open. */
export const SETTINGS_TAB_ID = 'settings';

/** The items a swipe goes through, and how the one picked is shown. */
interface Target {
  /** The items, the one shown (-1: none, the swipe starts on `opens` and
   * opens it at its first step); undefined with nothing to pick from. */
  list(): { ids: string[]; shown: number; opens: number } | undefined;
  /** Shows the item id, when it is still there and not shown. */
  show(id: string): void;
}

/** A workspace's id among a swipe's items: its machine's and its own. */
export const workspaceKey = (m: string, ws: string): string => `${m}\n${ws}`;

/** An agent's id among a swipe's items: its machine's and its pane's (the
 * key of its attention item). */
export const agentKey = (m: string, pane: string): string => `agent\n${m}\n${pane}`;

/** The agent an item's id is, if it is one. */
export function agentOfKey(id: string | undefined): { m: string; pane: string } | undefined {
  const [kind, m, pane, ...rest] = id?.split('\n') ?? [];
  return kind === 'agent' && m && pane && !rest.length ? { m, pane } : undefined;
}

/** The rows of the left sidebar that a swipe goes through: the agents its
 * Agents section lists, then the workspaces its list shows (of machines
 * unfolded), in its order. */
const sidebarRows = (): HTMLElement[] =>
  typeof commandWindow()?.document === 'undefined'
    ? []
    : [
        ...commandWindow()?.document.querySelectorAll<HTMLElement>(
          '.sidebar .inbox-item[data-m][data-pane], .sidebar .ws-item[data-ws-id][data-m]',
        ),
      ];

const rowKey = (r: HTMLElement) => (r.dataset.pane ? agentKey(r.dataset.m!, r.dataset.pane) : workspaceKey(r.dataset.m!, r.dataset.wsId!));
const isWorkspaceRow = (r: HTMLElement) => r.dataset.wsId !== undefined;

const targets: Record<SwipeTarget, Target> = {
  panel: {
    list() {
      const place = swipePlace();
      const pool = railPool(place);
      if (!pool.length) return undefined;
      const ids = pool.map((p) => p.id);
      const s = useStore.getState();
      const [shown, opens] = place === 'bottom' ? [s.dock, dockPanel(pool)] : [s.panel, sidebarPanel(pool)];
      return { ids, shown: ids.indexOf(shown ?? ''), opens: ids.indexOf(opens ?? '') };
    },
    show(id) {
      const s = useStore.getState();
      const place = panelPlace(id, s.panelPlaces);
      // Shown where it is placed (setPanel): the sidebar or the dock; a swipe steps through the rail's groups only.
      if (place !== 'left' && id !== (place === 'bottom' ? s.dock : s.panel) && railPool(place).some((p) => p.id === id)) s.setPanel(id);
    },
  },
  workspace: {
    list() {
      const rows = sidebarRows();
      if (rows.length < 2) return undefined;
      return {
        ids: rows.map(rowKey),
        shown: rows.findIndex((r) => isWorkspaceRow(r) && r.classList.contains('selected')),
        opens: Math.max(0, rows.findIndex(isWorkspaceRow)),
      };
    },
    show(id) {
      const agent = agentOfKey(id);
      if (agent) {
        // Its pane gets the focus, which marks a finished turn read.
        const item = attentionList().find((i) => i.m === agent.m && i.terminal === agent.pane);
        if (item) focusAttention(item);
        return;
      }
      const [m, ws] = id.split('\n');
      const row = sidebarRows().find((r) => r.dataset.m === m && r.dataset.wsId === ws);
      if (row && !row.classList.contains('selected')) actions.selectWorkspace(m, ws);
    },
  },
  tab: {
    list() {
      const c = current();
      const tabs = c?.ws ? shownTabs(c.m, c.ws) : [];
      const settings = isDetachedWindow() ? undefined : useStore.getState().settingsTab;
      const ids = tabs.map(({ tb }) => tb.id);
      if (settings) ids.push(SETTINGS_TAB_ID);
      if (ids.length < 2) return undefined;
      const shown = settings?.active ? ids.length - 1 : tabs.findIndex(({ i }) => i === c?.tabIndex);
      return { ids, shown, opens: 0 };
    },
    show(id) {
      if (id === SETTINGS_TAB_ID) return useStore.getState().showSettingsTab(true);
      const c = current();
      const at = c?.ws ? shownTabs(c.m, c.ws).find(({ tb }) => tb.id === id) : undefined;
      // The layout's tab selected under the settings tab is shown again too.
      if (c?.ws && at && (at.i !== c.tabIndex || useStore.getState().settingsTab?.active)) actions.selectTab(c.m, c.ws.id, at.i);
    },
  },
};

/** 1 when scrolling down or right picks the next item, -1 when the one
 * before: the setting's direction, "auto" standard on macOS (mac) only. */
export function swipeSign(direction: SwipeDirection, mac = isMac): 1 | -1 {
  return (direction === 'auto' ? mac : direction === 'standard') ? 1 : -1;
}

const steps = new SwipeSteps();
/** The swipe's direction (swipeSign), read when it starts. */
let sign: 1 | -1 = 1;
/** Whether the pick moved from the item shown. */
let moved = false;
/** When the swipe last took a wheel event: the rest of its stroke is its own. */
let lastTaken = -Infinity;
/** Whether the key was seen up since the last swipe began: a wheel event
 * with it held again is then the next swipe, not the last one's momentum. */
let upSince = false;
let idle: ReturnType<typeof setTimeout> | undefined;
let held: ReturnType<typeof setTimeout> | undefined;

const active = () => useSwipe.getState().target !== undefined;

/** Whether the swipe under way picked an agent, which is gone to only once
 * the key is seen released. */
function agentPicked(): boolean {
  const { ids, index, open } = useSwipe.getState();
  return open && !!agentOfKey(ids[index]);
}

/** Where the keyboard is, as far as the page reaches: the windows of the
 * frames of its origin it is in (a VS Code pane's, and frames in that),
 * from the page's down, and whether the last of them has it (not a frame
 * of another origin, a plugin's content, or a browser pane's webview,
 * whose keys only the desktop app's shell sees: DesktopBrowser.onKeyUp). */
export function keyboardFrames(
  doc: Document | undefined = typeof commandWindow()?.document === 'undefined' ? undefined : commandWindow()?.document,
): {
  windows: Window[];
  reached: boolean;
} {
  const windows: Window[] = [];
  while (doc) {
    const el = doc.activeElement;
    const tag = el?.tagName;
    if (tag === 'WEBVIEW') return { windows, reached: hostCaps().browserKeyUp };
    if (tag === 'OBJECT' || tag === 'EMBED') return { windows, reached: false };
    if (tag !== 'IFRAME' && tag !== 'FRAME') return { windows, reached: true };
    let inner: Document | undefined;
    try {
      const w = (el as HTMLIFrameElement).contentWindow;
      // Another origin's document throws.
      inner = w?.document;
      if (w && inner) windows.push(w);
    } catch {
      inner = undefined;
    }
    if (!inner) return { windows, reached: false };
    doc = inner;
  }
  return { windows, reached: false };
}

/** Whether the swipe under way sees the key released (the page has the
 * focus, in itself or a frame it listens in), and how it stops listening
 * in the frames. */
let seen = true;
let unframe: Array<() => void> = [];

/** Listens in the frames the keyboard is in for the key's release and
 * Escape, as in the page, while a swipe is under way. */
function followFrames() {
  const { windows, reached } = keyboardFrames();
  seen = reached && typeof commandWindow()?.document !== 'undefined' && commandWindow()?.document.hasFocus();
  for (const w of windows) {
    try {
      w.addEventListener('keyup', onRelease, true);
      w.addEventListener('keydown', onKeyDown, true);
      unframe.push(() => {
        try {
          w.removeEventListener('keyup', onRelease, true);
          w.removeEventListener('keydown', onKeyDown, true);
        } catch {
          // The frame went.
        }
      });
    } catch {
      seen = false;
    }
  }
}

function unfollowFrames() {
  for (const off of unframe) off();
  unframe = [];
}

/** Escape drops the swipe under way, and goes no further. */
function onKeyDown(ev: KeyboardEvent) {
  if (!active() || ev.key !== 'Escape') return;
  ev.preventDefault();
  ev.stopPropagation();
  endSwipe(false);
}

/** The key released (keyup), or seen up with a move of the pointer. */
function onRelease(ev: KeyboardEvent | PointerEvent) {
  if (holds(ev)) return;
  upSince = true;
  if (active()) endSwipe(true);
}

type Modifiers = Pick<MouseEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>;

/** Whether ev's modifiers are the swipe's, and no others. */
function holds(ev: Modifiers): boolean {
  return isMac ? ev.metaKey && !ev.ctrlKey && !ev.altKey && !ev.shiftKey : ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey;
}

/** A wheel delta in CSS pixels. */
function px(delta: number, mode: number): number {
  if (mode === 1) return delta * 16;
  if (mode === 2) return delta * (typeof commandWindow() === 'undefined' ? 800 : commandWindow().innerHeight);
  return delta;
}

/** The delta of ev along the target's direction. */
const along = (target: SwipeTarget, ev: WheelEvent) => px(target === 'tab' ? ev.deltaX : ev.deltaY, ev.deltaMode);

/** What a swipe up or down picks where ev is: over the left sidebar its
 * workspaces, elsewhere the right sidebar's tools. */
const vertical = (ev: WheelEvent): SwipeTarget => (isDomElement(ev.target) && ev.target.closest('.sidebar') ? 'workspace' : 'panel');

/** Starts a swipe through target's items on the one shown; false with
 * nothing to pick from. */
function begin(target: SwipeTarget): boolean {
  const list = targets[target].list();
  if (!list) return false;
  moved = false;
  upSince = false;
  steps.reset();
  const p = getPrefs();
  const direction = target === 'tab' ? p.swipeTabs : p.swipeTools;
  // Tabs follow the fingers by default: moved right, the tab on the right.
  sign = swipeSign(target === 'tab' && direction === 'auto' ? 'reversed' : direction);
  const index = list.shown >= 0 ? list.shown : Math.max(0, list.opens);
  useSwipe.setState({ target, ids: list.ids, index, open: list.shown >= 0 });
  followFrames();
  return true;
}

/** Moves the pick one item along (a hidden sidebar's first step picks the
 * tool it would open on), with a tick. */
function step(dir: Step) {
  const { target, ids, index, open } = useSwipe.getState();
  if (!target || !dir) return;
  if (!open) useSwipe.setState({ open: true });
  else {
    const next = Math.min(Math.max(index + dir, 0), ids.length - 1);
    if (next === index) return;
    useSwipe.setState({ index: next });
  }
  moved = true;
  host().haptics.tick();
}

/** Ends the swipe under way: the pick is shown (take) or all stays as it was. */
export function endSwipe(take: boolean) {
  if (!active()) return;
  clearTimeout(idle);
  clearTimeout(held);
  unfollowFrames();
  if (take) step(steps.flush());
  const { target, ids, index, open } = useSwipe.getState();
  useSwipe.setState({ target: undefined, ids: [], index: -1, open: false });
  if (take && moved && open && target && ids[index]) targets[target].show(ids[index]);
}

/** Takes ev for the swipe: it goes no further. */
function take(ev: WheelEvent, now: number): true {
  ev.preventDefault();
  ev.stopPropagation();
  lastTaken = now;
  return true;
}

/** Takes a wheel event that is a swipe's (true: it is cancelled and goes no
 * further), moving the pick. */
export function onSwipeWheel(ev: WheelEvent, now = performance.now()): boolean {
  // The key released, seen with the wheel: the pick is taken.
  if (!holds(ev)) {
    upSince = true;
    if (active()) endSwipe(true);
  }
  if (!active()) {
    // The rest of the last stroke scrolls nothing, unless the key was let go
    // and is held again: a new swipe.
    if (now - lastTaken <= STROKE_GAP_MS && !(upSince && holds(ev))) return take(ev, now);
    if (!holds(ev) || keyContext() === 'dialog') return false;
    const dy = Math.abs(along('panel', ev));
    const dx = Math.abs(along('tab', ev));
    if (dx === dy || !begin(dy > dx ? vertical(ev) : 'tab')) return false;
  }
  take(ev, now);
  step(steps.feed(sign * along(useSwipe.getState().target!, ev), now, ev.deltaMode !== 0));
  clearTimeout(held);
  // A step held while the stroke slowed down is taken when no momentum follows.
  if (steps.holding) held = setTimeout(() => step(steps.flush()), STREAM_GAP_MS);
  clearTimeout(idle);
  idle = setTimeout(() => !seen && !agentPicked() && endSwipe(true), IDLE_MS);
  return true;
}

/** Follows the window's wheel events, before panes and editors get them,
 * and the keys and moves that end a swipe. */
export function followSwipe(): () => void {
  const onWheel = (ev: WheelEvent) => void onSwipeWheel(ev);
  // The window left with the key held: the pick is taken, an agent's dropped.
  const onBlur = () => endSwipe(!agentPicked());
  // The key released in a browser pane's webview (the desktop app's shell).
  const offShell = host().browser.onKeyUp((key) => {
    if (key !== (isMac ? 'Meta' : 'Alt')) return;
    upSince = true;
    if (active()) endSwipe(true);
  });
  commandWindow().addEventListener('wheel', onWheel, { capture: true, passive: false });
  commandWindow().addEventListener('keydown', onKeyDown, true);
  commandWindow().addEventListener('keyup', onRelease, true);
  commandWindow().addEventListener('pointermove', onRelease, { capture: true, passive: true });
  commandWindow().addEventListener('blur', onBlur);
  return () => {
    endSwipe(false);
    commandWindow().removeEventListener('wheel', onWheel, { capture: true });
    commandWindow().removeEventListener('keydown', onKeyDown, true);
    commandWindow().removeEventListener('keyup', onRelease, true);
    commandWindow().removeEventListener('pointermove', onRelease, { capture: true });
    commandWindow().removeEventListener('blur', onBlur);
    offShell?.();
  };
}

/** Forgets the swipe under way (tests). */
export function resetSwipe() {
  endSwipe(false);
  steps.reset();
  lastTaken = -Infinity;
  upSince = false;
}
