import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { nativeDevFile } from '../../backend/shared/lib/nativefile';
import {
  nodePort,
  serveChannel,
  serveRequest,
  type HubStart,
  type NodePort,
  type Port,
  type ToHub,
} from '../../backend/hosts/desktop/bridge';
import { muxChild } from '../../backend/hosts/desktop/mux';
import { SLUG } from '../../backend/shared/lib/brand';
import {
  channelHead,
  ENV_PREFIX,
  HubHost,
  hubEnv,
  hubInstance,
  hubSpawnSpec,
  DesktopError,
  isChannelId,
  nodeInstance,
  resolveRtcBin,
  stdioChild,
  userHome,
  verifyKey,
  type HubChild,
  type HubSpawner,
} from './hub';
import { APP_HOST, APP_ORIGIN } from './origin';

test('development is isolated; packaged mode has its own instance', () => {
  assert.equal(hubInstance(false, 'e3'), 'desktop');
  assert.equal(hubInstance(true, undefined), 'dev');
  assert.equal(hubInstance(true, '1'), 'dev');
  assert.equal(hubInstance(true, 'e3'), 'e3');
  for (const bad of ['E3', '-x', 'a b', '../x', 'x'.repeat(33), 'desktop'])
    assert.throws(
      () => hubInstance(true, bad),
      (e: unknown) => e instanceof DesktopError && e.key === 'desktop.badInstance',
    );
  // The app's machines are the default instance's, shared with a server's
  // hubs; a development instance keeps its own.
  assert.equal(nodeInstance('desktop'), '');
  assert.equal(nodeInstance('dev'), 'dev');
});

test('userHome honors absolute $HOME (%USERPROFILE% on Windows) and falls back otherwise', () => {
  for (const p of ['darwin', 'linux'] as const) {
    assert.equal(userHome({ HOME: '/tmp/isolated' }, '/Users/real', p), '/tmp/isolated');
    assert.equal(userHome({ HOME: '' }, '/Users/real', p), '/Users/real');
    assert.equal(userHome({ HOME: 'relative/home' }, '/Users/real', p), '/Users/real');
    assert.equal(userHome({}, '/Users/real', p), '/Users/real');
  }
  assert.equal(userHome({ USERPROFILE: 'C:\\Users\\isolated' }, 'C:\\Users\\real', 'win32'), 'C:\\Users\\isolated');
  assert.equal(userHome({ USERPROFILE: 'relative' }, 'C:\\Users\\real', 'win32'), 'C:\\Users\\real');
  assert.equal(userHome({ HOME: '/tmp/ignored' }, 'C:\\Users\\real', 'win32'), 'C:\\Users\\real');
});

test('PATH gains the usual installations on macOS and Linux; Windows keeps its own; foreign Bun vars are stripped', () => {
  for (const p of ['darwin', 'linux'] as const) {
    assert.ok(hubEnv({ PATH: '/custom/bin' }, '/home/test', p).PATH?.startsWith('/custom/bin'));
    assert.ok(hubEnv({ PATH: '/custom/bin' }, '/home/test', p).PATH?.includes('/home/test/.local/bin'));
    assert.ok(hubEnv({}, '/Users/test', p).PATH?.includes('/opt/homebrew/bin'));
  }
  const env = { Path: 'C:\\Windows\\System32' };
  assert.deepEqual(hubEnv(env, 'C:\\Users\\test', 'win32'), env);
  // Nothing that switches the proxy on for every program the hub starts
  // (the hub sets its own, backend/shared/lib/proxy.ts), and no Bun CLI /
  // preload / inspector / config variables inherited from the parent shell.
  for (const p of ['darwin', 'linux', 'win32'] as const) {
    const out = hubEnv(
      {
        HTTPS_PROXY: 'http://proxy:3128',
        BUN_BE_BUN: '1',
        BUN_OPTIONS: '--preload=/tmp/evil.js',
        BUN_INSPECT: 'ws://127.0.0.1:6499/',
        BUN_INSPECT_PRELOAD: '/tmp/ preload.js',
        BUN_CONFIG_VERBOSE_FETCH: 'curl',
      },
      '/home/test',
      p,
    );
    assert.equal(out.NODE_USE_ENV_PROXY, undefined);
    assert.equal(out.HTTPS_PROXY, 'http://proxy:3128');
    assert.equal(out.BUN_BE_BUN, undefined);
    assert.equal(out.BUN_OPTIONS, undefined);
    assert.equal(out.BUN_INSPECT, undefined);
    assert.equal(out.BUN_INSPECT_PRELOAD, undefined);
    assert.equal(out.BUN_CONFIG_VERBOSE_FETCH, undefined);
  }
});

