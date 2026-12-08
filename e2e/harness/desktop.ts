// The desktop app (desktop/, unpackaged Electron) on an isolated instance:
// a home of its own (home.ts) as its HOME and the hub's instance
// (<PREFIX>DESKTOP_DEV), its own Chromium profile (--user-data-dir) with the
// mock keychain, so neither the user's app, its profile and instance nor
// their keychain is read or touched; the payloads and the web UI
// scripts/e2e.sh built.
// Its built-in hub runs in a child process over stdio, without a TCP listener.
//
// In E2E remote mode (PLAN.md §2.2), one worker-scoped Electron instance pairs
// with each test's isolated headless backend Hub (`e2e-<random>`) directly via
// that Hub's `client.sock` (through a per-desktop dynamic `ssh` shim that falls
// through to the real system `ssh` for non-registered targets), switches its
// main window to the remote Hub's partition (`persist:hub-<hubId>`), resets
// local UI-side state before each test, and removes the paired Hub on teardown.
//
// close() quits the app, which stops its hub; the instance's node and
// terminal core outlive it and are stopped with the home.

import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { TestHome } from './home';
import type { Instance } from './instance';
import { paths, repoRoot } from './paths';
import { waitFor } from './wait';

export const desktopDir = join(repoRoot, 'desktop');
const readyGatePath = join(repoRoot, 'e2e', 'harness', 'electron-ready-gate.cjs');
/** The origin of the app's local windows. */
export const ORIGIN = `https://${paths.slug}.localhost`;
/** The prefix of the desktop app's environment variables. */
const PREFIX = paths.slug.toUpperCase().replaceAll('-', '_') + '_';
/** The session of the app's local windows (desktop/src/main.ts). */
export const APP_PARTITION = 'persist:app';

export function remoteOriginFor(hubId: string): string {
  return `https://${hubId}.hub.${paths.slug}.localhost`;
}

function electronBinary(): string | undefined {
  try {
    const bin = createRequire(join(desktopDir, 'package.json'))('electron') as unknown;
    return typeof bin === 'string' && existsSync(bin) ? bin : undefined;
  } catch {
    return undefined;
  }
}

function systemSshBinary(): string {
  return ['/usr/bin/ssh', '/usr/local/bin/ssh', '/opt/homebrew/bin/ssh'].find((p) => existsSync(p)) ?? '/usr/bin/ssh';
}

let cachedXvfb: string | null | undefined;
function xvfbBinary(): string | undefined {
  if (cachedXvfb !== undefined) return cachedXvfb ?? undefined;
  const known = ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'].find((p) => existsSync(p));
  if (known) {
    cachedXvfb = known;
    return known;
  }
  const r = spawnSync('which', ['Xvfb'], { encoding: 'utf8' });
  const found = r.status === 0 ? r.stdout.trim() : '';
  cachedXvfb = found || null;
  return cachedXvfb ?? undefined;
}

/** Whether each Electron launch should run on its own private Xvfb display so
 * parallel Playwright workers never share an X11 root window, focus, or pointer. */
function shouldIsolateDisplay(): boolean {
  if (process.platform !== 'linux') return false;
  if (process.env.WAYLAND_DISPLAY || process.env.E2E_ISOLATE_DISPLAY === '0') return false;
  if (!xvfbBinary()) return false;
  return !process.env.DISPLAY || !!process.env.CI || !!process.env.XAUTHORITY?.includes('xvfb-run.');
}

interface PrivateDisplay {
  readonly display: string;
  readonly xauthority: string;
  stop(): Promise<void>;
}

function writeWildcardXauth(path: string): void {
  // X11 Xauthority entry: FamilyWild (0xffff), empty address, empty display
  // number (wildcard), MIT-MAGIC-COOKIE-1, 16 random bytes.
  const name = Buffer.from('MIT-MAGIC-COOKIE-1', 'ascii');
  const cookie = randomBytes(16);
  const buf = Buffer.alloc(2 + 2 + 2 + 2 + name.length + 2 + cookie.length);
  let o = 0;
  buf.writeUInt16BE(0xffff, o);
  o += 2;
  buf.writeUInt16BE(0, o);
  o += 2;
  buf.writeUInt16BE(0, o);
  o += 2;
  buf.writeUInt16BE(name.length, o);
  o += 2;
  name.copy(buf, o);
  o += name.length;
  buf.writeUInt16BE(cookie.length, o);
  o += 2;
  cookie.copy(buf, o);
  writeFileSync(path, buf, { mode: 0o600 });
  chmodSync(path, 0o600);
}

