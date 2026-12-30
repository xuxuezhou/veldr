// @vitest-environment jsdom
//
// VS Code and previews as panes: where each entry point opens them and when
// it reuses one, the windows the page keeps for VS Code panes, the commands
// for a pane's window and where Send to Agent goes.

import { runMenuCommand, disabledCommands } from '../../../../renderer/src/shell/desktop';
import { resetClosed } from '../../../../renderer/src/workbench/closedPanes';
import { noteFocus, resetHistory } from '@host/paneHistory';
import { bridgeDownload } from '../bridgeHandlers';
import { vscodeManifest } from '../manifest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { useStore } from '../../../../renderer/src/state/store';
import type { MachineState } from '@host/machine';
import * as L from '@host/layout';
import { FakeHub, settle } from '@test/hub';
import { hoverText } from '@test/hover';
import { withTestRoot } from '@test/teardown';
import { Workspace } from '../../../../renderer/src/components/Workspace';
import { answerConfirm } from '@test/dialog';
import { machineControl } from '@host/machineControl';
import { actions } from '../../../../renderer/src/actions';
import {
  bindWindow,
  focusFrame,
  commitFrames,
  frameKey,
  markNativeLoaded,
  nativeViewFocused,
  nextFrames,
  reloadFrame,
  resetFrames,
  setFrameCrashed,
  setNativeFocused,
  setStopped,
  showSlot,
  useFrames,
  windowFocused,
  type Frame,
  type ShownView,
} from '../frames';
import { noteFocusedTerminal, sendTarget } from '../bridge';
import { withTransfers } from '@test/transfers';
import { openCode, openDiff, openGitGraph, reloadCode, stopCode } from '../actions';
import { PluginOverlays, adaptLegacyLeaf } from '../../../../renderer/src/plugin-host/registry';
import { PluginPane } from '@host/pluginPane';
import { flushNativeViews, resetNativeViews } from '@host/nativeViews';
import { storage } from '@workspace/client-core/brand';
import { registerPane } from '@workspace/terminal/panes';
import { t } from '@host/i18n';
import { commandDisabledReason, commandEnabled, commandLabel, keyHint, runCommand } from '../../../../renderer/src/commands/keymap';
import { pluginMenuEntries } from '@host/registry';
import { paneMenu, tabMenu } from '../../../../renderer/src/commands/menus';
import { isItem } from '@workspace/ui/contextMenu';
import { useKeys } from '../../../../renderer/src/commands/keybindings';
import { createPaneHeaderStore, PaneHeaderSlot } from '@workspace/ui';
import { CodeSlot, destroyLiveFrames } from '../CodeLayer';
import '../../../../renderer/src/commands/commands';
import { useSettings } from '@host/settings';
import { vscodePlugin } from '..';
import { createFakeDesktopHost } from '@test/desktop';
import { vscodeOn } from '@test/settings';
import { unloadedPlugin, withPlugins } from '@test/plugins';

// VS Code is a plugin, off by default: these tests have it on.
withPlugins([vscodePlugin]);
beforeEach(() => vscodeOn());

function machine(id: string, status = 'ready'): MachineState {
  return { id, label: id, kind: 'ssh', status, info: { home: '/home/u' } } as unknown as MachineState;
}

/** Machine a: workspace w1 (/home/u/w1) with a tab of a shell (in src) and
 * an agent; workspace w2 (/home/u/w2) with a tab of a shell. */
function setup(hub: FakeHub) {
  hub.machine(
    'a',
    [
      FakeHub.term('s1', { cwd: '/home/u/w1/src' }),
      FakeHub.term('g1', { cwd: '/home/u/w1', agent: 'claude', agent_status: 'idle' }),
      FakeHub.term('s2', { cwd: '/home/u/w2' }),
    ],
    {
      version: 2,
      workspaces: [
        {
          id: 'w1',
          name: '',
          cwd: '/home/u/w1',
          tabs: [{ root: { split: 'horizontal', ratio: 0.5, children: [{ terminal: 's1' }, { terminal: 'g1' }] }, focused: 's1' }],
          selected: 0,
        },
        { id: 'w2', name: '', cwd: '/home/u/w2', tabs: [{ root: { terminal: 's2' }, focused: 's2' }], selected: 0 },
      ],
      selected: 0,
    },
  );
}

let hub: FakeHub;
const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
const layout = () => hub.model.layout('a')!;
const tabs = (ws = 0) => layout().workspaces[ws].tabs;
const codeIn = (ws: number) => L.codeViews(layout().workspaces[ws]);

