// The app's plugins, in the order the right sidebar, the status bar and
// the settings list them (api.ts). Heavy optional plugins register lightweight
// lazy shells so rail icons, menus, settings navigation and pane titles render
// synchronously without pulling Monaco, charts, syntax highlighters or feature
// panels into the initial JS entry bundle.
import { lazy } from 'react';
import {
  Activity,
  BotMessageSquare,
  Database,
  FileDiff,
  FilePen,
  Files,
  Gauge,
  GitBranch,
  GitGraph,
  Globe,
  Handshake,
  History,
  KeyRound,
  ListChecks,
  MessagesSquare,
  Network,
  PenTool,
  Sparkles,
  StickyNote,
  TextSearch,
} from 'lucide-react';
import { actions, current } from '../actions';
import { hostCaps } from '../host';
import { t } from '../i18n';
import { useStore } from '../state/store';
import * as L from '../term/layout';
import { definePlugins, setPanelCommand } from './registry';
import { lazyPlugin } from './lazy';
import { NewTabGroup } from './api';
import { togglePanel } from '../components/RightBar';
import { transfersPlugin } from './transfers';
import { guiPlugin } from './gui';
import { vscodePlugin } from './vscode';
import { agentsPlugin } from './agents';
import { dictationAvailable } from './ai/available';
import { browserMessage } from './browser/api';
import { appIconComponent } from './browser/appIcons';
import { onWebAppsChange, resolveApp, useBrowserTabIndicator } from './browser/webApps';
import { BROWSER_PLUGIN, BROWSER_VIEW, BrowserCommand, FORWARDS_PANEL, isBrowserView, WEBAPPS_SIDEBAR } from './browser/view';
import { COMPARE_VIEW, compareTitle, EDITOR_VIEW, FILES_PLUGIN, SCRATCH_KIND } from './files/view';
// The explorer's switches this browser sets over the settings, which their rows say before the panel loads.
import './files/overrides';
import { WHITEBOARD_OPEN_COMMAND, WHITEBOARD_PANEL, WHITEBOARD_PANEL_COMMAND, WHITEBOARD_PLUGIN, WHITEBOARD_VIEW } from './whiteboard/view';
import { vaultMessage } from './vault/api';
import { collabMessage } from './collab/api';
import { COLLAB_PANEL_COMMAND, COLLAB_PLUGIN } from './collab/constants';
import { DATABASES_OPEN_COMMAND, DATABASES_PLUGIN, DATABASES_VIEW, databaseViewTitle, sqlitePathOf } from './databases/view';
// The AI providers' registry: its settings page and messages (always on).
import '../ai';
import { registerProviderPanel } from '../ai/panels';

const baseName = (p: string): string => {
  const s = p.replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i < 0 ? s : s.slice(i + 1) || '/';
};

const parentOf = (p: string): string => {
  const s = p.replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i <= 0 ? '/' : s.slice(0, i);
};

const joinPosix = (a: string, b: string): string => (a.endsWith('/') ? a + b : `${a}/${b}`);

const urlHost = (raw: string): string => {
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
};

function focusedBrowser(): boolean {
  const c = current();
  const leaf = c?.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  return !!(c && leaf && L.isPluginLeaf(leaf) && isBrowserView(leaf.view));
}

function gitDiffTitle(v: L.PluginView): string {
  const path = typeof v.path === 'string' ? v.path : '';
  const name = baseName(path);
  const mode = typeof v.mode === 'string' ? v.mode : 'worktree';
  const rev = typeof v.rev === 'string' ? v.rev.slice(0, 7) : '';
  const rev2 = typeof v.rev2 === 'string' ? v.rev2.slice(0, 7) : '';
  switch (mode) {
    case 'worktree':
      return t('git.diff.worktreeTitle', { name });
    case 'staged':
      return t('git.diff.stagedTitle', { name });
    case 'commit':
      return `${name} (${rev})`;
    default:
      return `${name} (${rev} ↔ ${rev2})`;
  }
}