async function startPrivateXvfb(dir: string): Promise<PrivateDisplay | undefined> {
  const bin = xvfbBinary();
  if (!bin) return undefined;
  const xauthority = join(dir, 'Xauthority');
  writeWildcardXauth(xauthority);
  const proc = spawn(bin, ['-displayfd', '3', '-screen', '0', '2200x1300x24', '-nolisten', 'tcp', '-noreset', '-auth', xauthority], {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
  });
  const stderrChunks: string[] = [];
  proc.stderr?.on('data', (d: Buffer) => stderrChunks.push(d.toString()));
  const stop = async (): Promise<void> => {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    const done = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
    try {
      proc.kill('SIGTERM');
    } catch {
      return;
    }
    const killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // already exited
      }
    }, 3_000);
    await done;
    clearTimeout(killTimer);
  };
  try {
    const displayNum = await new Promise<string>((resolve, reject) => {
      const fd3 = proc.stdio[3] as Readable | null;
      if (!fd3) return reject(new Error('Xvfb displayfd pipe missing'));
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`Xvfb timed out starting: ${stderrChunks.join('')}`)), 10_000);
      const finish = (err?: Error, val?: string) => {
        clearTimeout(timer);
        fd3.off('data', onData);
        proc.off('exit', onExit);
        proc.off('error', onError);
        if (err) reject(err);
        else resolve(val!);
      };
      const onData = (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          const num = buf.slice(0, nl).trim();
          if (/^\d+$/.test(num)) finish(undefined, num);
          else finish(new Error(`unexpected Xvfb displayfd output: ${JSON.stringify(buf)}`));
        }
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
        finish(new Error(`Xvfb exited (${code ?? signal}): ${stderrChunks.join('')}`));
      const onError = (err: Error) => finish(err);
      fd3.on('data', onData);
      proc.once('exit', onExit);
      proc.once('error', onError);
    });
    return { display: `:${displayNum}`, xauthority, stop };
  } catch (err) {
    await stop().catch(() => {});
    throw err;
  }
}

function probeDesktop(): string | undefined {
  if (!electronBinary() || !['main.cjs', 'preload.cjs', 'frames.cjs'].every((f) => existsSync(join(desktopDir, 'dist', f))))
    return 'the desktop app is not built: pnpm -C desktop install && pnpm -C desktop build';
  if (!existsSync(paths.hub)) return `the hub binary is not built: ${paths.hub}`;
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !xvfbBinary())
    return 'Electron needs a display';
  return undefined;
}

/** Why the desktop app cannot run here, or undefined when it can. With
 * E2E_REQUIRE_DESKTOP=1 (CI) throws instead so tests fail rather than skip. */
export function desktopUnavailable(): string | undefined {
  const why = probeDesktop();
  if (why && process.env.E2E_REQUIRE_DESKTOP) throw new Error(`E2E_REQUIRE_DESKTOP is set: ${why}`);
  return why;
}

export interface DesktopOptions {
  /** The instance's settings besides BASE_SETTINGS and English. */
  settings?: Record<string, unknown>;
  /** A directory with code-server-<version>-<os>-<arch>.tar.gz, which the
   * hub installs from instead of downloading. */
  codeServerSeed?: string;
  /** More of the app's environment (a proxy's settings). */
  env?: Record<string, string>;
  /** Reuse an existing isolated TestHome (e.g. to verify persistence across app restart). */
  home?: TestHome;
  /** Launch Electron in deterministic 2000×1141 screenshot mode (opaque material, scale factor 1). */
  screenshotMode?: boolean;
  /** Explicit device scale factor for screenshot mode (defaults to 1). */
  scaleFactor?: number;
}

export interface PairedRemote {
  readonly hubId: string;
  readonly target: string;
  readonly devicePubkey: string;
}

export interface CapturedChildView {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly pngBase64: string;
}

/** One of the app's processes (app.getAppMetrics). */
export interface AppProcess {
  pid: number;
  /** Browser (the main process), Utility, Tab, GPU… */
  type: string;
  name: string;
}

/** Whether Electron needs --no-sandbox on Linux (containers or Ubuntu 24.04
 * AppArmor userns restriction without a setuid chrome-sandbox). */
function needsNoSandbox(bin: string | undefined): boolean {
  if (process.platform !== 'linux') return false;
  if (process.env.E2E_ELECTRON_NO_SANDBOX === '1') return true;
  if (existsSync('/.dockerenv')) return true;
  try {
    const restricted = readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1';
    if (!restricted) return false;
    const sandbox = bin ? join(dirname(bin), 'chrome-sandbox') : '';
    const st = sandbox && existsSync(sandbox) ? statSync(sandbox) : undefined;
    return !(st && st.uid === 0 && (st.mode & 0o4000) !== 0);
  } catch {
    return false;
  }
}

/** Installs a per-desktop dynamic `ssh` shim first on PATH. Registered E2E
 * backend Hub targets execute `<slug> pair` / `<slug> dial` directly against
 * the target Hub's isolated HOME and `client.sock`; any non-registered target
 * falls through untouched to the system `ssh` binary. */
