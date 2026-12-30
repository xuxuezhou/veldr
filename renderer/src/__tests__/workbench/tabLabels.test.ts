// @vitest-environment jsdom
// The tab bar and All Tabs use the foreground program. The palette names
// a terminal by its workspace and the position or name of its tab.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { isItem } from '@workspace/ui/contextMenu';
import { key } from '@workspace/ui/testing';
import { useStore } from '../../state/store';
import { FakeHub, readyMachine, settle } from '../fakeTerms';
import { withTestRoot } from '../teardown';
import { hoverText } from '../hoverText';
import { Workspace } from '../../components/Workspace';
import { Palette } from '../../components/Palette';
import { actions, tabCaption, tabLabel, terminalPlace } from '../../actions';
import { allTabsMenu } from '../../commands/menus';
import * as L from '../../core/layout';

describe('tab labels', () => {
  let hub: FakeHub;
  afterEach(() => {
    useStore.getState().setRenaming(undefined);
    useStore.getState().setPalette(undefined);
  });
  const ui = withTestRoot();
  beforeEach(async () => {
    hub = new FakeHub();
    const tab = (t: string, name?: string) => ({ root: { terminal: t }, focused: t, ...(name ? { name } : {}) });
    hub.machine(
      'm',
      [
        FakeHub.term('t1', { title: 'yutong@nus-ws-1:~' }),
        FakeHub.term('t2', { title: 'yutong@nus-ws-1:~' }),
        FakeHub.term('t3', { title: '✳ Fix the tests', agent: 'claude', agent_status: 'blocked' }),
        FakeHub.term('t4', { title: 'htop' }),
      ],
      {
        version: 2,
        workspaces: [
          {
            id: 'wwwwwwww',
            name: '',
            cwd: '/home/u/src/website',
            tabs: [
              tab('t1'),
              tab('t2', 'server'),
              { root: { split: 'horizontal', ratio: 0.5, children: [{ terminal: 't3' }, { terminal: 't4' }] }, focused: 't3' },
            ],
            selected: 0,
          },
        ],
        selected: 0,
      },
    );
    await hub.mount(readyMachine('m', { label: 'nus-ws-1' }));
    await ui.renderAsync(createElement(Workspace));
  });

  const tabs = () => [...ui.host.querySelectorAll<HTMLElement>('.tab')];
  const shown = (tab: HTMLElement) => [...tab.querySelectorAll('.tab-num, .tab-label')].map((e) => e.textContent).join(' ');
  const mutate = (change: (layout: L.Layout) => L.Layout) =>
    act(async () => {
      hub.model.mutate('m', change);
      await settle();
    });

  it('keeps the bar and All Tabs in sync with previews, names and terminal titles', async () => {
    await mutate((l) => L.openPane(l, { preview: { id: 'p1', path: '/home/u/src/website/plot.png' } }));
    const names = tabs().map(shown);
    expect(names).toEqual(['yutong@nus-ws-1:~', 'server', '✳ Fix the tests', 'plot.png']);
    expect(
      allTabsMenu('m', 'wwwwwwww', 3)
        .filter(isItem)
        .slice(0, names.length)
        .map((i) => i.label),
    ).toEqual(names);
    expect(hoverText(tabs()[3])).toContain('Preview · ~/src/website/plot.png');
    expect(tabs()[0].querySelector('.tab-num')).toBeNull();
    expect(tabs()[1].querySelector('.tab-num')).toBeNull();
    expect(hoverText(tabs()[0])).toBe('yutong@nus-ws-1:~');
    expect(tabs()[0].getAttribute('aria-label')).toBe('Tab 1: yutong@nus-ws-1:~');
    expect(hoverText(tabs()[1])).toContain('server · yutong@nus-ws-1:~');
    // A tab of two panes: a split mark, the count in the tooltip.
    expect(tabs()[2].querySelector('.tab-split')).not.toBeNull();
    expect(hoverText(tabs()[2])).toContain('✳ Fix the tests · 2 panes');
    // The tab bar holds the tabs alone: the sidebar names the workspace.
    expect(ui.host.querySelector('.crumb')).toBeNull();
  });

  it('marks a pinned tab with a pin that a click does not unpin', async () => {
    await mutate((l) => L.pinTab(l, 'wwwwwwww', 1, true));
    const pin = ui.host.querySelector<HTMLElement>('.tab.pinned .tab-pin')!;
    expect(pin.tagName).toBe('SPAN');
    expect(ui.host.querySelector('.tab.pinned .tab-close')).toBeNull();
    await act(async () => pin.click());
    expect(hub.model.layout('m')!.workspaces[0].tabs[0].pinned).toBe(true);
  });

  it('shows a pane named by the user by its name alone, and the address while no terminal record is known', async () => {
    await act(async () => {
      hub.event('m', 'labels', 't1', { labels: { name: 'logs' } });
      await settle();
    });
    expect(shown(tabs()[0])).toBe('logs');
    expect(tabs()[0].querySelector('.tab-num')).toBeNull();
    // A terminal not known yet: its address.
    expect(tabCaption('m', { id: 'zz', root: { terminal: 'zz' }, focused: 'zz' }, 4)).toBe('zz');
  });

  async function edit(index: number, value?: string) {
    await act(async () => actions.startTabRename('m', 'wwwwwwww', index));
    const input = ui.host.querySelector<HTMLInputElement>('.tab input')!;
    const before = input.value;
    if (value !== undefined) input.value = value;
    return {
      before,
      input,
      async submit() {
        key('Enter', {}, input);
        await act(settle);
      },
    };
  }

  it('keeps the caption for an unchanged title and restores it when a name is cleared', async () => {
    const original = await edit(0);
    expect(original.before).toBe('yutong@nus-ws-1:~');
    await original.submit();
    expect(hub.layout('m')?.workspaces[0].tabs[0].name).toBeUndefined();
    const named = await edit(1, '');
    expect(named.before).toBe('server');
    await named.submit();
    expect(hub.layout('m')?.workspaces[0].tabs[1].name).toBeUndefined();
    await (await edit(0, 'docs')).submit();
    expect(tabs().map(shown)).toEqual(['docs', 'yutong@nus-ws-1:~', '✳ Fix the tests']);
  });

  it('keeps a draft on the original tab after a reorder and respects a concurrent rename', async () => {
    const original = await edit(1, 'build');
    await mutate((l) => L.moveTab(l, 'wwwwwwww', 1, 0));
    expect(tabs()[0].querySelector('input')).toBe(original.input);
    await original.submit();
    expect(tabs().map(shown)).toEqual(['build', 'yutong@nus-ws-1:~', '✳ Fix the tests']);
    const stale = await edit(1, 'overwrite');
    await mutate((l) => L.renameTab(l, 'wwwwwwww', 1, 'another window'));
    await stale.submit();
    expect(tabs()[1].textContent).toContain('another window');
  });

  it('names an agent in the palette by its workspace and tab', async () => {
    expect(terminalPlace('m', 't4')).toBe('website · 3');
    expect(terminalPlace('m', 't2')).toBe('website · server');
    expect(terminalPlace('m', 'gone')).toBe('');
    expect(tabLabel({ id: 'x', root: { terminal: 'x' }, focused: 'x' }, 4)).toBe('5');
    await ui.renderAsync(createElement(Palette));
    await act(async () => useStore.getState().setPalette('workspaces'));
    const labels = [...ui.host.querySelectorAll('.palette-item .ellipsis')].map((e) => e.textContent);
    expect(labels).toEqual(['website', 'claude · website · 3']);
  });

  it('suppresses the unread dot while the tab or its workspace is muted', async () => {
    const dot = () => tabs()[2].querySelector('.dot-blocked');
    expect(dot()).not.toBeNull();
    await mutate((l) => L.muteTab(l, 'wwwwwwww', 2, true));
    expect(dot()).toBeNull();
    expect(tabs()[2].querySelector('.tab-muted')).not.toBeNull();
    await mutate((l) => L.muteTab(l, 'wwwwwwww', 2, false));
    expect(dot()).not.toBeNull();
    await mutate((l) => L.muteWorkspace(l, 'wwwwwwww', true));
    expect(dot()).toBeNull();
    await mutate((l) => L.muteWorkspace(l, 'wwwwwwww', false));
    expect(dot()).not.toBeNull();
  });
});