test("the app's origin: https under .localhost, named after the product", () => {
  assert.equal(APP_HOST, `${SLUG}.localhost`);
  assert.equal(APP_ORIGIN, `https://${SLUG}.localhost`);
});

test('the key of the system prompts: 32 random bytes as hex, for one launch', () => {
  const key = verifyKey();
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.notEqual(verifyKey(), key);
  assert.equal(
    verifyKey((n) => Buffer.alloc(n, 2)),
    '02'.repeat(32),
  );
});

const START: HubStart = {
  instance: 'e2e-x',
  nodeInstance: 'e2e-x',
  localMachineOnly: true,
  origin: APP_ORIGIN,
  verifyKey: 'k'.repeat(64),
  payload: '/p',
};

type Behavior = 'ready' | 'failed' | 'silent';

/** A utility process in this one: it answers start as told, serves
 * requests and channels with the bridge, exits on stop. */
class FakeChild extends EventEmitter implements HubChild {
  readonly stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
  readonly got: ToHub[] = [];
  killed = false;
  constructor(
    private readonly behavior: Behavior,
    private readonly answer: (req: Request) => Promise<Response>,
    private readonly stopping: 'exit' | 'stay' = 'exit',
  ) {
    super();
  }
  postMessage(m: ToHub, transfer: unknown[] = []): void {
    this.got.push(m);
    const port = transfer[0] as MessagePort | undefined;
    setImmediate(() => {
      if (m.t === 'start') {
        (this.stderr as unknown as EventEmitter).emit('data', Buffer.from('hub: starting\n'));
        if (this.behavior === 'ready') this.emit('message', { t: 'ready' });
        if (this.behavior === 'failed') {
          // As the utility process does: it says why, then exits.
          this.emit('message', { t: 'failed', message: 'no payloads' });
          setImmediate(() => this.exit(1));
        }
      } else if (m.t === 'request' && port) void serveRequest(nodePort(port), m.head, this.answer);
      else if (m.t === 'channel' && port)
        void serveChannel(nodePort(port), m.head, async (_req, upgrade) => upgrade((ch) => ({ message: (d) => ch.send(d) })));
      else if (m.t === 'stop' && this.stopping === 'exit') this.exit(0);
    });
  }
  exit(code: number): void {
    this.emit('exit', code);
  }
  kill(): boolean {
    this.killed = true;
    setImmediate(() => this.exit(-1));
    return true;
  }
}

function spawner(
  behaviors: Behavior[],
  answer = async (req: Request) => Response.json({ url: req.url, host: req.headers.get('host') }),
  stopping: 'exit' | 'stay' = 'exit',
) {
  const children: FakeChild[] = [];
  const s: HubSpawner = {
    fork() {
      const child = new FakeChild(behaviors[Math.min(children.length, behaviors.length - 1)], answer, stopping);
      children.push(child);
      return child;
    },
    pair() {
      const { port1, port2 } = new MessageChannel();
      // Ports left open do not keep the test's process alive.
      port1.unref();
      port2.unref();
      return [port1, port2];
    },
    port: (end) => nodePort(end as NodePort),
  };
  return { s, children };
}

test('the hub starts with what the main process holds for it, and answers the shell’s own requests', async () => {
  const { s, children } = spawner(['ready']);
  const logged: string[] = [];
  const host = new HubHost({ spawner: s, start: START, lost: () => assert.fail('lost'), log: (t) => logged.push(t) });
  await host.start();
  assert.deepEqual(children[0].got[0], { t: 'start', start: START });
  const res = await host.fetch('/api/settings');
  assert.deepEqual(await res.json(), { url: `${APP_ORIGIN}/api/settings`, host: APP_HOST });
  assert.match(host.diagnostics, /hub: starting/);
  assert.deepEqual(logged, ['hub: starting\n']);
  await host.stop();
});