const browserPlugin = lazyPlugin(
  {
    id: BROWSER_PLUGIN,
    title: 'browser.title',
    description: 'browser.description',
    icon: Globe,
    settings: {
      section: 'browser',
      hasLayout: true,
      items: [{ label: 'browser.webApps.settingsTitle', row: 'webApps', keywords: ['webapps', 'pwa'], visible: () => hostCaps().webApps }],
    },
    panels: [{ id: FORWARDS_PANEL, title: 'browser.forwardsPanel.title', icon: Network, command: BrowserCommand.Forwards }],
    sidebar: [{ id: WEBAPPS_SIDEBAR, visible: () => hostCaps().webApps }],
    paneViews: {
      [BROWSER_VIEW]: {
        icon: Globe,
        iconFor: (_m, v) => (typeof v.app === 'string' && v.app ? appIconComponent(resolveApp(v.app)) : undefined),
        title: (_m, v) =>
          typeof v.app === 'string' && v.app
            ? (resolveApp(v.app)?.name ?? t('browser.webApps.unknownAppTitle'))
            : typeof v.title === 'string' && v.title
              ? v.title
              : typeof v.url === 'string' && v.url
                ? urlHost(v.url)
                : t('browser.title'),
        subscribe: onWebAppsChange,
        useTabIndicator: useBrowserTabIndicator,
      },
    },
    commands: {
      [BrowserCommand.Open]: { enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext() },
      [BrowserCommand.Reload]: { enabled: focusedBrowser },
      [BrowserCommand.FocusAddress]: { enabled: focusedBrowser },
    },
    newTabItems: [{ id: BROWSER_PLUGIN, title: 'browser.title', icon: Globe }],
    onMessage: browserMessage,
  },
  () => import('./browser').then((m) => m.browserPlugin),
);

const filesPlugin = lazyPlugin(
  {
    id: FILES_PLUGIN,
    title: 'files.title',
    description: 'files.description',
    icon: Files,
    activationEvents: ['onService:files.decorations', 'onService:files.quickDiff', 'onService:files.explorer'],
    settings: { section: 'files' },
    panels: [{ id: 'files', title: 'files.title', icon: Files, command: 'view.panel.files' }],
    paneViews: {
      [EDITOR_VIEW]: {
        icon: FilePen,
        title: (_m, v) => baseName(typeof v.path === 'string' ? v.path : '') || 'editor',
        path: (_m, v) => (typeof v.path === 'string' && v.path ? v.path : undefined),
        directory: (_m, v) => (typeof v.path === 'string' && v.path ? parentOf(v.path) : undefined),
        preview: (_m, v) => v.preview === true,
      },
      // A scratchpad (files/scratch.ts).
      [SCRATCH_KIND]: { icon: StickyNote, title: () => t('files.scratch.title') },
      // Two files compared (files/compare.ts).
      [COMPARE_VIEW]: {
        icon: FileDiff,
        title: (_m, v) => compareTitle(v),
        path: (_m, v) => (typeof v.right === 'string' && v.right) || undefined,
        directory: (_m, v) => (typeof v.right === 'string' && v.right ? parentOf(v.right) : undefined),
      },
    },
    newTabItems: [{ id: SCRATCH_KIND, title: 'files.scratch.title', icon: StickyNote, group: NewTabGroup.Notes }],
  },
  () => import('./files').then((m) => m.filesPlugin),
);

const searchPlugin = lazyPlugin(
  {
    id: 'search',
    title: 'search.title',
    description: 'search.description',
    icon: TextSearch,
    panels: [{ id: 'search', title: 'search.title', icon: TextSearch, command: 'view.panel.search' }],
  },
  () => import('./search').then((m) => m.searchPlugin),
);

const gitPlugin = lazyPlugin(
  {
    id: 'git',
    title: 'git.title',
    description: 'git.description',
    icon: GitBranch,
    activationEvents: ['onService:git.repo', 'onView:files', 'onPane:files.editor'],
    settings: { section: 'git' },
    panels: [{ id: 'git', title: 'git.title', icon: GitBranch, command: 'view.panel.git' }],
    paneViews: {
      graph: {
        icon: GitGraph,
        title: (_m, v) => t('git.graph.title', { repo: baseName(String(v.repo ?? '')) }),
        directory: (_m, v) => (typeof v.repo === 'string' ? v.repo : undefined),
      },
      review: {
        icon: ListChecks,
        title: (_m, v) => t('git.review.title', { repo: baseName(String(v.repo ?? '')) }),
        directory: (_m, v) => (typeof v.repo === 'string' ? v.repo : undefined),
      },
      diff: {
        icon: FileDiff,
        title: (_m, v) => gitDiffTitle(v),
        path: (_m, v) =>
          typeof v.repo === 'string' && v.repo && typeof v.path === 'string' && v.path ? joinPosix(v.repo, v.path) : undefined,
        directory: (_m, v) =>
          typeof v.repo === 'string' && v.repo && typeof v.path === 'string' && v.path ? parentOf(joinPosix(v.repo, v.path)) : undefined,
      },
    },
    commands: { 'git.graph': {}, 'git.reviewQueue': {} },
  },
  () => import('./git').then((m) => m.gitPlugin),
);