beforeEach(async () => {
  posts.length = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    posts.push({ url, body: init?.body ? JSON.parse(String(init.body)) : {} });
    return new Response(JSON.stringify({ ok: true, window: 'from-reply' }), { status: 200 });
  });
  resetFrames();
  hub = new FakeHub();
  setup(hub);
  hub.install();
  const s = useStore.getState();
  s.setMachines([machine('a'), machine('b')]);
  s.selectMachine('a');
  hub.model.subscribe('a');
  await settle();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('desktop commands on native panes', () => {
  const folder = '/home/u/w1/src';
  const view = { id: 'c1', folder };
  const close = () => vscodePlugin.hubEvents!['bridge.close']!({ m: 'a', window: 'w1', folders: [folder] });
  const hasPane = () => L.findLeaf(layout(), 'code:c1') !== null;
  function nativeFrame() {
    useFrames.setState({ frames: { 'a|c1': { m: 'a', ...view, load: 0 } } });
  }
  afterEach(() => {
    resetFrames();
    resetClosed();
    useStore.getState().openSettings(false);
  });

  it.each(['menu', 'extension'])('closes the native pane from the %s only when it has focus', async (source) => {
    hub.model.mutate('a', (l) => L.focusPane(L.splitPane(l, 'g1', 'vertical', { code: view }), 's1'));
    nativeFrame();
    close();
    await settle();
    expect(hasPane()).toBe(true);
    setNativeFocused('a|c1');
    if (source === 'menu') runMenuCommand('pane.close');
    else close();
    await settle();
    expect(hasPane()).toBe(false);
    expect(hub.calls.some((c) => c.method === 'terminal.kill')).toBe(false);
    setNativeFocused(undefined);
    runMenuCommand('app.settings');
    expect(useStore.getState().settingsTab?.active).toBe(true);
    expect(disabledCommands()).not.toContain('code.open');
  });

  it('leaves the only pane of a pinned tab open until unpinned', async () => {
    hub.model.mutate('a', (l) => L.pinTab(L.openPane(l, { code: view }, 'w1'), 'w1', 1, true));
    await settle();
    expect(layout().workspaces[0]).toMatchObject({ selected: 0, tabs: [{ pinned: true, focused: 'code:c1' }, {}] });
    nativeFrame();
    setNativeFocused('a|c1');
    close();
    await settle();
    expect(hasPane()).toBe(true);
    hub.model.mutate('a', (l) => L.pinTab(l, 'w1', 0, false));
    await settle();
    close();
    await settle();
    expect(hasPane()).toBe(false);
    expect(tabs()).toHaveLength(1);
  });

  it('gives the keyboard back from VS Code to its pane header, where code.open hides VS Code again', async () => {
    resetHistory();
    hub.model.mutate('a', (l) => L.focusPane(l, 's1'));
    noteFocus({ m: 'a', pane: 's1' });
    runMenuCommand('code.open');
    await vi.waitFor(() => expect(tabs()).toHaveLength(2));
    const key = codeIn(0)[0].key;
    const id = key.slice('code:'.length);
    noteFocus({ m: 'a', pane: key });
    resetFrames();
    useFrames.setState({ frames: { [`a|${id}`]: { m: 'a', id, folder: '/home/u/w1/src', load: 0 } } });
    const header = document.createElement('div');
    header.className = 'pane-header';
    header.tabIndex = 0;
    header.dataset.m = 'a';
    header.dataset.pane = key;
    document.body.append(header);
    try {
      // From a window whose pane does not have the keyboard: nothing.
      vscodePlugin.hubEvents!['bridge.leave']!({ m: 'a', window: 'w1', folders: ['/home/u/w1/src'] });
      expect(document.activeElement).not.toBe(header);
      setNativeFocused(`a|${id}`);
      // The palette takes precedence even before the native view loses focus.
      useStore.getState().setPalette('commands');
      try {
        expect(disabledCommands()).toContain('code.open');
        vscodePlugin.hubEvents!['bridge.leave']!({ m: 'a', window: 'w1', folders: ['/home/u/w1/src'] });
      } finally {
        useStore.getState().setPalette(undefined);
      }
      expect(document.activeElement).not.toBe(header);
      const before = JSON.stringify(layout());
      vscodePlugin.hubEvents!['bridge.leave']!({ m: 'a', window: 'w1', folders: ['/home/u/w1/src'] });
      expect(document.activeElement).toBe(header);
      // The pane had the focus already: the layout is as it was.
      await settle();
      expect(JSON.stringify(layout())).toBe(before);
      // There code.open shows the pane focused before VS Code.
      runMenuCommand('code.open');
      await vi.waitFor(() => expect(layout().workspaces[0].selected).toBe(0));
      expect(tabs()[0].focused).toBe('s1');
      runMenuCommand('code.open');
      await vi.waitFor(() => expect(layout().workspaces[0].selected).toBe(1));
      expect(codeIn(0).map((v) => [v.view.folder, v.tab])).toEqual([[folder, 1]]);
    } finally {
      header.remove();
      resetHistory();
    }
  });
});
describe('Open in VS Code', () => {
  const ui = withTestRoot();

  it('labels a VS Code tab by its folder and a mixed tab by its focused pane’s title', async () => {
    hub.model.mutate('a', (l) => L.splitPane(l, 's1', 'horizontal', { code: { id: 'split', folder: '/home/u' } }));
    await openCode('a', '/home/u/w1/src');
    await ui.renderAsync(createElement(Workspace));
    const [mixed, code] = ui.host.querySelectorAll<HTMLElement>('.tab');
    expect(code.querySelector('.tab-label')?.textContent).toBe('src');
    expect(code.querySelector('.code-icon')).not.toBeNull();
    expect(hoverText(code)).toContain('VS Code · ~/w1/src');
    expect(mixed.querySelector('.tab-num')).toBeNull();
    expect(mixed.querySelector('.tab-label')?.textContent).toBe('~');
    expect(mixed.querySelector('.code-icon')).toBeNull();
    expect(mixed.querySelector('.tab-split')).not.toBeNull();
  });

  it('contributes the file action for source files and opts into media only on request', () => {
    const labels = (path: string, includeMedia = false) =>
      pluginMenuEntries({ kind: 'file', m: 'a', path }, { includeMedia })
        .filter(isItem)
        .map((i) => i.label);
    expect(labels('/source.ts')).toEqual([t('code.openInCode')]);
    expect(pluginMenuEntries({ kind: 'file', m: 'a', path: '/root/a.txt' }, { labelStyle: 'named' })).toMatchObject([
      { label: t('code.openNamed', { name: 'a.txt' }) },
    ]);
    expect(labels('/image.png')).toEqual([]);
    expect(labels('/image.png', true)).toEqual([t('code.openInCode')]);
  });

  it('opens a new tab of the workspace, or selects the one it has for the folder', async () => {
    await openCode('a', '/home/u/w1/src/');
    expect(tabs().length).toBe(2);
    const [view] = codeIn(0);
    expect(view.view.folder).toBe('/home/u/w1/src');
    expect(tabs()[1]).toEqual({
      id: expect.any(String),
      root: { code: { id: view.view.id, folder: '/home/u/w1/src' } },
      focused: view.key,
    });
    expect(layout().workspaces[0].selected).toBe(1);
    // From the first tab again: the same folder selects that tab.
    hub.model.mutate('a', (l) => L.selectTab(l, 'w1', 0));
    await openCode('a', '/home/u/w1/src');
    expect(tabs().length).toBe(2);
    expect(layout().workspaces[0].selected).toBe(1);
    // Without a folder: the workspace's; another workspace has its own.
    await openCode('a');
    expect(codeIn(0).map((v) => v.view.folder)).toEqual(['/home/u/w1/src', '/home/u/w1']);
    hub.model.mutate('a', (l) => L.selectWorkspace(l, 'w2'));
    await openCode('a', '/home/u/w1');
    expect(codeIn(1).map((v) => v.view.folder)).toEqual(['/home/u/w1']);
    // Opening runs no command.
    expect(posts).toEqual([]);
  });
});