test("a window's request reaches the hub with the origin of the page that made it as its Origin, in place of its own", async () => {
  const { s } = spawner(['ready'], async (req) => Response.json({ origin: req.headers.get('origin') }));
  const host = new HubHost({ spawner: s, start: START, lost: () => assert.fail('lost') });
  await host.start();
  const origin = async (made: string | undefined, header?: string) =>
    (
      (await (await host.request(new Request(`${APP_ORIGIN}/api/config`, { headers: header ? { Origin: header } : {} }), made)).json()) as {
        origin: string | null;
      }
    ).origin;
  assert.equal(await origin(APP_ORIGIN), APP_ORIGIN);
  // A sandboxed frame's, another site's: the guard refuses them.
  assert.equal(await origin('null'), 'null');
  assert.equal(await origin('https://example.com', APP_ORIGIN), 'https://example.com');
  // One the browser or the shell started carries none.
  assert.equal(await origin(undefined, 'https://example.com'), null);
  assert.equal(((await (await host.fetch('/api/config')).json()) as { origin: string | null }).origin, null);
  await host.stop();
});

test('a hub that cannot start fails the start, and is not started again', async () => {
  const failed = spawner(['failed']);
  const host = new HubHost({ spawner: failed.s, start: START, lost: () => {} });
  await assert.rejects(
    host.start(),
    (e: unknown) => e instanceof DesktopError && e.key === 'desktop.hubFailed' && e.detail === 'no payloads',
  );
  // Stopping a hub that is gone ends at once.
  await host.stop();
  const silent = spawner(['silent']);
  const slow = new HubHost({ spawner: silent.s, start: START, lost: () => {}, startMs: 30 });
  await assert.rejects(slow.start(), (e: unknown) => e instanceof DesktopError && e.key === 'desktop.hubTimeout');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(silent.children[0].killed, true);
  assert.equal(silent.children.length, 1);
});

test('a crash restarts the hub, the requests meanwhile wait for it; crashing on and on gives up', async () => {
  const { s, children } = spawner(['ready']);
  let now = 0;
  const lost: DesktopError[] = [];
  const host = new HubHost({ spawner: s, start: START, lost: (e) => lost.push(e), maxRestarts: 2, restartWindowMs: 1000, now: () => now });
  await host.start();
  children[0].exit(9);
  const res = await host.fetch('/x');
  assert.equal(res.status, 200);
  assert.equal(children.length, 2);
  assert.deepEqual(children[1].got[0], { t: 'start', start: START });
  children[1].exit(9);
  await host.fetch('/x');
  children[2].exit(9);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(lost.length, 1);
  assert.equal(lost[0].key, 'desktop.hubLost');
  assert.equal((await host.fetch('/x')).status, 503);
  // Crashes far apart are each restarted.
  const again = spawner(['ready']);
  const lasting = new HubHost({
    spawner: again.s,
    start: START,
    lost: () => assert.fail('lost'),
    maxRestarts: 1,
    restartWindowMs: 1000,
    now: () => now,
  });
  await lasting.start();
  for (let i = 0; i < 4; i++) {
    now += 2000;
    again.children.at(-1)!.exit(1);
    assert.equal((await lasting.fetch('/x')).status, 200);
  }
});

test('channels: a frame’s end goes to the hub once it serves; the shell’s own', async () => {
  const { s, children } = spawner(['ready']);
  const host = new HubHost({ spawner: s, start: START, lost: () => {} });
  await host.start();
  const got: unknown[] = [];
  const ch = host.channel('/ws', { open: () => ch.send('ping'), message: (d) => got.push(d) });
  await new Promise<void>((r) => {
    const t = setInterval(() => got.length && (clearInterval(t), r()), 2);
  });
  assert.deepEqual(got, ['ping']);
  const sent = children[0].got.find((m) => m.t === 'channel');
  assert.deepEqual(sent, {
    t: 'channel',
    head: {
      url: `${APP_ORIGIN}/ws`,
      headers: [
        ['host', APP_HOST],
        ['upgrade', 'websocket'],
        ['connection', 'Upgrade'],
      ],
    },
  });
  ch.close();
  await host.stop();
  // A stopped hub refuses the frame's channel on its end.
  const { port1, port2 } = new MessageChannel();
  port1.unref();
  port2.unref();
  const closed = new Promise((r) => port2.once('message', r));
  await host.connect({ url: `${APP_ORIGIN}/ws`, headers: [] }, port1);
  assert.deepEqual(await closed, { t: 'close', code: 1006, reason: 'the hub is not running' });
  port2.close();
});