function installDynamicSshShim(home: TestHome): string {
  const targetsDir = join(home.dir, 'e2e-ssh-targets');
  mkdirSync(targetsDir, { recursive: true, mode: 0o700 });
  const realSsh = systemSshBinary();
  const script = [
    '#!/bin/sh',
    `targets_dir=${JSON.stringify(targetsDir)}`,
    `real_ssh=${JSON.stringify(realSsh)}`,
    'dispatch_local() {',
    '  while [ "$#" -gt 0 ]; do',
    '    if [ "$1" = "--" ]; then',
    '      shift',
    '      break',
    '    fi',
    '    shift',
    '  done',
    '  [ "$#" -ge 2 ] || return 1',
    '  target="$1"',
    '  shift',
    '  case "$target" in',
    '    */*|""|.|..) return 1 ;;',
    '  esac',
    '  spec="$targets_dir/$target"',
    '  [ -f "$spec" ] || return 1',
    '  remote_home=$(sed -n "1p" "$spec")',
    '  remote_bin=$(sed -n "2p" "$spec")',
    '  [ -n "$remote_home" ] && [ -n "$remote_bin" ] || return 1',
    '  cmd="$*"',
    '  export HOME="$remote_home"',
    '  export PATH="$remote_bin:/usr/bin:/bin:/usr/sbin:/sbin"',
    '  exec /bin/sh -c "$cmd"',
    '}',
    'dispatch_local "$@"',
    'exec "$real_ssh" "$@"',
    '',
  ].join('\n');
  const sshPath = join(home.bin, 'ssh');
  writeFileSync(sshPath, script, { mode: 0o755 });
  chmodSync(sshPath, 0o755);
  return targetsDir;
}

export class Desktop {
  private closed?: Promise<void>;
  /** The app's active main window (updates on hub switch). */
  win: Page;
  /** Currently active hubId in the main window (`'local'` or a remote hubId). */
  activeHubId = 'local';
  readonly screenshotMode: boolean;
  private readonly targetsDir: string;

  private constructor(
    readonly home: TestHome,
    readonly app: ElectronApplication,
    win: Page,
    private readonly log: string[],
    screenshotMode: boolean,
    targetsDir: string,
    private readonly privateDisplay?: PrivateDisplay,
  ) {
    this.win = win;
    this.screenshotMode = screenshotMode;
    this.targetsDir = targetsDir;
  }

  /** Launches the app on a new (or reused) isolated instance and waits for its UI. */
  static async launch(o: DesktopOptions = {}): Promise<Desktop> {
    const why = desktopUnavailable();
    if (why) throw new Error(why);
    const ownedHome = !o.home;
    const screenshotMode = Boolean(o.screenshotMode);
    const defaultSettings: Record<string, unknown> = screenshotMode
      ? { 'appearance.theme': 'dark', 'appearance.language': 'en', 'window.material': 'opaque' }
      : { 'appearance.language': 'en' };
    const home = o.home ?? new TestHome({ ...defaultSettings, ...o.settings });
    const targetsDir = installDynamicSshShim(home);
    let app: ElectronApplication | undefined;
    let privateDisplay: PrivateDisplay | undefined;
    const log: string[] = [];
    try {
      if (shouldIsolateDisplay()) {
        privateDisplay = await startPrivateXvfb(home.dir);
      }
      const display = privateDisplay ? privateDisplay.display : process.env.DISPLAY;
      const xauthority = privateDisplay ? privateDisplay.xauthority : display ? process.env.XAUTHORITY || undefined : undefined;
      const bin = electronBinary();
      const args = ['-r', readyGatePath, desktopDir, `--user-data-dir=${join(home.dir, 'profile')}`, '--use-mock-keychain', '--lang=en-US'];
      if (screenshotMode) {
        args.push('--screenshot-mode', `--force-device-scale-factor=${o.scaleFactor ?? 1}`);
      }
      if (needsNoSandbox(bin)) args.push('--no-sandbox');
      if (process.platform === 'linux') {
        args.push('--disable-dev-shm-usage');
        if (process.env.E2E_DBUS_SESSION_BUS_ADDRESS) {
          args.push('--password-store=gnome-libsecret');
        }
      }
      app = await electron.launch({
        executablePath: bin,
        // The mock keychain: Chromium's own secrets never reach the user's.
        args,
        cwd: home.dir,
        env: home.env({
          [`${PREFIX}DESKTOP_DEV`]: home.name,
          [`${PREFIX}DESKTOP_NO_OPEN`]: '1',
          // No native question waits for a click (unsaved changes when a
          // test ends with an editor modified): answered "Leave".
          [`${PREFIX}DESKTOP_DIALOGS`]: 'leave',
          [`${PREFIX}HUB_BIN`]: paths.hub,
          [`${PREFIX}UI_DIR`]: paths.ui,
          [`${PREFIX}AGENT_DIR`]: paths.agents,
          [`${PREFIX}SEED_DIR`]: o.codeServerSeed,
          ...(screenshotMode ? { [`${PREFIX}SCREENSHOT_MODE`]: '1' } : {}),
          // Use this launch's isolated Xvfb display when headless on Linux so
          // parallel workers never share X11 focus/pointer, else forward the
          // caller's display and Xauthority since HOME is isolated.
          DISPLAY: display,
          XAUTHORITY: xauthority,
          WAYLAND_DISPLAY: privateDisplay ? undefined : process.env.WAYLAND_DISPLAY,
          // Isolated Linux Secret Service bus started by scripts/e2e.sh for
          // Electron safeStorage (never inherits a user's real session bus).
          ...(process.platform === 'linux' && process.env.E2E_DBUS_SESSION_BUS_ADDRESS
            ? { DBUS_SESSION_BUS_ADDRESS: process.env.E2E_DBUS_SESSION_BUS_ADDRESS }
            : {}),
          ...o.env,
        }),
        timeout: 60_000,
      });
      app.process().stderr?.on('data', (d: Buffer) => log.push(d.toString()));
      const win = await app.firstWindow();
      await win.waitForURL(`${ORIGIN}/`, { timeout: 30_000 });
      await win.locator('[role="tablist"]').first().waitFor({ timeout: 30_000 });
      return new Desktop(home, app, win, log, screenshotMode, targetsDir, privateDisplay);
    } catch (e) {
      await app?.close().catch(() => {});
      await privateDisplay?.stop().catch(() => {});
      if (ownedHome) await home.remove().catch(() => {});
      throw new Error(`${(e as Error).message}\napp log:\n${tail(log)}`);
    }
  }

