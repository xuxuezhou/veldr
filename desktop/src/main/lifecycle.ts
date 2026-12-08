// App lifecycle events, fatal failure teardown, and async startup wiring
// (built-in HubHost, remote hubs, browser/VS Code hosts, vault verifier, dev watcher).
import {
  app,
  dialog,
  MessageChannelMain,
  net,
  powerMonitor,
  safeStorage,
  session,
  shell,
  systemPreferences,
  WebContentsView,
  type WebContentsViewConstructorOptions,
} from 'electron';
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { electronPort, type ElectronPort } from '../../../backend/hosts/desktop/bridge';
import { NAME, SLUG } from '../../../backend/shared/lib/brand';
import type { OpenedFolders } from '../../../web/src/host/contract';
import { BrowserCdpController } from '../browserCdp';
import { BrowserExtractor } from '../browserExtractor';
import { BrowserHost, buildBrowserViewOptions } from '../browserHost';
import {
  createDevHubRestarter,
  readDevToolsEndpoint,
  resolveDevMode,
  viteAssets,
  watchBackendSources,
  type DebugPortDecision,
} from '../devMode';
import { DownloadRecords, fileDownloadsHost } from '../downloads';
import { browserContextMenu } from './contextMenu';
import { enclaveFor, helperPath, helperRunner } from '../enclave';
import { answered, unattended } from './unattended';
import { followHub } from '../follow';
import {
  DesktopError,
  ENV_PREFIX,
  HubHost,
  hubEnv,
  hubSpawnSpec,
  nodeInstance,
  resolveRtcBin,
  stdioChild,
  userHome,
  verifyKey,
  type HubSpawner,
} from '../hub';
import { DesktopBrowserBridge } from '../hubBridge';
import { formatRemoteAgentNotification, RemoteHubManager } from '../hubs';
import { remoteHubPartition } from '../origin';
import { foldersOf, hubResources, quitsWithLastWindow, uiDir } from '../platform';
import { APP_PARTITION, blocksWebAuthn, BROWSER_PARTITION, hostResolver } from '../policy';
import { serveApp } from '../protocol';
import { RemoteBrowserLinks } from '../remoteBrowser';
import { RemoteForwardsManager } from '../remoteForwards';
import { fileRemoteForwardStore, REMOTE_FORWARDS_FILE } from '../remoteForwards/saved';
import { RemoteVaultRouter } from '../remoteVault';
import { startupGate } from '../startup';
import { dirAssets } from '../uiAssets';
import { unlockStore } from '../unlockStore';
import { verifier } from '../verify';
import { DEFAULT_LOCAL_HUB_ID, VscodeHost } from '../vscodeHost';
import { electronIconFetcher, WebAppIcons } from '../webAppIcons';
import { FaviconCache, ProfileWhitelist } from '../webApps';
import { helloFor, helloKeysFor } from '../windowsHello';
import { buildAppMenu } from './menu';
import { applyBindings, applySettings, describeError, keychainStep, proofPurpose, runPowerShell, translateFor } from './prefs';
import { ensureRemoteHubRouter, installWindowPermissions, openExternal } from './protocol';
import {
  broadcastAppIcon,
  broadcastForwardsChanged,
  broadcastHubStatus,
  broadcastPairProgress,
  hasOpenTrackedWindow,
  hubOfWindow,
  type MainState,
} from './state';
import { advanceQuit, type WindowController } from './windows';

function disposeRuntimeServices(state: MainState): void {
  state.stopDevWatch();
  state.stopFollowing();
  state.remoteBrowserLinks?.dispose();
  state.desktopBrowserBridge?.dispose();
  state.browserCdp?.dispose();
  state.remoteForwards?.closeAll();
  state.remoteHubs?.dispose();
  state.browserHost?.dispose();
  state.vscodeHost?.dispose();
}