test('stop asks the hub to stop; one that stays is killed after the deadline', async () => {
  const graceful = spawner(['ready']);
  const a = new HubHost({ spawner: graceful.s, start: START, lost: () => {} });
  await a.start();
  await a.stop();
  assert.equal(graceful.children[0].got.at(-1)?.t, 'stop');
  assert.equal(graceful.children[0].killed, false);
  assert.equal(a.stop(), a.stop());
  const stuck = spawner(['ready'], undefined, 'stay');
  const b = new HubHost({ spawner: stuck.s, start: START, lost: () => assert.fail('a stop is no crash') });
  await b.start();
  await b.stop(30);
  assert.equal(stuck.children[0].killed, true);
  assert.equal(stuck.children.length, 1);
});

test("a frame's channel: of the app's origin, a path of it, WebSocket subprotocols", () => {
  assert.deepEqual(channelHead(APP_ORIGIN, '/m/local/code/x?t=1', ['a', 'b']), {
    url: `${APP_ORIGIN}/m/local/code/x?t=1`,
    headers: [
      ['host', APP_HOST],
      ['origin', APP_ORIGIN],
      ['upgrade', 'websocket'],
      ['connection', 'Upgrade'],
      ['sec-websocket-protocol', 'a, b'],
    ],
  });
  for (const origin of [undefined, 'https://example.com', 'null', `http://${APP_HOST}`])
    assert.equal(channelHead(origin, '/ws', []), undefined);
  for (const path of ['ws', '//evil.example/ws', 'https://evil.example/', 3, '/x'.repeat(5000)])
    assert.equal(channelHead(APP_ORIGIN, path, []), undefined, String(path));
  for (const protocols of [undefined, 'a', ['a b'], [1], Array(17).fill('a')])
    assert.equal(channelHead(APP_ORIGIN, '/ws', protocols), undefined);
  assert.ok(isChannelId('0123456789abcdef0123456789abcdef'));
  for (const id of ['', 'short', 'has space here', 3, 'x'.repeat(65)]) assert.equal(isChannelId(id), false);
});

test('stdioChild triggers hub recovery when stdout closes while the child process is still alive', async () => {
  class FakeProc extends EventEmitter {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    readonly pid: number;
    killedWith?: string;
    constructor(pid: number) {
      super();
      this.pid = pid;
      const side = muxChild(this.stdin, this.stdout);
      side.on('message', (e) => {
        const m = e.data as ToHub;
        const p = e.ports[0] as Port | undefined;
        if (m.t === 'start') side.postMessage({ t: 'ready' });
        else if (m.t === 'request' && p) {
          if (m.head.url.endsWith('/hang')) return; // stays in-flight until stdout breaks
          void serveRequest(p, m.head, async () => Response.json({ pid: this.pid }));
        } else if (m.t === 'stop') {
          this.stdout.end();
          setImmediate(() => {
            this.exitCode = 0;
            this.emit('close', 0, null);
          });
        }
      });
    }
    kill(signal = 'SIGTERM'): boolean {
      this.killedWith = signal;
      this.signalCode = signal as NodeJS.Signals;
      setImmediate(() => this.emit('close', null, signal));
      return true;
    }
  }

  const procs: FakeProc[] = [];
  const s: HubSpawner = {
    fork() {
      const p = new FakeProc(1000 + procs.length);
      procs.push(p);
      return stdioChild(p as unknown as ChildProcess, (end) => nodePort(end as NodePort));
    },
    pair() {
      const { port1, port2 } = new MessageChannel();
      port1.unref();
      port2.unref();
      return [port1, port2];
    },
    port: (end) => nodePort(end as NodePort),
  };

  const host = new HubHost({ spawner: s, start: START, lost: () => assert.fail('lost') });
  await host.start();
  assert.deepEqual(await (await host.fetch('/ok')).json(), { pid: 1000 });

  // Start an in-flight request, then close stdout WITHOUT exiting the child:
  // the hanging request resolves 502 instead of hanging, the orphaned child
  // is killed, and HubHost restarts onto pid 1001.
  const hanging = host.fetch('/hang');
  await new Promise((r) => setTimeout(r, 10));
  procs[0]!.stdout.end();
  assert.equal((await hanging).status, 502);
  assert.equal(procs[0]!.killedWith, 'SIGKILL');

  const recovered = await host.fetch('/ok');
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { pid: 1001 });

  // Graceful stop lets stdout close without SIGKILLing the stopping child.
  await host.stop();
  assert.equal(procs[1]!.killedWith, undefined);
});