  /** Whether the Electron application process is still alive and its main window open. */
  isAlive(): boolean {
    const proc = this.app.process();
    return proc.exitCode === null && !this.win.isClosed();
  }

  /** The last of what the app wrote to stderr (its hub's log too). */
  logs(): string {
    return tail(this.log);
  }

  /** Registers an isolated backend Hub target so `ssh` invokes `<slug> pair`
   * and `<slug> dial` directly against that Hub's `client.sock`. Keyed by
   * `(instance, home)` so a primary Hub and its `peer()` (which share `name`)
   * never collide when registered on the same `Desktop`. */
  registerRemoteTarget(inst: { name: string; instance?: string; home: string; exe?: string }): string {
    const exe = inst.exe ?? paths.hub;
    const hash = createHash('sha256').update(exe).digest('hex').slice(0, 8);
    const remoteBin = join(this.home.dir, `remote-hub-bin-${hash}`);
    mkdirSync(remoteBin, { recursive: true });
    const linkPath = join(remoteBin, paths.slug);
    if (!existsSync(linkPath)) symlinkSync(exe, linkPath);
    const homeHash = createHash('sha256').update(inst.home).digest('hex').slice(0, 8);
    const target = `e2e-hub-${inst.instance ?? inst.name}-${homeHash}`;
    writeFileSync(join(this.targetsDir, target), `${inst.home}\n${remoteBin}\n`, { mode: 0o600 });
    return target;
  }

  /** Unregisters a previously registered remote Hub target. */
  unregisterRemoteTarget(target: string): void {
    rmSync(join(this.targetsDir, target), { force: true });
  }

  /** Returns this desktop installation's X25519 device public key (64-char hex). */
  async devicePubkey(): Promise<string> {
    const snap = await this.win.evaluate(async () => {
      const sh = (window as unknown as { desktopShell: { hubs: { list(): Promise<{ devicePubkey: string }> } } }).desktopShell;
      return await sh.hubs.list();
    });
    return snap.devicePubkey;
  }

  /** Pairs this desktop client with an isolated backend Hub via its `client.sock`. */
  async pairRemote(inst: Instance, opts: { name?: string; deviceName?: string } = {}): Promise<PairedRemote> {
    const target = this.registerRemoteTarget(inst);
    const pairResult = await this.win.evaluate(
      async ([t, instName, hubName, deviceName]) => {
        const sh = (
          window as unknown as {
            desktopShell: {
              hubs: {
                pairSsh(args: {
                  target: string;
                  instance?: string;
                  name?: string;
                  deviceName?: string;
                }): Promise<
                  | { ok: true; status: 'paired'; hub: { id: string; name: string; state: string } }
                  | { ok: true; status: 'pending_approval'; hubId: string; requestId: string }
                  | { ok: false; error: string; message?: string; stderr?: string }
                >;
                list(): Promise<{ devicePubkey: string }>;
              };
            };
          }
        ).desktopShell;
        const res = await sh.hubs.pairSsh({
          target: t,
          instance: instName,
          name: hubName,
          ...(deviceName ? { deviceName } : {}),
        });
        const snap = await sh.hubs.list();
        return { res, devicePubkey: snap.devicePubkey };
      },
      // `serve.ts` binds `client.sock` under `nodeInstance` (`inst.name`) even
      // for `peer()` hubs, so `<slug> pair/dial --instance` takes `inst.name`.
      [target, inst.name, opts.name ?? inst.instance, opts.deviceName ?? ''] as const,
    );
    if (!pairResult.res.ok || pairResult.res.status !== 'paired') {
      this.unregisterRemoteTarget(target);
      throw new Error(`pairRemote(${inst.name}) failed: ${JSON.stringify(pairResult.res)}\napp log:\n${this.logs()}`);
    }
    return { hubId: pairResult.res.hub.id, target, devicePubkey: pairResult.devicePubkey };
  }