describe('changes and Git Graph', () => {
  it('open beside the pane, reusing the VS Code pane of that tab for the folder, and run there', async () => {
    await openDiff('a', '/home/u/w1', 's1');
    const tab = tabs()[0];
    const [view] = codeIn(0);
    expect(tab.root).toMatchObject({
      split: 'horizontal',
      children: [{ split: 'horizontal', children: [{ terminal: 's1' }, { code: { folder: '/home/u/w1' } }] }, { terminal: 'g1' }],
    });
    expect(tab.focused).toBe(view.key);
    // A new pane's window is the first of its folder to connect.
    expect(posts[0]).toEqual({ url: '/api/m/a/bridge', body: { cmd: 'openDiff', repo: '/home/u/w1', folder: '/home/u/w1', fresh: true } });
    // The reply named the window: the page keeps it for the pane.
    expect(useFrames.getState().windows[frameKey('a', view.view.id)]).toBeUndefined(); // no frame yet on this page
    useFrames.setState({ frames: { [frameKey('a', view.view.id)]: { m: 'a', id: view.view.id, folder: '/home/u/w1', load: 0 } } });
    bindWindow(frameKey('a', view.view.id), 'win-1');
    await openGitGraph('a', '/home/u/w1', 'g1');
    expect(codeIn(0)).toHaveLength(1);
    expect(posts[1].body).toEqual({ cmd: 'gitGraph', repo: '/home/u/w1', folder: '/home/u/w1', window: 'win-1' });
    // Another folder gets a pane of its own, beside the pane it came from.
    await openGitGraph('a', '/home/u/w1/src', 's1');
    expect(codeIn(0).map((v) => v.view.folder)).toEqual(['/home/u/w1/src', '/home/u/w1']);
  });

  it('wait for the window of a pane whose iframe the page has but does not know yet, then go by folder', async () => {
    vi.useFakeTimers();
    const view = { id: 'c1', folder: '/home/u/w1' };
    hub.model.mutate('a', (l) => L.splitPane(l, 's1', 'horizontal', { code: view }));
    useFrames.setState({ frames: { [frameKey('a', 'c1')]: { m: 'a', id: 'c1', folder: '/home/u/w1', load: 0 } } });
    const done = openDiff('a', '/home/u/w1', 's1');
    await vi.advanceTimersByTimeAsync(1600);
    await done;
    expect(posts[0].body).toEqual({ cmd: 'openDiff', repo: '/home/u/w1', folder: '/home/u/w1' });
  });
});