test('HubHost.restart stops the old child before spawning a new one, skips crash budget, and recovers from failed dev boots', async () => {
  const events: string[] = [];
  let seq = 0;
  let nextBehavior: Behavior = 'ready';
  const children: FakeChild[] = [];
  const s: HubSpawner = {
    fork() {
      const id = ++seq;
      events.push(`fork:${id}`);
      const child = new FakeChild(nextBehavior, async () => Response.json({ id }));
      child.on('exit', () => events.push(`exit:${id}`));
      children.push(child);
      return child;
    },
    pair() {
      const { port1, port2 } = new MessageChannel();
      port1.unref();
      port2.unref();
      return [port1, port2];
    },
    port: (end) => nodePort(end as NodePort),
  };

  let lostCalled = 0;
  const host = new HubHost({ spawner: s, start: START, lost: () => lostCalled++, maxRestarts: 1, restartWindowMs: 60_000 });
  await host.start();
  assert.deepEqual(await (await host.fetch('/id')).json(), { id: 1 });

  // Multiple deliberate restarts never trip maxRestarts and always stop the old child before forking the replacement.
  for (let i = 2; i <= 4; i++) {
    const restarting = host.restart();
    const pendingReq = host.fetch('/id');
    await restarting;
    assert.deepEqual(await (await pendingReq).json(), { id: i });
  }
  assert.equal(lostCalled, 0);
  // Every fork after #1 occurs strictly after the previous child exited (hub lock handoff).
  assert.ok(events.indexOf('exit:1') < events.indexOf('fork:2'), events.join(', '));
  assert.ok(events.indexOf('exit:2') < events.indexOf('fork:3'), events.join(', '));
  assert.ok(events.indexOf('exit:3') < events.indexOf('fork:4'), events.join(', '));

  // A syntax-error boot failure during restart rejects restart() without calling lost(), and a subsequent restart recovers.
  nextBehavior = 'failed';
  await assert.rejects(host.restart(), (e: unknown) => e instanceof DesktopError && e.key === 'desktop.hubFailed');
  assert.equal(lostCalled, 0);
  assert.equal((await host.fetch('/id')).status, 503);

  nextBehavior = 'ready';
  await host.restart();
  assert.deepEqual(await (await host.fetch('/id')).json(), { id: 6 });
  assert.equal(lostCalled, 0);

  // A runtime crash AFTER a successful restart still triggers normal crash recovery.
  children.at(-1)!.exit(9);
  assert.deepEqual(await (await host.fetch('/id')).json(), { id: 7 });

  // Calling stop() while restart() is stopping the old child cancels the restart without spawning another child.
  const beforeStopCount = children.length;
  const abortedRestart = host.restart();
  await host.stop();
  await assert.rejects(abortedRestart, (e: unknown) => e instanceof DesktopError && e.key === 'desktop.hubLost');
  assert.equal(children.length, beforeStopCount);
});

test('HubHost.restart cancels a pending crash-backoff retry without forking a duplicate child', async () => {
  let seq = 0;
  const children: FakeChild[] = [];
  const s: HubSpawner = {
    fork() {
      const id = ++seq;
      const child = new FakeChild('ready', async () => Response.json({ id }));
      children.push(child);
      return child;
    },
    pair() {
      const { port1, port2 } = new MessageChannel();
      port1.unref();
      port2.unref();
      return [port1, port2];
    },
    port: (end) => nodePort(end as NodePort),
  };

  const host = new HubHost({ spawner: s, start: START, lost: () => assert.fail('lost'), maxRestarts: 3, restartWindowMs: 60_000 });
  await host.start();
  assert.equal(children.length, 1);

  // Crash schedules a backoff timer (~80-120 ms). Trigger restart() immediately while that timer is pending.
  children[0].exit(9);
  const waitingReq = host.fetch('/id');
  await host.restart();
  // Give the cancelled backoff microtask / timer window a chance to misfire if broken.
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(children.length, 2, 'only one replacement child should be forked');
  assert.deepEqual(await (await waitingReq).json(), { id: 2 });
  assert.deepEqual(await (await host.fetch('/id')).json(), { id: 2 });

  await host.stop();
});