  /** Switches the main window to `'local'` or a paired remote `hubId`, waiting
   * for the replacement window to load its origin and tab strip. */
  async switchHub(hubId: string): Promise<Page> {
    if (this.activeHubId === hubId && !this.win.isClosed()) return this.win;
    const expectedUrl = hubId === 'local' ? `${ORIGIN}/` : `${remoteOriginFor(hubId)}/`;
    const nextWinPromise = this.app.waitForEvent('window', { timeout: 30_000 });
    // Awaited below; never an unhandled rejection when this switch fails first.
    nextWinPromise.catch(() => {});
    let switched: boolean;
    try {
      switched = await this.win.evaluate(async (id) => {
        const sh = (window as unknown as { desktopShell: { hubs: { switchWindowHub(hubId: string): Promise<boolean> } } }).desktopShell;
        return await sh.hubs.switchWindowHub(id);
      }, hubId);
    } catch (e) {
      // The shell destroys the replaced window right after it answers: its
      // answer may not come back. The new window says the switch happened.
      if (!this.win.isClosed()) throw e;
      switched = true;
    }
    if (!switched) throw new Error(`switchWindowHub(${hubId}) returned false\napp log:\n${this.logs()}`);
    const nextWin = await nextWinPromise;
    this.win = nextWin;
    this.activeHubId = hubId;
    await nextWin.waitForURL(expectedUrl, { timeout: 30_000 });
    await nextWin.locator('[role="tablist"]').first().waitFor({ timeout: 30_000 });
    return nextWin;
  }

  /** Pairs with `inst`, switches the main window to that remote Hub, and waits
   * until a machine of it (a peer hub may have no local machine, only its
   * SSH machines) and the statusbar connection indicator show. */
  async connectRemote(inst: Instance, opts: { name?: string; deviceName?: string } = {}): Promise<PairedRemote & { win: Page }> {
    const paired = await this.pairRemote(inst, opts);
    try {
      const win = await this.switchHub(paired.hubId);
      await expect(win.locator('[data-machine-head]').first()).toBeVisible({ timeout: 30_000 });
      await expect(win.locator('.statusbar .conn.on')).toBeVisible({ timeout: 30_000 });
      return { ...paired, win };
    } catch (e) {
      await this.disconnectRemote(paired.hubId, paired.target).catch(() => {});
      throw e;
    }
  }

  /** Closes any extra secondary windows (GUI windows, detached tabs) while
   * keeping the active main window open. */
  async closeExtraWindows(): Promise<void> {
    for (const w of this.app.windows()) {
      if (w === this.win || w.isClosed()) continue;
      await w.close().catch(() => {});
    }
    // Also force-destroy any stubborn secondary BrowserWindows in main process.
    const keepUrl = this.win.isClosed() ? '' : this.win.url();
    await this.app
      .evaluate(({ BrowserWindow }, url) => {
        const all = BrowserWindow.getAllWindows();
        for (const w of all) {
          if (url && !w.isDestroyed() && w.webContents.getURL() === url) continue;
          if (!w.isDestroyed()) w.destroy();
        }
      }, keepUrl)
      .catch(() => {});
  }

  /** Switches back to the local window, removes the paired remote Hub (which
   * closes its hublink session, removes hubs.json entry, and deletes its
   * `persist:hub-<hubId>` partition), and unregisters its SSH shim target. */
  async disconnectRemote(hubId: string, target?: string): Promise<void> {
    try {
      await this.closeExtraWindows();
      if (this.activeHubId !== 'local' && !this.win.isClosed()) {
        await this.switchHub('local');
      }
      if (!this.win.isClosed()) {
        await this.win.evaluate(async (id) => {
          const sh = (window as unknown as { desktopShell: { hubs: { remove(hubId: string): Promise<boolean> } } }).desktopShell;
          await sh.hubs.remove(id);
        }, hubId);
      }
    } finally {
      if (target) this.unregisterRemoteTarget(target);
    }
  }