export async function failApp(state: MainState, error: unknown): Promise<void> {
  if (state.reportingError || state.quitting) return;
  state.reportingError = true;
  state.bootGate?.abort();
  console.error(error);
  // Stop before showing a modal dialog, including after a startup timeout.
  disposeRuntimeServices(state);
  if (!state.serving && state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.destroy();
  await state.hub?.stop();
  if (state.quitting) return;
  if (unattended(state.dev)) answered('failure report');
  else
    await dialog.showMessageBox({
      type: 'error',
      title: NAME,
      message: translateFor(state, 'desktop.failed'),
      detail: `${translateFor(state, 'desktop.failureHelp')}\n\n${describeError(state, error)}\n${state.hub?.diagnostics ?? ''}`,
      buttons: [translateFor(state, 'desktop.quit')],
    });
  app.quit();
}

/** Registers OS quit, activate, second-instance, open-file, and signal handlers. */
export function registerAppLifecycle(state: MainState, windows: WindowController): void {
  app.on('before-quit', (event) => {
    // Close tracked windows sequentially (dirty windows first) so cancelling quit
    // on any window with unsaved changes never destroys clean windows.
    if (!state.stopped && !state.systemShutdown && hasOpenTrackedWindow(state)) {
      event.preventDefault();
      if (state.quitAfterClose && state.quitTarget && !state.quitTarget.isDestroyed()) {
        state.quitTarget.close();
        return;
      }
      state.quitAfterClose = true;
      advanceQuit(state);
      return;
    }
    state.quitting = true;
    state.bootGate?.abort();
    disposeRuntimeServices(state);
    state.notifications.closeAll();
    if (state.stopped) return;
    if (state.systemShutdown) {
      // Delaying a logout, restart or shutdown would cancel it. Stop the hub
      // and let it clean up on its own.
      void state.hub?.stop();
      return;
    }
    event.preventDefault();
    void (state.hub?.stop() ?? Promise.resolve()).then(() => {
      state.stopped = true;
      app.quit();
    });
  });

  // On macOS the app stays in the Dock when its windows close, as Mac apps do;
  // elsewhere closing the main window quits (its 'closed' handler).
  app.on('window-all-closed', () => {
    if (quitsWithLastWindow(state.platform)) app.quit();
  });
  app.on('activate', () => windows.showMain());

  const openFolders = (opened: OpenedFolders) => {
    if (opened.folders.length || opened.skipped) state.folders.add(opened);
    windows.showMain();
  };

  // A second launch brings the window forward; on Linux it may name folders
  // (a file manager's Open With), as the first launch's command line may.
  // Windows opens none: no agent runs on its local machine.
  app.on('second-instance', (_event, argv, cwd) => {
    if (state.platform === 'linux') openFolders(foldersOf(argv, state.leadingArgs, cwd));
    else windows.showMain();
  });
  if (state.platform === 'linux') {
    const first = foldersOf(process.argv, state.leadingArgs, process.cwd());
    if (first.folders.length || first.skipped) state.folders.add(first);
  }

  // macOS: folders dropped on the Dock icon or opened with the app, also those
  // it was launched with (before ready). macOS reports each item of one
  // request in a row; `open -a` passes any file.
  let opening: OpenedFolders | undefined;
  app.on('open-file', (event, path) => {
    event.preventDefault();
    if (!opening) {
      const batch: OpenedFolders = (opening = { folders: [], skipped: 0 });
      setImmediate(() => {
        opening = undefined;
        openFolders(batch);
      });
    }
    let folder = false;
    try {
      folder = statSync(path).isDirectory();
    } catch {}
    if (folder) opening.folders.push(path);
    else opening.skipped++;
  });

  process.on('SIGINT', () => app.quit());
  process.on('SIGTERM', () => app.quit());
}

/** Runs after `app.whenReady()`: spawns the built-in HubHost, wires Electron
 * sessions, remote hubs, browser/VS Code hosts, vault verifier, and opens the main window. */
export async function bootApp(
  state: MainState,
  windows: WindowController,
  debugPort: DebugPortDecision,
  onFail: (error: unknown) => Promise<void>,
): Promise<void> {
  if (state.quitting) return;
  if (typeof state.instance !== 'string') throw state.instance;
  const instance = state.instance;
  const { platform, origin, dev, adapters } = state;

  // Before anything loads: names resolve as in the system's browser.
  app.configureHostResolver(hostResolver);
  // Linux and macOS report a logout, restart or shutdown here.
  powerMonitor.on('shutdown', () => {
    state.systemShutdown = true;
  });
  // The key of the system's prompts: to the hub in its start
  // message, and to nothing else.
  const key = verifyKey();
  const home = userHome(process.env, app.getPath('home'), platform);
  const repoRoot = join(app.getAppPath(), '..');
  const resources = hubResources(app.isPackaged ? process.resourcesPath : undefined, repoRoot, platform, process.arch);
  // Development only: overrides for the hub executable, payloads, the
  // UI's files, machine builds and code-server seed of a test run.
  const devPath = (name: string) => (dev ? process.env[`${ENV_PREFIX}${name}`] || undefined : undefined);
  const seed = devPath('SEED_DIR');
  const hubBin = devPath('HUB_BIN') ?? resources.hub;
  const devMode = resolveDevMode({
    isPackaged: app.isPackaged,
    env: process.env,
    repoRoot,
    defaultHubBin: hubBin,
  });
  // The UI's files are the shell's own: its resources, or Vite in development.
  const ui = devPath('UI_DIR') ?? uiDir(app.getAppPath(), app.isPackaged);
  if (!devMode.viteOrigin && !existsSync(join(ui, 'index.html'))) throw new DesktopError('desktop.uiMissing', ui);
  state.assets = devMode.viteOrigin ? viteAssets(devMode.viteOrigin) : dirAssets(ui);
  const rtcBin = resolveRtcBin({
    env: process.env,
    hubBin,
    repoRoot,
    isPackaged: app.isPackaged,
    platform,
  });
  const hubSpawn = hubSpawnSpec(devMode.hubCommand, devMode.hubArgs, platform);
  const spawner: HubSpawner = {
    fork: () =>
      stdioChild(
        spawn(hubSpawn.command, hubSpawn.args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: hubEnv(process.env, home, platform),
          cwd: home,
          windowsHide: true,
        }),
        (end) => electronPort(end as ElectronPort),
      ),
    pair: () => {
      const { port1, port2 } = new MessageChannelMain();
      return [port1, port2];
    },
    port: (end) => electronPort(end as ElectronPort),
  };
  const host = new HubHost({
    spawner,
    start: {
      instance,
      nodeInstance: nodeInstance(instance),
      localMachineOnly: instance !== 'desktop',
      origin,
      verifyKey: key,
      payload: devPath('DESKTOP_PAYLOAD'),
      agentDir: devPath('AGENT_DIR') ?? resources.machines,
      aiRuntimeDir: devPath('AI_RUNTIME_DIR') ?? resources.aiRuntime,
      ...(rtcBin ? { rtcBin } : {}),
      seedDirs: seed ? [seed] : undefined,
    },
    lost: (error) => void onFail(error),
    log: (text) => process.stderr.write(text),
  });
  state.hub = host;
  (globalThis as { __hubPid?: () => number | undefined }).__hubPid = () => state.hub?.pid;

  // Spawn the hub first so its process initialization overlaps setting up
  // Electron sessions, menus and creating the main renderer window.
  const starting = host.start();
  const ses = session.fromPartition(APP_PARTITION);
  state.sessionOrigins.set(ses, { origin, partition: APP_PARTITION });
  serveApp(ses, host, { assets: state.assets });
  installWindowPermissions(ses, origin, platform);

  const userDataDir = app.getPath('userData');
  // Where the windows' downloads were saved, for the downloads panel's Show
  // in Finder and Open (downloads.ts); a paired hub's sessions are followed
  // as they are set up (protocol.ts ensureRemoteHubRouter).
  state.downloads = new DownloadRecords(fileDownloadsHost(join(userDataDir, 'downloads.json'), shell));
  ses.on('will-download', (_ev, item) => state.downloads?.track(DEFAULT_LOCAL_HUB_ID, origin, item));
  // A web page's right-click in the browser pane: the shell's menu.
  state.adapters.onBrowserContextMenu = (wc, params) => browserContextMenu(state, wc, params);
  // CRITICAL (macOS lazy Keychain): keychainStep() builds the lazy migration
  // thunk without invoking safeStorage or Keychain until genuinely needed.
  const prepareKeychain = keychainStep(platform);
  const hubsManager = new RemoteHubManager({
    userDataDir,
    safeStorage,
    appVersion: app.getVersion(),
    platform,
    prepareKeychain,
    clearHubSession: async (part) => {
      const hubSes = session.fromPartition(part);
      await hubSes.clearStorageData();
      await hubSes.clearCache();
    },
    onStatus: (ev) => broadcastHubStatus(state, ev),
    onPairProgress: (p) => broadcastPairProgress(state, p),
    onConnected: (hubId, sess) => {
      state.remoteVault?.invalidate(hubId);
      state.remoteForwards?.onHubReconnected(hubId, sess);
      // The hub's agents reach the browser views of its windows (remoteBrowser.ts).
      state.remoteBrowserLinks?.connect(hubId, sess);
    },
    onDisconnected: (hubId) => {
      state.remoteVault?.invalidate(hubId);
      state.remoteForwards?.onHubDisconnected(hubId);
      state.remoteBrowserLinks?.disconnect(hubId);
    },
    onRevoked: (hubId) => {
      state.remoteVault?.invalidate(hubId);
      state.remoteForwards?.onHubRevoked(hubId);
      state.remoteBrowserLinks?.disconnect(hubId);
    },
    onRemoved: async (hubId) => {
      state.remoteVault?.invalidate(hubId);
      state.downloads?.forgetHub(hubId);
      state.remoteForwards?.onHubRemoved(hubId);
      state.remoteBrowserLinks?.disconnect(hubId);
      for (const entry of [...state.detachedWindows.values()]) {
        if (entry.hubId === hubId && !entry.win.isDestroyed()) entry.win.destroy();
      }
      const switched = state.mainHubId === hubId && windows.switchMainWindowHub(DEFAULT_LOCAL_HUB_ID);
      if (switched) {
        // Let the replaced remote window's scheduled `setImmediate` destruction
        // finish before `removeHub()` clears and deletes `persist:hub-<hubId>`.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      state.remoteRouters.delete(hubId);
      const hubSes = session.fromPartition(remoteHubPartition(hubId));
      if (state.configuredHubSessions.has(hubSes)) {
        try {
          hubSes.protocol.unhandle('https');
        } catch {
          // ignore if protocol was not registered
        }
        state.configuredHubSessions.delete(hubSes);
      }
    },
    onAgentEvent: (ev) => {
      if (ev.hubId === state.mainHubId) return;
      const formatted = formatRemoteAgentNotification(ev, (status, who) =>
        translateFor(state, status === 'blocked' ? 'notify.blocked' : 'notify.done', {
          who: who || translateFor(state, 'notify.anAgent'),
        }),
      );
      if (!formatted) return;
      state.notifications.show({
        title: formatted.title,
        body: formatted.body,
        tag: formatted.tag,
        urgency: formatted.urgency,
        silent: formatted.silent,
      });
    },
  });
  state.remoteHubs = hubsManager;

  const forwardsManager = new RemoteForwardsManager({
    sessions: hubsManager,
    getDeviceId: (hubId) => hubsManager.store.get(hubId)?.deviceId || hubsManager.deviceKeys.cachedPublicKeyHex(),
    onChanged: (ev) => broadcastForwardsChanged(state, ev),
    // The manual forwards come back once their Hub is connected.
    store: fileRemoteForwardStore(join(userDataDir, REMOTE_FORWARDS_FILE)),
    logger: (line) => console.warn(line),
  });
  forwardsManager.startReaper();
  state.remoteForwards = forwardsManager;

  const profiles = new ProfileWhitelist({
    hub: host,
    userDataDir,
    platform,
    onProfileRemoved: (profileId) => state.browserHost?.clearProfile(profileId),
    onAppsSynced: (apps) => {
      state.browserHost?.applyUserAgentModes();
      state.webAppIcons?.sync(apps);
    },
  });
  state.profileWhitelist = profiles;

  const favicons = new FaviconCache({ dir: join(userDataDir, 'browser-favicons') });
  state.webAppIcons = new WebAppIcons({
    origin,
    cache: new FaviconCache({ dir: join(userDataDir, 'web-app-icons'), iconsOnly: true }),
    // Through the session of the app's own profile, once it is whitelisted.
    fetcherFor: (profile) => {
      const part = profiles.resolve(profile);
      if (!part.ok || !state.browserHost) return undefined;
      state.browserHost.configureSession(part.partition);
      const partSes = session.fromPartition(part.partition);
      return electronIconFetcher((o) => net.request({ ...o, session: partSes }));
    },
    onIcon: (update) => broadcastAppIcon(state, update),
  });

  const browserHost = new BrowserHost({
    origin,
    appName: NAME,
    appSlug: SLUG,
    userAgents: state.browserAgents,
    blockWebAuthn: blocksWebAuthn(platform),
    onAppFavicon: (appId, dataUrl) => state.webAppIcons?.noteFavicon(appId, dataUrl),
    profiles,
    favicons,
    getWindow: (windowId) => adapters.getHostWindow(state, windowId),
    getSession: (part) => adapters.adaptBrowserSession(session.fromPartition(part)),
    createView: (opts) => {
      const raw = new WebContentsView(buildBrowserViewOptions(opts) as WebContentsViewConstructorOptions);
      return adapters.adaptBrowserView(raw);
    },
  });
  state.browserHost = browserHost;
  browserHost.configureSession(BROWSER_PARTITION);

  const browserExtractor = new BrowserExtractor({ host: browserHost, origin });
  const browserCdp = new BrowserCdpController({ host: browserHost, origin });
  state.browserCdp = browserCdp;
  // Each hub reaches only the browser views of its own windows.
  const desktopBrowserBridge = new DesktopBrowserBridge({
    extractor: browserExtractor,
    cdp: browserCdp,
    hubOf: (viewId) => {
      const view = browserHost.getTrackedView(viewId);
      return view ? hubOfWindow(state, view.windowId) : undefined;
    },
  });
  state.desktopBrowserBridge = desktopBrowserBridge;
  desktopBrowserBridge.attachLocalHub(host, DEFAULT_LOCAL_HUB_ID);
  state.remoteBrowserLinks = new RemoteBrowserLinks({ bridge: desktopBrowserBridge });

  state.vscodeHost = new VscodeHost({
    framePreloadPath: state.framePreloadPath,
    getHub: (hubId) => (hubId === DEFAULT_LOCAL_HUB_ID ? host : ensureRemoteHubRouter(state, hubId)?.asVscodeHubEndpoint()),
    getWindow: (windowId) => adapters.getHostWindow(state, windowId),
    getSession: (part) => adapters.adaptVscodeSession(session.fromPartition(part)),
    createView: (webPreferences) => adapters.adaptVscodeView(new WebContentsView({ webPreferences })),
    openExternal,
    getZoomFactor: () => state.zoomFactor,
  });

  const sharedVerifyDeps = {
    platform,
    canPromptTouchID: () => platform === 'darwin' && systemPreferences.canPromptTouchID(),
    promptTouchID: (reason: string) => systemPreferences.promptTouchID(reason),
    hello: helloFor(runPowerShell),
    t: (msgKey: Parameters<typeof translateFor>[1], vars?: Record<string, string>) => translateFor(state, msgKey, vars),
    // The vault's unlock key: the Secure Enclave helper inside the app
    // on macOS, Hello keys on Windows, and this install's secret in the
    // user data.
    ...(platform === 'darwin' && {
      enclave: enclaveFor(helperRunner(helperPath(app.isPackaged ? process.resourcesPath : undefined, app.getAppPath()))),
    }),
    ...(platform === 'win32' && { helloKeys: helloKeysFor(runPowerShell) }),
    unlockStore: unlockStore(userDataDir, safeStorage, { prepare: prepareKeychain }),
  };
  state.verify = verifier(key, {
    ...sharedVerifyDeps,
    purpose: (nonce) => proofPurpose(state, nonce),
  });
  state.remoteVault = new RemoteVaultRouter({
    localVerifier: () => state.verify,
    sessions: hubsManager,
    baseDeps: sharedVerifyDeps,
  });

  if (!app.isPackaged) app.dock?.setIcon(join(app.getAppPath(), 'assets', 'icon.png'));
  // Windows and Linux show these in About (macOS reads its bundle).
  app.setAboutPanelOptions({ applicationName: NAME, applicationVersion: app.getVersion() });
  const rebuildMenu = () => buildAppMenu(state, windows.showMain);
  rebuildMenu();
  const gate = startupGate(() => {
    state.bootGate = undefined;
    if (state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.show();
  });
  state.bootGate = gate;
  const syncWebApps = () => {
    void profiles.sync();
  };
  const followCallbacks = {
    bindings: (b: Parameters<typeof applyBindings>[1]) => applyBindings(state, b, rebuildMenu),
    settings: (s: Parameters<typeof applySettings>[1]) => applySettings(state, s, rebuildMenu),
    webApps: syncWebApps,
  };
  state.stopFollowing = followHub(host, state.keys, followCallbacks);
  windows.createWindow();
  await starting;
  state.serving = true;
  if (state.quitting || state.reportingError) return;
  // Sync whitelisted profile partitions from the built-in Hub and sweep
  // orphaned `profile-*` and `hub-*` directories on startup.
  void profiles.sync();
  void hubsManager.start();
  if (debugPort.kind === 'enabled') {
    const endpoint = readDevToolsEndpoint(userDataDir);
    if (endpoint) process.stderr.write(`[dev] CDP endpoint: ${endpoint.httpUrl}\n`);
  }
  if (devMode.watchBackendDir) {
    const restarter = createDevHubRestarter({
      hub: host,
      getWindows: () => [
        ...(state.mainWindow && !state.mainWindow.isDestroyed() ? [state.mainWindow] : []),
        ...[...state.detachedWindows.values()].map((e) => e.win).filter((w) => !w.isDestroyed()),
      ],
      onReattached: () => {
        state.stopFollowing();
        state.stopFollowing = followHub(host, state.keys, followCallbacks);
      },
      log: (line) => process.stderr.write(line),
    });
    const unwatch = watchBackendSources(devMode.watchBackendDir, (file) => restarter.schedule(file), {
      log: (line) => process.stderr.write(line),
    });
    state.stopDevWatch = () => {
      unwatch();
      restarter.dispose();
    };
  }
  gate.hubReady();
}