test('resolveRtcBin follows ENV -> hub sibling -> dev dist/native priority across platforms and degrades gracefully', () => {
  const rtcEnvKey = `${ENV_PREFIX}RTC_BIN`;
  const envPath = `/custom/${SLUG}-rtc`;
  const macHubBin = `/Applications/App.app/Contents/Helpers/${SLUG}`;
  const macSibling = `/Applications/App.app/Contents/Helpers/${SLUG}-rtc`;
  const devPath = '/repo/dist/native/rtc-darwin-arm64';

  // 1. Explicit env var wins when present and existing.
  assert.equal(
    resolveRtcBin({
      env: { [rtcEnvKey]: `  ${envPath}  ` },
      hubBin: macHubBin,
      repoRoot: '/repo',
      isPackaged: false,
      platform: 'darwin',
      arch: 'arm64',
      exists: (p) => p === envPath || p === macSibling || p === devPath,
    }),
    envPath,
  );

  // 2. Missing or blank env var falls through to bundled sibling next to hub executable.
  assert.equal(
    resolveRtcBin({
      env: { [rtcEnvKey]: '/missing/rtc' },
      hubBin: macHubBin,
      repoRoot: '/repo',
      isPackaged: false,
      platform: 'darwin',
      arch: 'arm64',
      exists: (p) => p === macSibling || p === devPath,
    }),
    macSibling,
  );
  assert.equal(
    resolveRtcBin({
      env: { [rtcEnvKey]: '   ' },
      hubBin: `/opt/app/resources/bin/${SLUG}`,
      repoRoot: '/repo',
      isPackaged: true,
      platform: 'linux',
      exists: (p) => p === `/opt/app/resources/bin/${SLUG}-rtc`,
    }),
    `/opt/app/resources/bin/${SLUG}-rtc`,
  );

  // 3. Windows uses .exe extension and win32 path semantics.
  const winHubBin = `C:\\Program Files\\App\\resources\\bin\\${SLUG}.exe`;
  const winSibling = `C:\\Program Files\\App\\resources\\bin\\${SLUG}-rtc.exe`;
  const winDev = 'C:\\repo\\dist\\native\\rtc-windows-amd64.exe';
  assert.equal(
    resolveRtcBin({
      env: {},
      hubBin: winHubBin,
      repoRoot: 'C:\\repo',
      isPackaged: true,
      platform: 'win32',
      arch: 'x64',
      exists: (p) => p === winSibling,
    }),
    winSibling,
  );
  assert.equal(
    resolveRtcBin({
      env: {},
      hubBin: winHubBin,
      repoRoot: 'C:\\repo',
      isPackaged: false,
      platform: 'win32',
      arch: 'x64',
      exists: (p) => p === winDev,
    }),
    winDev,
  );

  // 4. Dev fallback is used when unpackaged, but skipped when packaged.
  assert.equal(
    resolveRtcBin({
      env: {},
      hubBin: macHubBin,
      repoRoot: '/repo',
      isPackaged: false,
      platform: 'darwin',
      arch: 'arm64',
      exists: (p) => p === devPath,
    }),
    devPath,
  );
  assert.equal(
    resolveRtcBin({
      env: {},
      hubBin: macHubBin,
      repoRoot: '/repo',
      isPackaged: true,
      platform: 'darwin',
      arch: 'arm64',
      exists: (p) => p === devPath,
    }),
    undefined,
  );

  // 5. Returns undefined cleanly when absent everywhere.
  assert.equal(
    resolveRtcBin({
      env: {},
      hubBin: macHubBin,
      repoRoot: '/repo',
      isPackaged: false,
      platform: 'darwin',
      arch: 'arm64',
      exists: () => false,
    }),
    undefined,
  );
});