  /** Resets all local UI-side state (UI settings, keybindings, web apps, and
   * local window storage) on the worker's Electron built-in Hub so each test
   * starts from a clean, deterministic UI state (PLAN.md §2.2). */
  async resetUiState(opts: { screenshotMode?: boolean } = {}): Promise<void> {
    const shot = opts.screenshotMode ?? this.screenshotMode;
    await this.closeExtraWindows();
    if (this.activeHubId !== 'local') {
      await this.switchHub('local');
    }
    await this.win.evaluate(async (isShot) => {
      const r = await fetch('/api/ui/settings');
      if (r.ok) {
        const data = (await r.json()) as { values?: Record<string, { source?: string }> };
        for (const [key, entry] of Object.entries(data.values ?? {})) {
          if (entry?.source === 'global') {
            await fetch(`/api/ui/settings?key=${encodeURIComponent(key)}`, { method: 'DELETE' });
          }
        }
      }
      const setUi = async (key: string, value: unknown) => {
        const res = await fetch('/api/ui/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, value, machine: '' }),
        });
        if (!res.ok) throw new Error(`PUT /api/ui/settings ${key}: ${res.status} ${await res.text()}`);
      };
      await setUi('appearance.language', 'en');
      if (isShot) {
        await setUi('appearance.theme', 'dark');
        await setUi('window.material', 'opaque');
      }

      const kbRes = await fetch('/api/keybindings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([]),
      });
      if (!kbRes.ok) throw new Error(`PUT /api/keybindings: ${kbRes.status} ${await kbRes.text()}`);

      const waRes = await fetch('/api/web-apps', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: 1, apps: [], profiles: [] }),
      });
      if (!waRes.ok) throw new Error(`PUT /api/web-apps: ${waRes.status} ${await waRes.text()}`);
      const sh = (window as unknown as { desktopShell?: { profiles?: { sync(): Promise<unknown> } } }).desktopShell;
      await sh?.profiles?.sync();

      localStorage.clear();
      sessionStorage.clear();
    }, shot);
  }

  /** Sets a UI-owned setting on the desktop's built-in local Hub via the active window. */
  async setUiSetting(key: string, value: unknown): Promise<void> {
    await this.api('PUT', '/api/ui/settings', { key, value, machine: '' });
  }

  /** Replaces keybindings on the desktop's built-in local Hub via the active window. */
  async setKeybindings(rules: unknown[]): Promise<void> {
    await this.api('PUT', '/api/keybindings', rules);
  }

  /** Opens a program window (`/m/<m>/gui/<id>`) from the active window through
   * Electron's native `window.open` handler in the same hub partition and waits
   * for its canvas stage to stream frames. */
  async openGuiWindow(m: string, id: number, opts: { width?: number; height?: number } = {}): Promise<Page> {
    const width = opts.width ?? 1000;
    const height = opts.height ?? 700;
    const path = `/m/${encodeURIComponent(m)}/gui/${id}`;
    const winPromise = this.app.waitForEvent('window', { timeout: 30_000 });
    await this.win.evaluate(
      ([u, w, h]) => {
        window.open(u, '_blank', `width=${w},height=${h}`);
      },
      [path, width, height] as const,
    );
    const gui = await winPromise;
    await expect(gui.locator('.gui-stage canvas').first()).toBeVisible({ timeout: 30_000 });
    await expect(gui.locator('.gui-overlay')).toHaveCount(0, { timeout: 30_000 });
    return gui;
  }

  /** Captures visible child WebContentsViews (native browser / isolated VS Code)
   * currently attached to the active main BrowserWindow. */
  async captureVisibleChildViews(): Promise<CapturedChildView[]> {
    const targetUrl = this.win.url();
    return this.app.evaluate(async ({ BrowserWindow }, url) => {
      type WebContentsLike = {
        isDestroyed(): boolean;
        getURL(): string;
        capturePage(): Promise<{ toPNG(): Buffer }>;
      };
      type ViewLike = {
        webContents?: WebContentsLike;
        getVisible?: () => boolean;
        getBounds?: () => { x: number; y: number; width: number; height: number };
      };
      type WindowLike = {
        isDestroyed(): boolean;
        webContents: WebContentsLike;
        contentView?: { children?: ViewLike[] };
      };
      const win = (BrowserWindow.getAllWindows() as unknown as WindowLike[]).find(
        (w) => !w.isDestroyed() && w.webContents.getURL() === url,
      );
      if (!win) return [];
      const out: Array<{ x: number; y: number; width: number; height: number; pngBase64: string }> = [];
      const children = win.contentView?.children ?? [];
      for (const child of children) {
        const wc = child.webContents;
        if (!wc || wc === win.webContents || wc.isDestroyed()) continue;
        if (child.getVisible && !child.getVisible()) continue;
        const b = child.getBounds?.();
        if (!b || b.width <= 0 || b.height <= 0) continue;
        const img = await wc.capturePage();
        out.push({ x: b.x, y: b.y, width: b.width, height: b.height, pngBase64: img.toPNG().toString('base64') });
      }
      return out;
    }, targetUrl);
  }

  /** Takes a PNG screenshot of the active window, compositing any visible native
   * child WebContentsViews (such as isolated VS Code or Browser views) at their
   * exact window bounds since CDP `Page.captureScreenshot` captures only the host
   * WebContents surface. */
  async captureScreenshot(
    path: string,
    opts: { animations?: 'disabled' | 'allow'; caret?: 'hide' | 'initial'; extraViews?: readonly CapturedChildView[] } = {},
  ): Promise<void> {
    const views = [...(await this.captureVisibleChildViews()), ...(opts.extraViews ?? [])];
    if (views.length > 0) {
      await this.win.evaluate((list) => {
        for (const el of document.querySelectorAll('[data-e2e-native-view-overlay]')) el.remove();
        document.getElementById('e2e-native-view-overlay')?.remove();
        const slots = [...document.querySelectorAll<HTMLElement>('.browser-slot, .code-slot')];
        const used = new Set<HTMLElement>();
        let fallbackRoot: HTMLDivElement | undefined;
        for (const v of list) {
          const slot = slots.find((el) => {
            if (used.has(el)) return false;
            const r = el.getBoundingClientRect();
            return (
              Math.abs(r.left - v.x) <= 2 &&
              Math.abs(r.top - v.y) <= 2 &&
              Math.abs(r.width - v.width) <= 2 &&
              Math.abs(r.height - v.height) <= 2
            );
          });
          const img = document.createElement('img');
          img.setAttribute('data-e2e-native-view-overlay', '1');
          img.src = 'data:image/png;base64,' + v.pngBase64;
          if (slot) {
            used.add(slot);
            img.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none;object-fit:fill';
            slot.append(img);
          } else {
            if (!fallbackRoot) {
              fallbackRoot = document.createElement('div');
              fallbackRoot.id = 'e2e-native-view-overlay';
              fallbackRoot.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:1';
              document.body.append(fallbackRoot);
            }
            img.style.cssText = `position:fixed;left:${v.x}px;top:${v.y}px;width:${v.width}px;height:${v.height}px;display:block;pointer-events:none`;
            fallbackRoot.append(img);
          }
        }
      }, views);
      await this.win.evaluate(() =>
        Promise.all(
          [...document.querySelectorAll<HTMLImageElement>('img[data-e2e-native-view-overlay]')].map((el) => el.decode().catch(() => {})),
        ),
      );
    }
    try {
      await this.win.screenshot({
        path,
        animations: opts.animations ?? 'disabled',
        caret: opts.caret ?? 'hide',
      });
    } finally {
      if (views.length > 0) {
        await this.win
          .evaluate(() => {
            for (const el of document.querySelectorAll('[data-e2e-native-view-overlay]')) el.remove();
            document.getElementById('e2e-native-view-overlay')?.remove();
          })
          .catch(() => {});
      }
    }
  }

  /** A request of the app's active window to its hub (routed by ownership in
   * remote mode: `ui` -> local built-in Hub, `backend` -> remote Hub), its JSON
   * answer; throws on an error status. */
  api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    return this.win.evaluate(
      async ([m, p, b]) => {
        const r = await fetch(p, {
          method: m,
          headers: b === undefined ? {} : { 'Content-Type': 'application/json' },
          body: b === undefined ? undefined : JSON.stringify(b),
        });
        const text = await r.text();
        if (!r.ok) throw new Error(`${m} ${p}: ${r.status} ${text}`);
        return (text ? JSON.parse(text) : undefined) as T;
      },
      [method, path, body] as const,
    );
  }

  /** The local machine's status, undefined while the hub cannot answer. */
  async localStatus(): Promise<string | undefined> {
    const list = await this.api<Array<{ id: string; status: string }>>('GET', '/api/machines').catch(() => undefined);
    return list?.find((m) => m.id === 'local')?.status;
  }

  /** Waits until the local machine is ready and its terminal core runs. */
  async localReady(): Promise<void> {
    await waitFor(async () => (await this.localStatus()) === 'ready', { what: 'the local machine', timeout: 60_000 });
    await this.api('POST', '/api/m/local/hc/start');
    await waitFor(async () => (await this.api<{ running: boolean }>('GET', '/api/m/local/hc')).running, {
      what: 'the terminal core',
      timeout: 30_000,
    });
  }

  /** What a channel of the window to path (desktopChannels, as the UI
   * opens its WebSockets) brings until it closes or timeoutMs pass, as
   * text. */
  channelText(path: string, timeoutMs = 15_000): Promise<string> {
    return this.win.evaluate(
      ([p, ms]) =>
        new Promise<string>((resolve) => {
          const channels = (window as unknown as { desktopChannels: { open(p: string, protocols: string[]): string } }).desktopChannels;
          const id = channels.open(p, []);
          addEventListener('message', (ev: MessageEvent) => {
            if ((ev.data as Record<string, unknown> | null)?.desktopChannelPort !== id) return;
            const port = ev.ports[0];
            let text = '';
            const done = () => {
              port.close();
              resolve(text);
            };
            port.onmessage = (e) => {
              const d = e.data as unknown;
              if (typeof d === 'string') text += d;
              else if (d instanceof ArrayBuffer || ArrayBuffer.isView(d)) text += new TextDecoder().decode(d as ArrayBuffer);
              else if ((d as { t?: string } | null)?.t === 'close') done();
            };
            setTimeout(done, ms);
          });
        }),
      [path, timeoutMs] as const,
    );
  }

  /** Saves what the app's windows download into dir, without a dialog. */
  async saveDownloadsTo(dir: string): Promise<void> {
    const partition = this.activeHubId === 'local' ? APP_PARTITION : `persist:hub-${this.activeHubId}`;
    await this.app.evaluate(
      ({ session }, [d, part]) => {
        type Item = { setSavePath(path: string): void; getFilename(): string };
        session.fromPartition(part).on('will-download', (_e: unknown, item: Item) => item.setSavePath(`${d}/${item.getFilename()}`));
      },
      [dir, partition] as const,
    );
  }

  /** The app's processes. */
  processes(): Promise<AppProcess[]> {
    type Metric = { pid: number; type: string; serviceName?: string; name?: string };
    return this.app.evaluate(({ app: a }) =>
      a.getAppMetrics().map((m: Metric) => ({ pid: m.pid, type: m.type, name: m.name || m.serviceName || '' })),
    );
  }

  /** The spawned hub process (`<slug> desktop`); waits for one other than
   * not (the one that crashed). */
  hubPid(not?: number): Promise<number> {
    return waitFor(
      async () => {
        const pid = await this.app.evaluate(() => (globalThis as { __hubPid?: () => number | undefined }).__hubPid?.());
        return typeof pid === 'number' && pid !== not ? pid : undefined;
      },
      { what: "the hub's process", timeout: 30_000 },
    );
  }

  /** Quits the app (which stops its hub) and, unless `keepHome` is set, stops
   * the instance's node and terminal core and removes the home; once. */
  close(opts: { keepHome?: boolean } = {}): Promise<void> {
    this.closed ??= (async () => {
      await this.app.close().catch(() => {});
      await this.privateDisplay?.stop().catch(() => {});
      if (!opts.keepHome) await this.home.remove();
    })();
    return this.closed;
  }
}