describe('a path from a terminal', () => {
  it('opens in a VS Code pane of the workspace, the one of the tab holding the file first, else beside the terminal', async () => {
    // None yet: beside the terminal, for its directory, which holds the file.
    await actions.openPath('a', '/home/u/w1/src/main.go', { line: 12, col: 3, from: 's1' });
    expect(codeIn(0).map((v) => v.view.folder)).toEqual(['/home/u/w1/src']);
    expect(posts[0].body).toEqual({
      cmd: 'openFile',
      path: '/home/u/w1/src/main.go',
      line: 12,
      col: 3,
      folder: '/home/u/w1/src',
      fresh: true,
    });
    // A file elsewhere in the project: the one pane of the workspace still takes it.
    await actions.openPath('a', '/home/u/w1/README.md', { from: 'g1' });
    expect(codeIn(0)).toHaveLength(1);
    // A pane in another tab holding the file wins over the tab's pane that does not.
    const other = { id: 'c9', folder: '/home/u/w1' };
    hub.model.mutate('a', (l) => L.openPane(l, { code: other }, 'w1'));
    hub.model.mutate('a', (l) => L.selectTab(l, 'w1', 0));
    await actions.openPath('a', '/home/u/w1/README.md', { line: 1, from: 'g1' });
    expect(layout().workspaces[0].selected).toBe(1);
    expect(posts.at(-1)!.body).toMatchObject({ folder: '/home/u/w1', path: '/home/u/w1/README.md' });
  });

  it('opens media in a preview pane beside the terminal, then shows the next file there', async () => {
    await actions.openPath('a', '/home/u/w1/plot.png', { from: 'g1' });
    const previews = () => L.previewViews(layout().workspaces[0]);
    expect(previews().map((v) => v.view.path)).toEqual(['/home/u/w1/plot.png']);
    expect(tabs()[0].root).toMatchObject({ children: [{ terminal: 's1' }, { split: 'horizontal', children: [{ terminal: 'g1' }, {}] }] });
    await actions.openPreview('a', '/home/u/w1/plot2.png', 's1');
    expect(previews().map((v) => v.view.path)).toEqual(['/home/u/w1/plot2.png']);
    expect(tabs()[0].focused).toBe(previews()[0].key);
    expect(posts).toEqual([]);
  });
});

describe('a VS Code pane', () => {
  it('closes without ending anything, and splits into a terminal of its folder', async () => {
    const view = { id: 'c1', folder: '/home/u/w1/docs' };
    hub.model.mutate('a', (l) => L.splitPane(l, 'g1', 'vertical', { code: view }));
    await actions.split('a', 'code:c1', 'right');
    await settle();
    expect(hub.calls.find((c) => c.method === 'terminal.run')?.params).toEqual({
      keep: true,
      cwd: '/home/u/w1/docs',
      workspace: 'w1',
      display: expect.any(Object),
    });
    expect(L.leafOf(tabs()[0].root, 'code:c1')).not.toBeNull();
    expect(tabs()[0].root).toMatchObject({
      children: [
        { terminal: 's1' },
        { split: 'vertical', children: [{ terminal: 'g1' }, { split: 'horizontal', children: [{ code: view }, {}] }] },
      ],
    });
    await actions.closePane('a', 'code:c1');
    await settle();
    expect(L.findLeaf(layout(), 'code:c1')).toBeNull();
    expect(hub.calls.filter((c) => c.method === 'terminal.kill')).toEqual([]);
  });

  it('stops and starts its machine’s code-server, and reloads', async () => {
    useFrames.setState({ frames: { [frameKey('a', 'c1')]: { m: 'a', id: 'c1', folder: '/x', load: 0 } } });
    reloadCode('a', 'c1');
    expect(useFrames.getState().frames[frameKey('a', 'c1')].load).toBe(1);
    // It serves every window and device: it asks first, and cancelling stops nothing.
    let stopping = stopCode('a');
    expect((await answerConfirm(false)).title).toBe('Stop VS Code on a?');
    await stopping;
    expect(posts).toEqual([]);
    stopping = stopCode('a');
    await answerConfirm();
    await stopping;
    expect(useFrames.getState().stopped).toEqual({ a: true });
    expect(posts).toEqual([{ url: '/api/m/a/code/stop', body: {} }]);
  });
});