const monitorPlugin = lazyPlugin(
  {
    id: 'monitor',
    title: 'monitor.title',
    description: 'monitor.description',
    icon: Activity,
    activationEvents: ['onStartupFinished'],
    settings: { section: 'monitor' },
    panels: [{ id: 'monitor', title: 'monitor.taskManager', icon: Activity, command: 'view.panel.monitor' }],
    overlays: [{ id: 'monitor.hover' }],
    statusWidgets: [{ id: 'monitor', title: 'monitor.title', setting: 'monitor.statusBar' }],
    newTabItems: [{ id: 'monitor', title: 'monitor.taskManager', icon: Activity }],
  },
  () => import('./monitor').then((m) => m.monitorPlugin),
);

const usagePlugin = lazyPlugin(
  {
    id: 'usage',
    title: 'usage.title',
    description: 'usage.description',
    icon: Gauge,
    settings: { section: 'usage', hasLayout: true, controlKeys: ['usage.prices'] },
    panels: [{ id: 'usage', title: 'usage.title', icon: Gauge, command: 'view.panel.usage' }],
    statusWidgets: [
      { id: 'usage.session', title: 'usage.session.title' },
      { id: 'usage', title: 'usage.title', setting: 'usage.statusBar' },
    ],
    receivesMessages: true,
  },
  () => import('./usage').then((m) => m.usagePlugin),
);

const vaultPlugin = lazyPlugin(
  {
    id: 'vault',
    title: 'plugins.vault.title',
    description: 'plugins.vault.description',
    icon: KeyRound,
    activationEvents: ['onStartupFinished'],
    settings: {
      section: 'vault',
      hasExtra: true,
      items: [
        { label: 'vault.guard.title', keywords: ['Touch ID', 'Windows Hello', 'WebAuthn', 'passkey'] },
        { label: 'vault.import.title' },
        { label: 'vault.export.title' },
      ],
    },
    panels: [{ id: 'vault', title: 'plugins.vault.title', icon: KeyRound, command: 'view.panel.vault' }],
    overlays: [{ id: 'vault.approvals' }, { id: 'vault.dialogs' }],
    onMessage: vaultMessage,
  },
  () => import('./vault').then((m) => m.vaultPlugin),
);

const chatPlugin = lazyPlugin(
  {
    id: 'chat',
    title: 'chat.title',
    description: 'chat.description',
    icon: BotMessageSquare,
    activationEvents: ['onStartupFinished', 'onService:chat.import'],
    settings: {
      section: 'chat',
      hasLayout: true,
      hasExtra: true,
      extraInMachineScope: true,
      items: [{ label: 'chat.manage.trustedTitle' }, { label: 'chat.manage.hostsTitle' }],
    },
    panels: [{ id: 'chat', title: 'chat.panel.chats', icon: MessagesSquare }],
    paneViews: {
      chat: {
        icon: BotMessageSquare,
        title: (_m, v) => (typeof v.title === 'string' && v.title ? v.title.slice(0, 500) : t('chat.pane')),
      },
    },
    commands: {
      'chat.new': { enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext() },
    },
    statusWidgets: [{ id: 'chat.usage', title: 'chat.usage.title' }],
    hasWorkspaceCreated: true,
    receivesMessages: true,
  },
  () => import('./chat/entry').then((m) => m.chatPlugin),
);

const historyPlugin = lazyPlugin(
  {
    id: 'history',
    title: 'history.title',
    description: 'history.description',
    icon: History,
    activationEvents: ['onStartupFinished'],
    settings: { section: 'history', hasExtra: true, items: [{ label: 'history.settings.saved' }] },
    overlays: [{ id: 'history.follower' }],
  },
  () => import('./history').then((m) => m.historyPlugin),
);

// An agent's page in Settings › AI gathers what the features do with it:
// its chats (whether offered and why not, start model, permission mode),
// how AI usage reads its subscription, and how AI assistant tasks run it
// (with the opt-in switch of an agent whose sign-in is shared).
registerProviderPanel({
  id: 'chat.agent',
  type: 'agent',
  component: lazy(() => import('./chat/AgentPanel').then((m) => ({ default: m.ChatAgentPanel }))),
  // Its row says when no connected machine has the agent.
  rowStatus: lazy(() => import('./chat/AgentReach').then((m) => ({ default: m.ChatAgentReach }))),
});
registerProviderPanel({
  id: 'usage.agent',
  type: 'agent',
  component: lazy(() => import('./usage/AgentPanel').then((m) => ({ default: m.UsageAgentPanel }))),
});