const tail = (log: string[]) => log.join('').slice(-6000);

/** What a process listens on over TCP (lsof, falling back on Linux to ss
 * and /proc/net/tcp when lsof is not installed), one line each. */
export function tcpListeners(pid: number): string[] {
  const r = spawnSync('lsof', ['-nP', '-a', '-iTCP', '-sTCP:LISTEN', '-p', String(pid)], { encoding: 'utf8' });
  if (!r.error && typeof r.stdout === 'string') {
    return r.stdout
      .split('\n')
      .slice(1)
      .filter((l) => l.trim());
  }
  if (process.platform !== 'linux') {
    throw new Error(`lsof failed: ${r.error?.message ?? `exit ${r.status}`}`);
  }
  const ss = spawnSync('ss', ['-H', '-ltnp'], { encoding: 'utf8' });
  if (!ss.error && typeof ss.stdout === 'string') {
    const tag = `pid=${pid},`;
    return ss.stdout
      .split('\n')
      .filter((l) => l.includes(tag))
      .map((l) => {
        const local = l.trim().split(/\s+/)[3] ?? l.trim();
        return `${local} (LISTEN)`;
      });
  }
  return procTcpListeners(pid);
}

/** Parses /proc/<pid>/fd and /proc/net/tcp{,6} for listening TCP sockets. */
function procTcpListeners(pid: number): string[] {
  const inodes = new Set<string>();
  try {
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (m) inodes.add(m[1]);
      } catch {
        // fd closed meanwhile
      }
    }
  } catch {
    return [];
  }
  if (!inodes.size) return [];
  const out: string[] = [];
  for (const [file, v6] of [
    ['/proc/net/tcp', false],
    ['/proc/net/tcp6', true],
  ] as const) {
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10 || f[3] !== '0A' || !inodes.has(f[9])) continue;
      const [hexIp, hexPort] = f[1].split(':');
      const port = parseInt(hexPort, 16);
      const host = v6
        ? hexIp === '00000000000000000000000001000000'
          ? '[::1]'
          : `[${hexIp}]`
        : [6, 4, 2, 0].map((i) => parseInt(hexIp.slice(i, i + 2), 16)).join('.');
      out.push(`${host}:${port} (LISTEN)`);
    }
  }
  return out;
}