describe('its commands on a terminal', () => {
  it('are the terminal menu’s items, on that terminal: its folder, beside it', async () => {
    const items = paneMenu('a', 'g1').filter(isItem);
    const labels = items.map((i) => i.label);
    expect(labels).toEqual(expect.arrayContaining([t('command.code.open'), t('command.code.diff'), t('command.code.gitGraph')]));
    // No key by default (⌘J is Toggle Bottom Panel's); one bound shows, as
    // a pane command's: the menu is opened from its pane.
    expect(items.find((i) => i.label === t('command.code.open'))?.hint).toBeUndefined();
    const keys = useKeys.getState().effective;
    useKeys.setState({ effective: [...keys, { key: 'ctrl+alt+o', command: 'code.open', when: 'terminal' }] });
    try {
      const bound = paneMenu('a', 'g1')
        .filter(isItem)
        .find((i) => i.label === t('command.code.open'))!;
      expect(bound.hint).toBeTruthy();
      expect(bound.hint).toBe(keyHint('code.open'));
    } finally {
      useKeys.setState({ effective: keys });
    }
    // Git Graph of g1 (not the focused s1): in g1's folder, beside g1.
    items.find((i) => i.label === t('command.code.gitGraph'))!.run!();
    await settle();
    await vi.waitFor(() => expect(posts.some((p) => p.body.cmd === 'gitGraph')).toBe(true));
    expect(posts.find((p) => p.body.cmd === 'gitGraph')?.body).toMatchObject({ repo: '/home/u/w1' });
    expect(codeIn(0).map((v) => v.view.folder)).toEqual(['/home/u/w1']);
  });
});

describe('Reload VS Code and Stop VS Code', () => {
  it('are commands: the pane’s and its machine’s items, the focused pane’s without a target, each saying why it cannot run', async () => {
    const canReload = unloadedPlugin(vscodeManifest).commands!['code.reload'].enabled!;
    expect(canReload()).toBe(false);
    const view = { id: 'c1', folder: '/home/u/w1' };
    hub.model.mutate('a', (l) => L.openPane(l, { code: view }, 'w1'));
    useFrames.setState({ frames: { [frameKey('a', 'c1')]: { m: 'a', id: 'c1', folder: '/home/u/w1', load: 0 } } });
    const pane = [{ kind: 'pane' as const, m: 'a', pane: 'code:c1' }];
    expect(canReload()).toBe(true);
    expect(canReload(pane)).toBe(true);
    expect(canReload([{ kind: 'pane', m: 'a', pane: 's1' }])).toBe(false);
    // The tab's menu holds them as the commands (Reload on the pane, Stop on its machine).
    const items = tabMenu('a', 'w1', 1).filter(isItem);
    expect(items.map((i) => i.label)).toEqual(expect.arrayContaining([commandLabel('code.reload'), t('code.stopAsk', { machine: 'a' })]));
    items.find((i) => i.label === commandLabel('code.reload'))!.run!();
    expect(useFrames.getState().frames[frameKey('a', 'c1')].load).toBe(1);
    // Without a target, the focused pane: a VS Code pane, else none.
    expect(commandEnabled('code.reload')).toBe(true);
    runCommand('code.reload');
    expect(useFrames.getState().frames[frameKey('a', 'c1')].load).toBe(2);
    hub.model.mutate('a', (l) => L.selectTab(l, 'w1', 0));
    expect(commandEnabled('code.reload')).toBe(false);
    expect(commandEnabled('code.reload', [{ kind: 'pane', m: 'a', pane: 's1' }])).toBe(false);
    const stopLabels = (ready: boolean) =>
      pluginMenuEntries({ kind: 'machine', m: 'a' }, { ready })
        .filter(isItem)
        .map((i) => i.label);
    expect(stopLabels(true)).toContain(t('code.stopAsk', { machine: 'a' }));
    useStore.getState().upsertMachine(machine('a', 'connecting'));
    expect(commandEnabled('code.stop', [{ kind: 'machine', m: 'a' }])).toBe(false);
    expect(commandDisabledReason('code.stop', [{ kind: 'machine', m: 'a' }])).toBe('offline');
    expect(stopLabels(false)).not.toContain(t('code.stopAsk', { machine: 'a' }));
    useStore.getState().upsertMachine(machine('a'));
    // Stopped from this page: no window to reload, and why.
    setStopped('a', true);
    expect(commandEnabled('code.reload', pane)).toBe(false);
    expect(commandDisabledReason('code.reload', pane)).toEqual({ text: t('code.stopped', { machine: 'a' }) });
    setStopped('a', false);
    // From the palette (no target): the focused pane's machine, asking first.
    runCommand('code.stop');
    expect((await answerConfirm(false)).title).toBe('Stop VS Code on a?');
  });
});