test('resolveRtcBin checks real regular files on disk and HubHost forwards optional rtcBin in HubStart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-rtc-bin-'));
  try {
    const binName = nativeDevFile('rtc');
    const webrtcDir = join(dir, 'dist', 'native');
    mkdirSync(webrtcDir, { recursive: true });
    // A directory at the candidate path must not be mistaken for a binary.
    const fakeDirAsEnv = join(dir, 'not-a-file');
    mkdirSync(fakeDirAsEnv);
    assert.equal(
      resolveRtcBin({
        env: { [`${ENV_PREFIX}RTC_BIN`]: fakeDirAsEnv },
        repoRoot: dir,
        isPackaged: false,
      }),
      undefined,
    );

    const rtcPath = join(webrtcDir, binName);
    writeFileSync(rtcPath, '#!/bin/sh\n');
    const resolved = resolveRtcBin({ env: {}, repoRoot: dir, isPackaged: false });
    assert.equal(resolved, rtcPath);

    // HubHost forwards rtcBin in HubStart when found.
    const withRtc = spawner(['ready']);
    const startWithRtc: HubStart = { ...START, ...(resolved ? { rtcBin: resolved } : {}) };
    const hostA = new HubHost({ spawner: withRtc.s, start: startWithRtc, lost: () => assert.fail('lost') });
    await hostA.start();
    assert.deepEqual(withRtc.children[0].got[0], { t: 'start', start: { ...START, rtcBin: rtcPath } });
    await hostA.stop();

    // HubHost starts cleanly without rtcBin when absent (graceful degradation).
    const absent = resolveRtcBin({ env: {}, repoRoot: join(dir, 'empty'), isPackaged: false });
    assert.equal(absent, undefined);
    const withoutRtc = spawner(['ready']);
    const startWithoutRtc: HubStart = { ...START, ...(absent ? { rtcBin: absent } : {}) };
    const hostB = new HubHost({ spawner: withoutRtc.s, start: startWithoutRtc, lost: () => assert.fail('lost') });
    await hostB.start();
    assert.deepEqual(withoutRtc.children[0].got[0], { t: 'start', start: START });
    await hostB.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hubSpawnSpec passes through on macOS/Windows and closes inherited fds >= 3 on Linux', async () => {
  assert.deepEqual(hubSpawnSpec('/opt/hub-bin', ['desktop', '--flag'], 'darwin'), {
    command: '/opt/hub-bin',
    args: ['desktop', '--flag'],
  });
  assert.deepEqual(hubSpawnSpec('C:\\hub.exe', ['desktop'], 'win32'), {
    command: 'C:\\hub.exe',
    args: ['desktop'],
  });

  const linux = hubSpawnSpec('/opt/hub-bin', ['desktop', 'arg with space $HOME'], 'linux', (p) => p === '/bin/bash');
  assert.equal(linux.command, '/bin/bash');
  assert.equal(linux.args[0], '-c');
  assert.equal(linux.args[2], 'bash');
  assert.deepEqual(linux.args.slice(3), ['/opt/hub-bin', 'desktop', 'arg with space $HOME']);
  assert.deepEqual(
    hubSpawnSpec('/opt/hub-bin', ['desktop'], 'linux', () => false),
    { command: '/opt/hub-bin', args: ['desktop'] },
  );

  if (process.platform === 'linux') {
    const dir = mkdtempSync(join(tmpdir(), 'hub-spawn-fds-'));
    const marker = join(dir, 'leaked-marker');
    writeFileSync(marker, 'secret');
    const fdA = openSync(marker, 'r');
    const fdB = openSync(marker, 'r');
    try {
      const probe = 'for f in /proc/self/fd/*; do readlink "$f" 2>/dev/null || :; done; printf "ARG=%s\\n" "$1"';
      const spec = hubSpawnSpec('/bin/sh', ['-c', probe, 'probe', 'keep $HOME literal'], 'linux');
      // Pass marker on both a low fd (3) and a high fd (15, beyond dash's 0-9 limit).
      const stdio: Array<'pipe' | 'ignore' | number> = ['pipe', 'pipe', 'pipe', fdA];
      while (stdio.length < 15) stdio.push('ignore');
      stdio.push(fdB);
      const out = await new Promise<string>((resolve, reject) => {
        const child = spawn(spec.command, spec.args, { stdio });
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
        child.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
        child.on('error', reject);
        child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`exit ${code}: ${stderr}`))));
      });
      assert.ok(!out.includes('leaked-marker'), `child inherited marker fd:\n${out}`);
      assert.ok(out.includes('ARG=keep $HOME literal'), `argument was mangled:\n${out}`);
    } finally {
      closeSync(fdA);
      closeSync(fdB);
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
