// @vitest-environment jsdom
//
// The tab bar (components/Workspace.tsx TabBar): one line by default, its
// tabs scrolling sideways (the wheel too) and the shown one scrolled into
// view, or wrapped onto more rows with layout.wrapTabs; New Tab after the tabs and All Tabs at its end, a list of
// every tab by the name its tab shows (and the empty area's items); the
// empty area's menu (New Tab, Undo Close, Close All Tabs, which leaves the
// pinned tabs); and, with several tabs selected together, the selection's
// bar in the place of what ends it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';

// The panes are not what this is about.
vi.mock('../../terminal/desktopView', () => ({ registerTerminalRenderer: () => () => {}, TerminalView: () => null }));
vi.mock('../../components/PaneHeader', () => ({ PaneHeader: () => null }));

import '../../commands/commands';
import { resetClosed } from '../../workbench/closedPanes';
import { closeMenu, isItem, useMenu, type MenuEntry, type MenuItem } from '@workspace/ui/contextMenu';
import { useDetachedTabs } from '../../workbench/detachedWindow';
import { t } from '../../i18n';
import { clearMulti, useMulti } from '../../workbench/multiSelect';
import { useStore } from '../../state/store';
import { useSettings } from '../../core/settings';
import type { MachineState } from '../../lib/machine';
import { Workspace } from '../../components/Workspace';
import * as L from '../../core/layout';
import { FakeHub, settle } from '../fakeTerms';

// Node's fs, without the page's types knowing of it.
const fsModule = 'node:fs';
const fs = (await import(/* @vite-ignore */ fsModule)) as { readFileSync(p: string, enc: 'utf8'): string };

const tab = (term: string, more: Partial<L.Tab> = {}): L.Tab => ({ id: term, root: { terminal: term }, focused: term, ...more });

let hub: FakeHub;
const ui = withTestRoot();