describe('a VS Code pane without VS Code', () => {
  it('says why with the next step, and puts Reload into its header while VS Code runs', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const view = adaptLegacyLeaf({ code: { id: 'c9', folder: '/home/u/w1' } })!;
    const store = createPaneHeaderStore();
    const draw = () =>
      act(async () =>
        root.render(createElement(PaneHeaderSlot.Provider, { value: store }, createElement(CodeSlot, { m: 'a', pane: 'code:c9', view }))),
      );
    try {
      await draw();
      expect(store.get().actions.map((i) => i.id)).toEqual(['code.reload']);
      // Stopped from this page: Start VS Code.
      await act(async () => setStopped('a', true));
      expect(store.get().actions).toEqual([]);
      const start = host.querySelector<HTMLButtonElement>('[data-code-off="stopped"] button')!;
      expect(start.textContent).toBe(t('code.start'));
      await act(async () => start.click());
      expect(useFrames.getState().stopped.a).toBeFalsy();
      // Its machine disabled: Enable it.
      const enable = vi.spyOn(machineControl, 'enable').mockResolvedValue(undefined);
      await act(async () => useStore.getState().upsertMachine(machine('a', 'disabled')));
      const on = host.querySelector<HTMLButtonElement>('[data-code-off="disabled"] button')!;
      expect(on.textContent).toBe(t('code.enableMachine', { machine: 'a' }));
      await act(async () => on.click());
      expect(enable).toHaveBeenCalledWith('a');
      enable.mockRestore();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

describe('the windows of VS Code panes', () => {
  const view = (m: string, id: string, folder = `/${id}`): ShownView => ({ m, id, folder });
  const shown = (...vs: ShownView[]) => Object.fromEntries(vs.map((v) => [frameKey(v.m, v.id), v]));
  const alive = () => true;
  const on = () => false;

  it('are one per pane on screen and stay a while off screen, in their order', () => {
    let f = nextFrames({}, shown(view('a', 'x')), alive, on, 1000);
    expect(f).toEqual({ 'a|x': { m: 'a', id: 'x', folder: '/x', load: 0 } });
    f = nextFrames(f, shown(view('a', 'y')), alive, on, 2000);
    expect(f).toEqual({
      'a|x': { m: 'a', id: 'x', folder: '/x', load: 0, hidden: 2000 },
      'a|y': { m: 'a', id: 'y', folder: '/y', load: 0 },
    });
    f = nextFrames(f, shown(view('a', 'x'), view('a', 'y')), alive, on, 3000);
    expect(f['a|x'].hidden).toBeUndefined();
    const changed = nextFrames(f, shown(view('a', 'x', '/new'), view('a', 'y')), alive, on, 4000);
    expect(changed['a|x'].folder).toBe('/new');
    expect(changed['a|y']).toBe(f['a|y']);
    commitFrames(f);
    bindWindow('a|x', 'previous');
    bindWindow('a|y', 'other');
    setNativeFocused('a|x');
    commitFrames(changed);
    expect(useFrames.getState().windows).toEqual({ 'a|y': 'other' });
    expect(useFrames.getState().nativeFocused).toBeUndefined();
    expect(Object.keys(f)).toEqual(['a|x', 'a|y']);
  });

  it('keeps alive hidden frames and drops them once closed or when their machine has no VS Code', () => {
    let f: Record<string, Frame> = {};
    for (let i = 0; i < 5; i++) f = nextFrames(f, shown(view('a', `${i}`)), alive, on, i * 1000);
    expect(Object.keys(f)).toEqual(['a|0', 'a|1', 'a|2', 'a|3', 'a|4']);
    // Closed in the layout (by any client): at once; unknown layout: kept.
    f = nextFrames(f, shown(view('b', 'z')), (fr) => (fr.id === '3' ? false : undefined), on, 20_000);
    expect(Object.keys(f)).toEqual(['a|0', 'a|1', 'a|2', 'a|4', 'b|z']);
    // Machine off: dropped immediately.
    expect(Object.keys(nextFrames(f, shown(view('b', 'z')), alive, (m) => m === 'b', 21_000))).toEqual(['a|0', 'a|1', 'a|2', 'a|4']);
  });

  it('are placed over their panes via isolated native views, and say why a machine has none', async () => {
    const desktop = createFakeDesktopHost();
    desktop.install();
    resetNativeViews();
    const host = document.createElement('div');
    document.body.append(host);
    const root: Root = createRoot(host);
    hub.model.mutate('a', (l) => L.splitPane(l, 's1', 'horizontal', { code: { id: 'c1', folder: '/home/u/w1' } }));
    const box = { left: 10, top: 20, width: 300, height: 200, right: 310, bottom: 220, x: 10, y: 20, toJSON: () => ({}) };
    const proto = HTMLElement.prototype as unknown as { getBoundingClientRect(): DOMRect };
    const original = proto.getBoundingClientRect;
    proto.getBoundingClientRect = function () {
      return (this as HTMLElement).classList.contains('code-slot') ? (box as DOMRect) : original.call(this);
    };
    const codeView = adaptLegacyLeaf({ code: { id: 'c1', folder: '/home/u/w1' } })!;
    const render = (slot: boolean) =>
      act(async () =>
        root.render(
          createElement(
            'div',
            null,
            createElement(PluginOverlays),
            slot && createElement(PluginPane, { m: 'a', pane: 'code:c1', view: codeView, focused: true }),
          ),
        ),
      );
    try {
      await render(true);
      await settle();
      await act(async () => flushNativeViews(document));
      expect(host.querySelector('iframe')).toBeNull();
      expect(desktop.vscodeOpens).toEqual([{ viewId: 'a|c1', machineId: 'a', folder: '/home/u/w1' }]);
      expect(desktop.vscodePlaces.at(-1)).toEqual({ viewId: 'a|c1', rect: { x: 10, y: 20, width: 300, height: 200 } });
      // Off screen (another tab): hidden via place(null), not destroyed.
      await render(false);
      await act(async () => flushNativeViews(document));
      expect(desktop.vscodePlaces.at(-1)).toEqual({ viewId: 'a|c1', rect: null });
      expect(desktop.vscodeDestroys).toEqual([]);
      await render(true);
      await act(async () => flushNativeViews(document));
      expect(desktop.vscodePlaces.at(-1)).toEqual({ viewId: 'a|c1', rect: { x: 10, y: 20, width: 300, height: 200 } });
      // The machine disabled: the native view is destroyed and the pane says why.
      await act(async () => useStore.getState().upsertMachine(machine('a', 'disabled')));
      expect(desktop.vscodeDestroys).toContain('a|c1');
      expect(host.querySelector('.code-off')?.textContent).toContain('a is disabled');
      await act(async () => useStore.getState().upsertMachine(machine('a')));
      await settle();
      expect(desktop.vscodeOpens.length).toBeGreaterThanOrEqual(2);
      // The VS Code plugin off: the native view goes, the pane says so and its
      // commands are disabled; on again, the view comes back.
      const setCode = (value: boolean) =>
        act(async () => useSettings.setState((s) => ({ values: { ...s.values, 'plugins.vscode.enabled': { value, source: 'global' } } })));
      await setCode(false);
      expect(useFrames.getState().frames['a|c1']).toBeUndefined();
      expect(host.querySelector('.plugin-pane-off')?.textContent).toContain(t('plugins.paneOff', { plugin: t('plugins.vscode.title') }));
      expect(commandEnabled('code.open')).toBe(false);
      await setCode(true);
      await settle();
      expect(useFrames.getState().frames['a|c1']).toBeDefined();
      // The pane closed in the layout: its native view is destroyed.
      await act(async () => void hub.model.mutate('a', (l) => L.closePane(l, 'code:c1')));
      await render(false);
      expect(useFrames.getState().frames['a|c1']).toBeUndefined();
    } finally {
      proto.getBoundingClientRect = original;
      await act(async () => root.unmount());
      host.remove();
      desktop.uninstall();
      resetNativeViews();
    }
  });

  it('give the keyboard back when VS Code takes it by itself as it starts, and keep it when asked', () => {
    hub.model.mutate('a', (l) => L.splitPane(l, 's1', 'horizontal', { code: { id: 'c1', folder: '/home/u/w1' } }));
    hub.model.mutate('a', (l) => L.focusPane(l, 's1'));
    useFrames.setState({ frames: { 'a|c1': { m: 'a', id: 'c1', folder: '/home/u/w1', load: 0 } } });
    markNativeLoaded('a|c1');
    const terminal = vi.fn();
    const off = registerPane('a', 's1', { focus: terminal });
    try {
      nativeViewFocused('a|c1');
      expect(L.focusedPane(layout())).toBe('s1');
      expect(terminal).toHaveBeenCalled();
      // Asking to focus VS Code marks it wanted: subsequent focus selects its pane.
      focusFrame('a|c1');
      nativeViewFocused('a|c1');
      expect(L.focusedPane(layout())).toBe('code:c1');
    } finally {
      off();
    }
  });

  it('are known by the window that reports the keyboard while their isolated native view has it', () => {
    useFrames.setState({
      frames: {
        'a|c1': { m: 'a', id: 'c1', folder: '/home/u/w1', load: 0 },
        'a|c2': { m: 'a', id: 'c2', folder: '/home/u/w1', load: 0 },
      },
    });
    setNativeFocused('a|c2');
    // Another machine's window, or a window of other folders: not this one.
    expect(windowFocused('b', 'w9', ['/home/u/w1'])).toBeUndefined();
    expect(windowFocused('a', 'w9', ['/elsewhere'])).toBeUndefined();
    expect(windowFocused('a', 'w2', ['/home/u/w1/'])).toBe('a|c2');
    expect(useFrames.getState().windows).toEqual({ 'a|c2': 'w2' });
    // A window shows in one frame only.
    bindWindow('a|c1', 'w2');
    expect(useFrames.getState().windows).toEqual({ 'a|c1': 'w2' });
  });
});

describe('VS Code explorer downloads', () => {
  const transfers = withTransfers();

  it('starts a tracked download only on the focused page', () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    try {
      const paths = ['/srv/a', '/srv/b'];
      bridgeDownload('a', paths);
      expect(transfers.downloads).toEqual([]);
      focus.mockReturnValue(true);
      bridgeDownload('a', paths);
      expect(transfers.downloads).toEqual([{ m: 'a', paths }]);
    } finally {
      focus.mockRestore();
    }
  });
});

describe('Send to Agent', () => {
  it("goes to an agent of the sending pane's tab or workspace, else its terminal used last, never another workspace's", async () => {
    // w2's tab: a shell and a VS Code pane; w1 has the agent.
    hub.model.mutate('a', (l) => L.splitPane(l, 's2', 'horizontal', { code: { id: 'c2', folder: '/home/u/w2' } }));
    hub.model.mutate('a', (l) => L.splitPane(l, 's1', 'vertical', { code: { id: 'c1', folder: '/home/u/w1' } }));
    useFrames.setState({
      frames: {
        'a|c1': { m: 'a', id: 'c1', folder: '/home/u/w1', load: 0 },
        'a|c2': { m: 'a', id: 'c2', folder: '/home/u/w2', load: 0 },
      },
      windows: { 'a|c1': 'w1win', 'a|c2': 'w2win' },
    });
    expect(sendTarget('a', 'w1win', ['/home/u/w1'])).toEqual({ terminal: 'g1' });
    // w2 has no agent: nothing, the workspace named; once a shell there was used, that shell.
    expect(sendTarget('a', 'w2win', ['/home/u/w2'])).toEqual({ workspace: 'w2' });
    hub.model.mutate('a', (l) => L.focusPane(l, 's2'));
    noteFocusedTerminal('a', layout());
    expect(sendTarget('a', 'w2win', ['/home/u/w2'])).toEqual({ terminal: 's2' });
    // A window this page does not show, without the keyboard here: another page's.
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    expect(sendTarget('a', 'elsewhere', ['/home/u/w1'])).toBeUndefined();
    // With the keyboard here: the focused terminal.
    focus.mockReturnValue(true);
    try {
      expect(sendTarget('a', 'elsewhere', ['/srv'])).toEqual({ terminal: 's2' });
      // Unknown window of a folder a pane shows: that pane's workspace.
      expect(sendTarget('a', undefined, ['/home/u/w1'])).toEqual({ terminal: 'g1' });
    } finally {
      focus.mockRestore();
    }
  });
});

describe('the VS Code panel of earlier versions', () => {
  it('leaves nothing behind in the browser', async () => {
    storage.set('docks', JSON.stringify({ 'a|w1': { m: 'a', ws: 'w1' } }));
    storage.set('dockWidth', '640');
    vi.resetModules();
    await import('../../../../renderer/src/state/store');
    expect(storage.get('docks')).toBeNull();
    expect(storage.get('dockWidth')).toBeNull();
  });
});

describe('a shown slot', () => {
  it('is a pane on screen until it goes', () => {
    const el = document.createElement('div');
    const off = showSlot({ m: 'a', id: 'c1', folder: '/x' }, el);
    expect(Object.keys(useFrames.getState().shown)).toEqual(['a|c1']);
    off();
    expect(useFrames.getState().shown).toEqual({});
  });

  it('clears crashed frame state on reloadFrame, commitFrames, destroyLiveFrames, and resetFrames', () => {
    const k1 = frameKey('a', 'c1');
    const k2 = frameKey('a', 'c2');
    useFrames.setState({
      frames: {
        [k1]: { m: 'a', id: 'c1', folder: '/x', load: 0 },
        [k2]: { m: 'a', id: 'c2', folder: '/y', load: 0 },
      },
      crashed: {},
    });
    setFrameCrashed(k1, { reason: 'oom', detail: 'killed' });
    setFrameCrashed(k2, { reason: 'crashed' });

    // reloadFrame (e.g. Command Palette code.reload) clears crashed[k1] and increments load.
    reloadFrame('a', 'c1');
    expect(useFrames.getState().frames[k1]?.load).toBe(1);
    expect(useFrames.getState().crashed[k1]).toBeUndefined();
    expect(useFrames.getState().crashed[k2]).toEqual({ reason: 'crashed' });

    // commitFrames prunes removed frames from crashed.
    setFrameCrashed(k1, { reason: 'load_failed' });
    commitFrames({ [k1]: useFrames.getState().frames[k1]! });
    expect(useFrames.getState().crashed[k1]).toEqual({ reason: 'load_failed' });
    expect(useFrames.getState().crashed[k2]).toBeUndefined();

    // destroyLiveFrames clears crashed entirely.
    destroyLiveFrames();
    expect(useFrames.getState().crashed).toEqual({});

    // resetFrames clears crashed entirely.
    setFrameCrashed(k1, { reason: 'oom' });
    resetFrames();
    expect(useFrames.getState().crashed).toEqual({});
  });
});