registerProviderPanel({
  id: 'ai.agent',
  type: 'agent',
  component: lazy(() => import('./ai/AgentPanel').then((m) => ({ default: m.AiAgentPanel }))),
});

// The local engine's page in Settings › AI lists its models, downloaded by the AI assistant.
registerProviderPanel({
  id: 'ai.local',
  type: 'local',
  replacesModels: true,
  component: lazy(() => import('./ai/LocalModels').then((m) => ({ default: m.LocalModelsPanel }))),
});

const aiPlugin = lazyPlugin(
  {
    id: 'ai',
    title: 'ai.title',
    description: 'ai.description',
    icon: Sparkles,
    activationEvents: ['onStartupFinished'],
    settings: { section: 'ai', hasLayout: true, controlKeys: ['ai.translate.defaultLanguage', 'ai.commit.language'] },
    overlays: [{ id: 'ai.host' }],
    statusWidgets: [{ id: 'ai.translate', title: 'ai.translate.statusWidget' }],
    // Push-to-talk's command (plugins/ai/index.ts): a chord or a key a
    // browser pane forwards runs it, before the plugin loads too.
    commands: { 'ai.pushToTalk': { enabled: dictationAvailable } },
    receivesMessages: true,
  },
  () => import('./ai').then((m) => m.aiPlugin),
);

const whiteboardPlugin = lazyPlugin(
  {
    id: WHITEBOARD_PLUGIN,
    title: 'whiteboard.title',
    description: 'whiteboard.description',
    icon: PenTool,
    panels: [{ id: WHITEBOARD_PANEL, title: 'whiteboard.panel.title', icon: PenTool, command: WHITEBOARD_PANEL_COMMAND }],
    paneViews: {
      [WHITEBOARD_VIEW]: {
        icon: PenTool,
        title: () => t('whiteboard.title'),
      },
    },
    commands: {
      [WHITEBOARD_OPEN_COMMAND]: { enabled: () => !useStore.getState().viewOnly && !!actions.focusedContext() },
    },
    newTabItems: [{ id: WHITEBOARD_PLUGIN, title: 'whiteboard.newTab', icon: PenTool, group: NewTabGroup.Notes }],
    receivesMessages: true,
  },
  () => import('./whiteboard').then((m) => m.whiteboardPlugin),
);

const databasesPlugin = lazyPlugin(
  {
    id: DATABASES_PLUGIN,
    title: 'databases.title',
    description: 'databases.description',
    icon: Database,
    activationEvents: ['onService:databases'],
    settings: { section: 'databases' },
    paneViews: {
      [DATABASES_VIEW]: {
        icon: Database,
        title: (_m, v) => databaseViewTitle(v),
        path: (_m, v) => sqlitePathOf(v),
      },
    },
    commands: {
      [DATABASES_OPEN_COMMAND]: { enabled: () => !!actions.focusedContext() },
    },
    newTabItems: [{ id: DATABASES_PLUGIN, title: 'databases.title', icon: Database }],
  },
  () => import('./databases').then((m) => m.databasesPlugin),
);

const collabPlugin = lazyPlugin(
  {
    id: COLLAB_PLUGIN,
    title: 'plugins.collab.title',
    description: 'plugins.collab.description',
    icon: Handshake,
    activationEvents: ['onStartupFinished', 'onService:collab.link'],
    settings: { section: 'collab' },
    panels: [{ id: COLLAB_PLUGIN, title: 'plugins.collab.title', icon: Handshake, command: COLLAB_PANEL_COMMAND }],
    overlays: [{ id: 'collab.overlays' }],
    onMessage: collabMessage,
  },
  () => import('./collab').then((m) => m.collabPlugin),
);

setPanelCommand((panel) => ({ run: () => togglePanel(panel.id) }));
definePlugins([
  transfersPlugin,
  guiPlugin,
  vscodePlugin,
  browserPlugin,
  filesPlugin,
  searchPlugin,
  gitPlugin,
  monitorPlugin,
  usagePlugin,
  vaultPlugin,
  agentsPlugin,
  chatPlugin,
  historyPlugin,
  aiPlugin,
  whiteboardPlugin,
  databasesPlugin,
  collabPlugin,
]);