beforeEach(async () => {
  resetClosed();
  clearMulti();
  useDetachedTabs.setState({ records: {} });
  vi.stubGlobal('fetch', () => Promise.resolve(new Response('{}', { status: 200 })));
  hub = new FakeHub();
  hub.machine(
    'm',
    [
      FakeHub.term('t1', { cwd: '/home/u/src/website' }),
      FakeHub.term('t2', { cwd: '/home/u', argv: ['/usr/bin/htop'] }),
      FakeHub.term('t3', { cwd: '/home/u' }),
      FakeHub.term('t4', { cwd: '/home/u' }),
    ],
    {
      version: 2,
      workspaces: [
        {
          id: 'wwwwwwww',
          name: '',
          cwd: '/home/u',
          tabs: [tab('t1'), tab('t2'), tab('t3', { name: 'notes', pinned: true }), tab('t4', { name: 'logs' })],
          selected: 0,
        },
      ],
      selected: 0,
    },
  );
  hub.install();
  const s = useStore.getState();
  s.openSettings(false);
  s.setMachines([{ id: 'm', label: 'nus-ws-1', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
  s.selectMachine('m');
  hub.model.subscribe('m');
  await settle();

  await ui.renderAsync(createElement(Workspace));
});

afterEach(async () => {
  act(() => closeMenu(false));
  clearMulti();
  await ui.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const $ = <T extends Element = HTMLElement>(sel: string) => ui.host.querySelector<T>(sel);
const tabs = () => [...ui.host.querySelectorAll<HTMLElement>('.tabbar-tabs .tab')];
const menu = () => useMenu.getState().menu?.entries ?? [];
const labels = (entries: MenuEntry[]) => entries.map((e) => (isItem(e) ? e.label : '-'));
const item = (label: string) => menu().find((e): e is MenuItem => isItem(e) && e.label === label)!;

describe('the tab bar', () => {
  it('is one line by default: its tabs scroll sideways and do not wrap', () => {
    const css = fs.readFileSync('src/styles/workspace.css', 'utf8');
    const rule = (sel: string) => new RegExp(`(^|\\n)${sel.replace(/[.[\]]/g, '\\$&')} \\{[^}]*\\}`).exec(css)?.[0] ?? '';
    expect(rule('.tabbar')).toContain('height: var(--h-header)');
    // Only the kit's ui-flow wraps, which the strip has with layout.wrapTabs alone.
    expect(rule('.tabbar-tabs')).not.toContain('flex-wrap');
    expect($('.tabbar-tabs')!.classList.contains('ui-flow')).toBe(false);
    expect($('.tabbar')!.hasAttribute('data-wrap')).toBe(false);
    expect(rule('.tabbar-tabs')).toContain('overflow-x: auto');
    // The tablist holds the tabs alone and draws no box: they are the strip's items.
    expect(rule('.tabs-list')).toContain('display: contents');
    expect(rule('.tabs-list > .tab')).toContain('flex: 0 1 220px');
    expect([...$('[role="tablist"]')!.children].every((c) => c.getAttribute('role') === 'tab')).toBe(true);
    // One line: New Tab and All Tabs follow the strip, in sight while it scrolls.
    expect($('.tabbar-tabs + .tabbar-new [data-new-tab]')).not.toBeNull();
    expect($('.tabbar-end [data-all-tabs]')).not.toBeNull();
  });

  it('wraps its tabs onto more rows with layout.wrapTabs, the bar growing with them', async () => {
    const css = fs.readFileSync('src/styles/workspace.css', 'utf8');
    const rule = (sel: string) => new RegExp(`(^|\\n)${sel.replace(/[.[\]]/g, '\\$&')} \\{[^}]*\\}`).exec(css)?.[0] ?? '';
    await act(async () => useSettings.setState({ values: { 'layout.wrapTabs': { value: true, source: 'global' } } }));
    try {
      expect($('.tabbar')!.hasAttribute('data-wrap')).toBe(true);
      expect($('.tabbar-tabs')!.classList.contains('ui-flow')).toBe(true);
      expect(rule('.tabbar[data-wrap]')).toContain('height: auto');
      expect(rule('.tabbar[data-wrap] .tabbar-tabs')).toContain('height: auto');
      expect(rule('.tabbar[data-wrap] .tabbar-tabs')).toContain('overflow: visible');
      // New Tab follows the last tab, in the strip's last row; All Tabs stays at the bar's end.
      expect(tabs()).toHaveLength(4);
      expect($('.tabbar-tabs > [role="tablist"] + .tabbar-new [data-new-tab]')).not.toBeNull();
      expect($('.tabbar-tabs + .tabbar-new')).toBeNull();
      expect($('.tabbar-end [data-all-tabs]')).not.toBeNull();
    } finally {
      await act(async () => useSettings.setState({ values: {} }));
    }
    expect($('.tabbar-tabs')!.classList.contains('ui-flow')).toBe(false);
  });

  it('scrolls sideways with the wheel while its tabs do not fit, and leaves a modifier’s wheel alone', () => {
    const strip = $('.tabbar-tabs')!;
    vi.spyOn(strip, 'scrollWidth', 'get').mockReturnValue(900);
    vi.spyOn(strip, 'clientWidth', 'get').mockReturnValue(300);
    const wheel = (init: WheelEventInit) => {
      const e = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
      act(() => void strip.dispatchEvent(e));
      return e;
    };
    expect(wheel({ deltaY: 120 }).defaultPrevented).toBe(true);
    expect(strip.scrollLeft).toBe(120);
    // Lines count as 16 px.
    wheel({ deltaY: -3, deltaMode: 1 });
    expect(strip.scrollLeft).toBe(72);
    // ⌘/Ctrl or Alt: a swipe's or a zoom's.
    expect(wheel({ deltaY: 120, ctrlKey: true }).defaultPrevented).toBe(false);
    expect(strip.scrollLeft).toBe(72);
    // A sideways stroke is the browser's own.
    expect(wheel({ deltaX: 50, deltaY: 2 }).defaultPrevented).toBe(false);
  });

  it('scrolls the tab shown into view as it changes', async () => {
    const seen: string[] = [];
    // jsdom has no scrolling: what the bar asks for is recorded.
    Element.prototype.scrollIntoView = function (this: HTMLElement) {
      seen.push(this.dataset.nav ?? '');
    };
    try {
      await act(async () => {
        hub.model.mutate('m', (l) => L.selectTab(l, 'wwwwwwww', 3));
        await settle();
      });
      expect(seen.at(-1)).toBe('t4');
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('names a tab without a name by its focused pane’s title', () => {
    const shown = (el: HTMLElement) => [...el.querySelectorAll('.tab-num, .tab-label')].map((e) => e.textContent).join(' ');
    expect(tabs().map(shown)).toEqual(['zsh', 'htop', 'notes', 'logs']);
    // Its accessible name keeps its place, and says the title.
    expect(tabs()[0].getAttribute('aria-label')).toMatch(/^Tab 1: zsh/);
  });

  it('lists every tab in All Tabs by the name its tab shows, the one shown checked, then the empty area’s items', async () => {
    await act(async () => $('[data-all-tabs]')!.click());
    expect(labels(menu())).toEqual([
      'zsh',
      'htop',
      'notes',
      'logs',
      '-',
      t('command.tab.new'),
      t('command.pane.undoClose'),
      '-',
      t('menu.closeAllTabs'),
    ]);
    expect(item('zsh').icon).toBeTruthy();
    expect(item('logs').icon).toBeFalsy();
    await act(async () => item('logs').run!());
    await act(settle);
    expect(hub.model.layout('m')!.workspaces[0].selected).toBe(3);
  });

  it('offers New Tab, Undo Close and Close All Tabs on its empty area, which leaves the pinned tabs', async () => {
    const bar = $('.tabbar')!;
    await act(async () => bar.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 600, clientY: 10 })));
    expect(labels(menu())).toEqual([t('command.tab.new'), t('command.pane.undoClose'), '-', t('menu.closeAllTabs')]);
    // Nothing closed yet: Undo Close says why it cannot run.
    expect(item(t('command.pane.undoClose')).disabled).toBe(true);
    expect(item(t('command.pane.undoClose')).disabledReason).toBeTruthy();
    // It ends terminals: held, saying so.
    const closeAll = item(t('menu.closeAllTabs'));
    expect(closeAll.danger).toBe(true);
    expect(closeAll.hold).toContain('3');
    await act(async () => {
      closeAll.run!();
      await settle();
    });
    expect(hub.model.layout('m')!.workspaces[0].tabs.map((x) => x.name ?? x.focused)).toEqual(['notes']);
    // A tab's own right click is its menu, not the empty area's.
    act(() => closeMenu(false));
    await act(async () =>
      tabs()[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })),
    );
    expect(labels(menu())).not.toContain(t('menu.closeAllTabs'));
  });

  it('shows the bar of the tabs selected together in place of what ends it', async () => {
    const mod = { metaKey: true, ctrlKey: true };
    const pick = (el: HTMLElement) =>
      act(async () => void el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, ...mod })));
    await pick(tabs()[1]);
    // The tab shown and the one picked.
    expect(useMulti.getState().sel?.selection).toHaveLength(2);
    const bar = () => $('.tabbar-selection');
    expect(bar()).not.toBeNull();
    expect($('[data-new-tab]')).toBeNull();
    expect($('[data-all-tabs]')).toBeNull();
    expect(bar()!.textContent).toContain(t('ui.selection.count', { n: 2 }));
    // Its press is part of acting on the selection, which stays.
    await act(async () => bar()!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(useMulti.getState().sel?.selection).toHaveLength(2);
    // Close N Tabs ends terminals: held.
    const close = bar()!.querySelector<HTMLElement>('[data-close-tabs]')!;
    expect(close.textContent).toBe(t('menu.closeTabs', { n: 2 }));
    // Clear ends it: New Tab and All Tabs are back.
    await act(async () =>
      bar()!
        .querySelector<HTMLElement>(`[aria-label="${t('ui.selection.clear')}"]`)!
        .click(),
    );
    expect(bar()).toBeNull();
    expect($('[data-all-tabs]')).not.toBeNull();
  });

  it('closes the clicked tab by identity rather than stale index when tabs reorder before re-render', async () => {
    // Capture the rendered close button of t1 (index 0).
    const closeT1 = tabs()[0].querySelector<HTMLButtonElement>('.tab-close')!;
    // Reorder in the model and click before React commits the re-render: pinned t3 moves to index 0
    // and t4 to index 1, displacing t1 to index 2 and t2 to index 3.
    await act(async () => {
      hub.model.mutate('m', (l) => L.moveTab(l, 'wwwwwwww', 3, 0));
      expect(hub.model.layout('m')!.workspaces[0].tabs.map((x) => x.focused)).toEqual(['t3', 't4', 't1', 't2']);
      // Click t1's already-rendered close button: must close t1 (not pinned t3, which now sits at index 0).
      closeT1.click();
      await settle();
    });
    expect(hub.model.layout('m')!.workspaces[0].tabs.map((x) => x.focused)).toEqual(['t3', 't4', 't2']);

    // Now t2 is rendered at index 2 and t4 at index 1. Move t2 to index 1 (displacing t4 into index 2)
    // and middle-click t2's already-rendered tab element before React commits: must close t2, not t4.
    const tabT2 = tabs()[2];
    expect(tabT2.dataset.tabPane).toBe('t2');
    await act(async () => {
      hub.model.mutate('m', (l) => L.moveTab(l, 'wwwwwwww', 2, 1));
      expect(hub.model.layout('m')!.workspaces[0].tabs.map((x) => x.focused)).toEqual(['t3', 't2', 't4']);
      tabT2.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
      await settle();
    });
    expect(hub.model.layout('m')!.workspaces[0].tabs.map((x) => x.focused)).toEqual(['t3', 't4']);
  });
});
