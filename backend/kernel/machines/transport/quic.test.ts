// Unit tests for hub/node QUIC transport helpers and real end-to-end Hub <-> Node
// SSH+Yamux -> QUIC/UDP loopback integration tests using the compiled Go quic-go helper.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { dirsOf, makeDirs } from '#shared/host/hostdirs.ts';
import { DATA_DIR_NAME, env as brandEnv, SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { Op, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import { pairDuplex } from '#shared/proto/yamux.ts';
import { Agent } from '#machine/agent.ts';
import { resolveNodeQuicBinary } from '#machine/quic.ts';
import { sshSpec, waitFor, running } from '../../testing.ts';
import { Machine } from '../machine.ts';
import { Machines } from '../manager.ts';
import { Registry } from '../registry.ts';
import type { State } from '../spec.ts';
import { formatHostPort, resolveHubQuicBinary, resolveQuicHost, tryUpgradeToQuic } from './quic.ts';
import { AgentError, Session } from './session.ts';

function countHelperProcesses(binPath: string): number {
  const res = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
  if (res.status !== 0 || !res.stdout) return 0;
  let count = 0;
  for (const line of res.stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sp = trimmed.indexOf(' ');
    const pid = Number(sp > 0 ? trimmed.slice(0, sp) : trimmed);
    if (pid === process.pid) continue;
    if (trimmed.includes(binPath)) count++;
  }
  return count;
}

/** Ends every running copy of the helper (SIGKILL), as a crash would. */
function killHelperProcesses(binPath: string): number {
  const res = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
  let n = 0;
  for (const line of (res.stdout ?? '').split('\n')) {
    const trimmed = line.trim();
    const pid = Number(trimmed.slice(0, trimmed.indexOf(' ')));
    if (!pid || pid === process.pid || !trimmed.includes(binPath)) continue;
    try {
      process.kill(pid, 'SIGKILL');
      n++;
    } catch {
      // gone already
    }
  }
  return n;
}

function makeYamuxPair(): { client: ReturnType<typeof pairDuplex>; server: ReturnType<typeof pairDuplex> } {
  const c2s = new PassThrough();
  const s2c = new PassThrough();
  return {
    client: pairDuplex(s2c, c2s),
    server: pairDuplex(c2s, s2c),
  };
}

function tempHome(): { home: string; remove(): void } {
  const home = realpathSync(mkdtempSync('/tmp/quic-it-'));
  return { home, remove: () => rmSync(home, { recursive: true, force: true, maxRetries: 5 }) };
}

describe('resolveQuicHost & formatHostPort', () => {
  test('extracts serverIp from SSH_CONNECTION and formats IPv4/IPv6 endpoints', () => {
    expect(resolveQuicHost(sshSpec('gpu', 'gpu-alias'), '10.0.0.2 51000 10.0.0.9 22')).toBe('10.0.0.9');
    expect(resolveQuicHost(sshSpec('gpu', 'user@gpu.example.com'), '2001:db8::1 51000 2001:db8::9 22')).toBe('2001:db8::9');
    expect(resolveQuicHost(sshSpec('gpu', 'gpu'), '::ffff:10.0.0.2 51000 ::ffff:10.0.0.9 22')).toBe('10.0.0.9');
    expect(resolveQuicHost(sshSpec('loop', '127.0.0.1'), '127.0.0.1 51000 127.0.0.1 22')).toBe('127.0.0.1');
    expect(resolveQuicHost(sshSpec('loop', 'user@localhost:2222'), '127.0.0.1 51000 127.0.0.1 2222')).toBe('127.0.0.1');

    expect(formatHostPort('127.0.0.1', 42000)).toBe('127.0.0.1:42000');
    expect(formatHostPort('2001:db8::9', 42000)).toBe('[2001:db8::9]:42000');
    expect(formatHostPort('[::1]', 42000)).toBe('[::1]:42000');
    expect(formatHostPort('gpu.example.com', 42000)).toBe('gpu.example.com:42000');
  });

  test('falls back to spec.target and skips local, ProxyJump, and tunneled hosts', () => {
    expect(resolveQuicHost({ kind: 'local' }, '10.0.0.2 51000 10.0.0.9 22')).toBeNull();
    expect(resolveQuicHost(sshSpec('a', 'user@gpu.example.com:2222'))).toBe('gpu.example.com');
    expect(resolveQuicHost(sshSpec('a', 'ssh://user@10.0.0.9:2222'))).toBe('10.0.0.9');
    expect(resolveQuicHost(sshSpec('a', 'me@[2001:db8::9]:2222'))).toBe('2001:db8::9');

    // ProxyJump / non-direct syntax and loopback-tunneled SSH_CONNECTION are skipped cleanly.
    expect(resolveQuicHost(sshSpec('jump', 'bastion,gpu'), '10.0.0.2 51000 10.0.0.9 22')).toBeNull();
    expect(resolveQuicHost(sshSpec('alias', '~alias'))).toBeNull();
    expect(resolveQuicHost(sshSpec('tunnel', 'gpu-box'), '127.0.0.1 51000 127.0.0.1 2222')).toBeNull();
    expect(resolveQuicHost(sshSpec('tunnel', 'user@gpu.example.com'), '127.0.0.1 51000 10.0.0.9 22')).toBeNull();
    expect(resolveQuicHost(sshSpec('unspec', '0.0.0.0'))).toBeNull();
  });

  test('binary resolvers follow documented priority without hardcoded product names', () => {
    const hubSibling = join('/opt/hub', `${SLUG}-quic`);
    const devPath = join('/repo/dist/native', 'quic-linux-amd64');
    const usrSibling = join('/usr/bin', `${SLUG}-quic`);
    const existing = new Set(['/opt/explicit/quic', '/opt/env/quic', hubSibling, '/host/dir/quic']);
    const exists = (p: string) => existing.has(p);

    expect(
      resolveHubQuicBinary({
        quicBin: '/opt/explicit/quic',
        env: { [brandEnv('QUIC_BIN')]: '/opt/env/quic' },
        execPath: '/opt/hub/bin',
        platform: 'linux',
        exists,
      }),
    ).toBe('/opt/explicit/quic');
    expect(
      resolveHubQuicBinary({
        env: { [brandEnv('QUIC_BIN')]: '/opt/env/quic' },
        execPath: '/opt/hub/bin',
        platform: 'linux',
        exists,
      }),
    ).toBe('/opt/env/quic');
    expect(resolveHubQuicBinary({ env: {}, execPath: '/opt/hub/bin', platform: 'linux', exists })).toBe(hubSibling);
    // dist/native only from the sources: a compiled hub (devDir null) runs
    // nothing it finds there, nor under its working directory.
    const dev = (p: string) => p === devPath;
    expect(
      resolveHubQuicBinary({ env: {}, execPath: '/usr/bin/bun', platform: 'linux', arch: 'x64', devDir: '/repo/dist/native', exists: dev }),
    ).toBe(devPath);
    expect(
      resolveHubQuicBinary({ env: {}, execPath: '/usr/bin/veldr', platform: 'linux', arch: 'x64', devDir: null, exists: () => true }),
    ).toBe(usrSibling);
    expect(
      resolveHubQuicBinary({ env: {}, execPath: '/usr/bin/veldr', platform: 'linux', arch: 'x64', devDir: null, exists: dev }),
    ).toBeUndefined();

    expect(
      resolveNodeQuicBinary({
        quicBin: '/opt/explicit/quic',
        hostDir: '/host/dir',
        env: { [brandEnv('QUIC_BIN')]: '/opt/env/quic' },
        exists,
      }),
    ).toBe('/opt/explicit/quic');
    expect(
      resolveNodeQuicBinary({
        hostDir: '/host/dir',
        env: { [brandEnv('QUIC_BIN')]: '/opt/env/quic' },
        exists,
      }),
    ).toBe('/opt/env/quic');
    // The installed helper, under its name only (no other name is run).
    expect(resolveNodeQuicBinary({ hostDir: '/host/dir', env: {}, exists })).toBeUndefined();
    expect(resolveNodeQuicBinary({ hostDir: '/host/dir', env: {}, exists: (p) => p === `/host/dir/${SLUG}-quic` })).toBe(
      `/host/dir/${SLUG}-quic`,
    );
  });
});

describe.skipIf(process.platform === 'win32')('Agent Op.TransportUpgrade validation without helper', () => {
  test('returns bad_params or unsupported cleanly when helper is absent or params are invalid', async () => {
    const h = tempHome();
    const dirs = dirsOf(`${h.home}/${DATA_DIR_NAME}`);
    makeDirs(dirs);
    const agent = new Agent({ instance: '', dirs, logger: discard, features: [], socketWatchMs: 50 });
    const pair = makeYamuxPair();
    const served = agent.serve(pair.server, 'hub-test', '127.0.0.1 50000 127.0.0.1 22');
    const session = new Session(pair.client, () => pair.client.destroy());

    const refusalCode = async (hdr: Header): Promise<string | undefined> => {
      try {
        await session.request(hdr);
      } catch (e) {
        if (e instanceof AgentError) return e.reply?.code;
        throw e;
      }
      throw new Error('expected refusal');
    };

    try {
      expect(await refusalCode({ op: Op.TransportUpgrade })).toBe('bad_params');
      expect(
        await refusalCode({
          op: Op.TransportUpgrade,
          transport_upgrade: { protocol: 'sctp' as 'quic', client_spki_sha256: 'a'.repeat(64), token: 'b'.repeat(64) },
        }),
      ).toBe('unsupported');
      expect(
        await refusalCode({
          op: Op.TransportUpgrade,
          transport_upgrade: { protocol: 'quic', client_spki_sha256: 'not-hex', token: 'b'.repeat(64) },
        }),
      ).toBe('bad_params');
      expect(
        await refusalCode({
          op: Op.TransportUpgrade,
          transport_upgrade: { protocol: 'quic', client_spki_sha256: 'a'.repeat(64), token: 'short' },
        }),
      ).toBe('bad_params');
      expect(
        await refusalCode({
          op: Op.TransportUpgrade,
          transport_upgrade: { protocol: 'quic', client_spki_sha256: 'a'.repeat(64), token: 'b'.repeat(64) },
        }),
      ).toBe('unsupported');
    } finally {
      session.close();
      await agent.close();
      await served;
      h.remove();
    }
  });
});

// Builds the helper with native/build.sh (fetching the pinned Go when
// missing): extended, POSIX-only (machine Agent does not run on Windows).
describe.skipIf(!process.env.EXTENDED_TESTS || process.platform === 'win32')('end-to-end Hub <-> Node SSH+QUIC UDP loopback', () => {
  let tmpBinDir = '';
  let quicBin = '';

  beforeAll(() => {
    tmpBinDir = realpathSync(mkdtempSync(join(tmpdir(), 'quic-helper-build-')));
    const ext = process.platform === 'win32' ? '.exe' : '';
    quicBin = join(tmpBinDir, `${SLUG}-quic${ext}`);
    const res = spawnSync(join(REPO_ROOT, 'native', 'build.sh'), ['host', 'quic', quicBin], { cwd: REPO_ROOT, encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`native/build.sh host quic failed (status=${res.status}):\n${res.stdout}\n${res.stderr}`);
    }
    expect(existsSync(quicBin)).toBe(true);
  }, 60_000);

  afterAll(() => {
    if (tmpBinDir) rmSync(tmpBinDir, { recursive: true, force: true, maxRetries: 5 });
  });

  test('upgrades real Machine + Agent from Yamux to QUIC over real UDP, runs Op.Hello/Op.FsStat + RFC 9221 datagrams, and cleans up with zero leaked helpers', async () => {
    const h = tempHome();
    const dirs = dirsOf(`${h.home}/${DATA_DIR_NAME}`);
    makeDirs(dirs);
    writeFileSync(join(h.home, 'hello.txt'), 'hello-quic!');

    const agent = new Agent({
      instance: '',
      dirs,
      logger: discard,
      features: [],
      socketWatchMs: 50,
      quicBin,
      quicBind: '127.0.0.1:0',
    });

    const pair = makeYamuxPair();
    const agentServeDone = agent.serve(pair.server, 'hub-quic-e2e', '127.0.0.1 55000 127.0.0.1 22');
    const initialYamux = new Session(pair.client, () => pair.client.destroy());

    const states: State[] = [];
    const machine = new Machine(sshSpec('loopback', '127.0.0.1'), {
      dial: async () => ({ session: initialYamux, platform: `${process.platform}/${process.arch}` }),
      logger: discard,
      publish: (st) => void states.push(st),
      streams: () => undefined,
      localSupported: true,
      timing: { drainGraceMs: 80 },
    });

    const ac = new AbortController();
    const runDone = machine.run(ac.signal);

    try {
      await waitFor('machine ready on yamux', () => machine.ready);
      expect(machine.state().status).toBe('ready');
      expect(machine.state().transport).toBe('yamux');
      expect(machine.sshConnection).toBe('127.0.0.1 55000 127.0.0.1 22');

      const host = resolveQuicHost(machine.spec(), machine.sshConnection);
      expect(host).toBe('127.0.0.1');

      states.length = 0;
      const quicSession = await tryUpgradeToQuic(machine.live(), {
        host: host!,
        quicBin,
        connectTimeoutMs: 5_000,
        acceptTimeoutMs: 5_000,
        logger: discard,
        signal: ac.signal,
      });
      expect(quicSession).not.toBeNull();
      expect(quicSession!.transport).toBe('quic');

      expect(machine.upgradeSession(quicSession!)).toBe(true);
      expect(machine.ready).toBe(true);
      expect(machine.state().transport).toBe('quic');

      // Wait for the superseded Yamux session to drain and close; machine must remain ready on QUIC.
      await initialYamux.done();
      expect(machine.ready).toBe(true);
      expect(machine.state().transport).toBe('quic');
      expect(states.length).toBeGreaterThanOrEqual(1);
      expect(states.every((s) => s.status === 'ready')).toBe(true);

      // Both Go quic-go helper processes (hub dialer + node listener) are running now.
      expect(countHelperProcesses(quicBin)).toBeGreaterThanOrEqual(2);

      // Real Op.Hello over upgraded QUIC session.
      const helloRep = await machine.request({ op: Op.Hello });
      expect(helloRep.ok).toBe(true);
      expect(helloRep.info?.home).toBe(h.home);
      expect(helloRep.ssh).toBe('127.0.0.1 55000 127.0.0.1 22');

      // Real Op.FsStat over upgraded QUIC session.
      const statRep = await machine.request({ op: Op.FsStat, path: '~/hello.txt' });
      expect(statRep.ok).toBe(true);
      expect(statRep.stat?.name).toBe('hello.txt');
      expect(statRep.stat?.size).toBe(11);
      expect(statRep.stat?.is_dir).toBe(false);

      // Bidirectional RFC 9221 unreliable datagram delivery over real UDP.
      await waitFor('node quic session registered', () => agent.liveSessions().some((s) => s.mux.kind === 'quic'));
      const nodeQuicSession = agent.liveSessions().find((s) => s.mux.kind === 'quic')!;
      expect(quicSession!.sendDatagram).toBeDefined();
      expect(quicSession!.onDatagram).toBeDefined();
      expect(nodeQuicSession.mux.sendDatagram).toBeDefined();
      expect(nodeQuicSession.mux.onDatagram).toBeDefined();

      const gotOnNode: string[] = [];
      const gotOnHub: string[] = [];
      const offNode = nodeQuicSession.mux.onDatagram!((data) => gotOnNode.push(Buffer.from(data).toString('utf8')));
      const offHub = quicSession!.onDatagram!((data) => gotOnHub.push(Buffer.from(data).toString('utf8')));

      expect(quicSession!.sendDatagram!(Buffer.from('hub-to-node-dgram'))).toBe(true);
      expect(nodeQuicSession.mux.sendDatagram!(Buffer.from('node-to-hub-dgram'))).toBe(true);
      await waitFor('bidirectional QUIC datagrams delivered', () => gotOnNode.length >= 1 && gotOnHub.length >= 1);
      expect(gotOnNode[0]).toBe('hub-to-node-dgram');
      expect(gotOnHub[0]).toBe('node-to-hub-dgram');
      offNode();
      offHub();
    } finally {
      ac.abort();
      await runDone;
      await agent.close();
      await agentServeDone;
      h.remove();
    }

    // Graceful cleanup: both Go helper processes must terminate cleanly with zero leaks.
    await waitFor('zero leaked quic helper processes', () => countHelperProcesses(quicBin) === 0, 5_000);
    expect(countHelperProcesses(quicBin)).toBe(0);
  }, 30_000);

  test('Machines manager asynchronously upgrades SSH machine via upgradeTransport hook without blocking ready', async () => {
    const h = tempHome();
    const dirs = dirsOf(`${h.home}/${DATA_DIR_NAME}`);
    makeDirs(dirs);

    const agent = new Agent({
      instance: '',
      dirs,
      logger: discard,
      features: [],
      socketWatchMs: 50,
      quicBin,
      quicBind: '127.0.0.1:0',
    });

    const pair = makeYamuxPair();
    const agentServeDone = agent.serve(pair.server, 'hub-mgr', '127.0.0.1 55100 127.0.0.1 22');
    const yamuxSession = new Session(pair.client, () => pair.client.destroy());

    const mg = new Machines({
      specs: [sshSpec('auto-quic', '127.0.0.1')],
      registry: Registry.memory(),
      logger: discard,
      dial: async () => ({ session: yamuxSession, platform: `${process.platform}/${process.arch}` }),
      timing: { drainGraceMs: 80 },
      upgradeTransport: async (spec, session, sshConn, signal) => {
        const host = resolveQuicHost(spec, sshConn);
        if (!host) return null;
        return tryUpgradeToQuic(session, { host, quicBin, connectTimeoutMs: 5_000, acceptTimeoutMs: 5_000, logger: discard, signal });
      },
    });

    const stop = running(mg);
    try {
      const m = mg.must('auto-quic');
      await waitFor('machine upgraded to quic via manager hook', () => m.ready && m.state().transport === 'quic', 10_000);
      const rep = await m.request({ op: Op.Hello });
      expect(rep.ok).toBe(true);
      expect(rep.info?.home).toBe(h.home);
    } finally {
      await stop();
      await agent.close();
      await agentServeDone;
      h.remove();
    }

    await waitFor('zero leaked quic helpers after manager stop', () => countHelperProcesses(quicBin) === 0, 5_000);
  }, 30_000);

  test('silently falls back to SSH+Yamux when UDP target is unreachable or blackholed with zero disruption', async () => {
    const h = tempHome();
    const dirs = dirsOf(`${h.home}/${DATA_DIR_NAME}`);
    makeDirs(dirs);
    writeFileSync(join(h.home, 'stay-yamux.txt'), 'still-alive');

    const agent = new Agent({
      instance: '',
      dirs,
      logger: discard,
      features: [],
      socketWatchMs: 50,
      quicBin,
      quicBind: '127.0.0.1:0',
    });

    const pair = makeYamuxPair();
    const agentServeDone = agent.serve(pair.server, 'hub-fallback', '127.0.0.1 55200 127.0.0.1 22');
    const yamuxSession = new Session(pair.client, () => pair.client.destroy());

    const machine = new Machine(sshSpec('blocked', '127.0.0.1'), {
      dial: async () => ({ session: yamuxSession, platform: `${process.platform}/${process.arch}` }),
      logger: discard,
      publish: () => {},
      streams: () => undefined,
      localSupported: true,
    });

    // Local UDP blackhole socket: accepts UDP datagrams and never replies.
    const blackhole = createSocket('udp4');
    await new Promise<void>((resolve) => blackhole.bind(0, '127.0.0.1', resolve));
    const blackholePort = blackhole.address().port;

    const ac = new AbortController();
    const runDone = machine.run(ac.signal);

    // Helper proxy session forwarding Op.TransportUpgrade to the real Agent while redirecting udp_port.
    const redirectPort = (real: Session, udpPort: number): Session =>
      ({
        get closed() {
          return real.closed;
        },
        request: async (hdr: Header, opts?: Parameters<Session['request']>[1]): Promise<Reply> => {
          const rep = await real.request(hdr, opts);
          if (hdr.op === Op.TransportUpgrade && rep.transport_upgrade) {
            return { ...rep, transport_upgrade: { ...rep.transport_upgrade, udp_port: udpPort } };
          }
          return rep;
        },
      }) as unknown as Session;

    try {
      await waitFor('machine ready on yamux', () => machine.ready);
      expect(machine.state().transport).toBe('yamux');

      // 1. Silent-drop blackholed UDP port: times out cleanly within ~1.5s and returns null.
      const t0 = performance.now();
      const blackholed = await tryUpgradeToQuic(redirectPort(machine.live(), blackholePort), {
        host: '127.0.0.1',
        quicBin,
        connectTimeoutMs: 1_200,
        acceptTimeoutMs: 1_000,
        logger: discard,
        signal: ac.signal,
      });
      const elapsedBlackhole = performance.now() - t0;
      expect(blackholed).toBeNull();
      expect(elapsedBlackhole).toBeLessThan(3_000);

      // 2. Closed/unreachable port 127.0.0.1:1: fails cleanly within ~1.5s and returns null.
      const t1 = performance.now();
      const refused = await tryUpgradeToQuic(redirectPort(machine.live(), 1), {
        host: '127.0.0.1',
        quicBin,
        connectTimeoutMs: 1_200,
        acceptTimeoutMs: 1_000,
        logger: discard,
        signal: ac.signal,
      });
      const elapsedRefused = performance.now() - t1;
      expect(refused).toBeNull();
      expect(elapsedRefused).toBeLessThan(3_000);

      // Machine stayed ready on Yamux with zero disruption and still serves live ops.
      expect(machine.ready).toBe(true);
      expect(machine.state().transport).toBe('yamux');
      const helloRep = await machine.request({ op: Op.Hello });
      expect(helloRep.ok).toBe(true);
      const statRep = await machine.request({ op: Op.FsStat, path: '~/stay-yamux.txt' });
      expect(statRep.ok).toBe(true);
      expect(statRep.stat?.size).toBe(11);
    } finally {
      blackhole.close();
      ac.abort();
      await runDone;
      await agent.close();
      await agentServeDone;
      h.remove();
    }

    await waitFor('zero leaked quic helpers after fallback', () => countHelperProcesses(quicBin) === 0, 5_000);
  }, 30_000);

  test('a listener whose certificate is not the one pinned is refused; the machine stays on yamux', async () => {
    const h = tempHome();
    const dirs = dirsOf(`${h.home}/${DATA_DIR_NAME}`);
    makeDirs(dirs);
    const agent = new Agent({ instance: '', dirs, logger: discard, features: [], socketWatchMs: 50, quicBin, quicBind: '127.0.0.1:0' });
    const pair = makeYamuxPair();
    const agentServeDone = agent.serve(pair.server, 'hub-pin', '127.0.0.1 55300 127.0.0.1 22');
    const yamuxSession = new Session(pair.client, () => pair.client.destroy());
    const machine = new Machine(sshSpec('pinned', '127.0.0.1'), {
      dial: async () => ({ session: yamuxSession, platform: `${process.platform}/${process.arch}` }),
      logger: discard,
      publish: () => {},
      streams: () => undefined,
      localSupported: true,
    });
    const ac = new AbortController();
    const runDone = machine.run(ac.signal);
    // The node's answer with another listener's digest: the hub's helper
    // must refuse the real listener's certificate.
    const otherPin = (real: Session): Session =>
      ({
        get closed() {
          return real.closed;
        },
        request: async (hdr: Header, opts?: Parameters<Session['request']>[1]): Promise<Reply> => {
          const rep = await real.request(hdr, opts);
          if (hdr.op === Op.TransportUpgrade && rep.transport_upgrade)
            return { ...rep, transport_upgrade: { ...rep.transport_upgrade, server_spki_sha256: '0'.repeat(64) } };
          return rep;
        },
      }) as unknown as Session;
    try {
      await waitFor('machine ready on yamux', () => machine.ready);
      const refused = await tryUpgradeToQuic(otherPin(machine.live()), {
        host: '127.0.0.1',
        quicBin,
        connectTimeoutMs: 2_000,
        acceptTimeoutMs: 1_500,
        logger: discard,
        signal: ac.signal,
      });
      expect(refused).toBeNull();
      expect(machine.state().transport).toBe('yamux');
      expect((await machine.request({ op: Op.Hello })).ok).toBe(true);
    } finally {
      ac.abort();
      await runDone;
      await agent.close();
      await agentServeDone;
      h.remove();
    }
    // The node's listener ends at its accept deadline at the latest.
    await waitFor('zero leaked quic helpers after a refused pin', () => countHelperProcesses(quicBin) === 0, 5_000);
  }, 30_000);

  test('the QUIC helpers end after the upgrade: the machine connects again over ssh, on yamux', async () => {
    const h = tempHome();
    const dirs = dirsOf(`${h.home}/${DATA_DIR_NAME}`);
    makeDirs(dirs);
    const agent = new Agent({ instance: '', dirs, logger: discard, features: [], socketWatchMs: 50, quicBin, quicBind: '127.0.0.1:0' });
    const serving: Promise<void>[] = [];
    let dials = 0;
    // Each dial is a new ssh connection to the same node.
    const dial = async () => {
      dials++;
      const pair = makeYamuxPair();
      serving.push(agent.serve(pair.server, `hub-crash-${dials}`, '127.0.0.1 55400 127.0.0.1 22'));
      return { session: new Session(pair.client, () => pair.client.destroy()), platform: `${process.platform}/${process.arch}` };
    };
    const machine = new Machine(sshSpec('crash', '127.0.0.1'), {
      dial,
      logger: discard,
      publish: () => {},
      streams: () => undefined,
      localSupported: true,
      timing: { drainGraceMs: 80, backoffMinMs: 50, backoffMaxMs: 200 },
    });
    const ac = new AbortController();
    const runDone = machine.run(ac.signal);
    try {
      await waitFor('machine ready on yamux', () => machine.ready);
      const quicSession = await tryUpgradeToQuic(machine.live(), {
        host: '127.0.0.1',
        quicBin,
        connectTimeoutMs: 5_000,
        acceptTimeoutMs: 5_000,
        logger: discard,
        signal: ac.signal,
      });
      expect(quicSession).not.toBeNull();
      expect(machine.upgradeSession(quicSession!)).toBe(true);
      await waitFor('machine on quic', () => machine.state().transport === 'quic');
      expect(killHelperProcesses(quicBin)).toBeGreaterThanOrEqual(1);
      await waitFor('machine back on yamux', () => machine.ready && machine.state().transport === 'yamux' && dials >= 2, 10_000);
      expect((await machine.request({ op: Op.Hello })).ok).toBe(true);
    } finally {
      ac.abort();
      await runDone;
      await agent.close();
      await Promise.allSettled(serving);
      h.remove();
    }
    await waitFor('zero leaked quic helpers after the crash', () => countHelperProcesses(quicBin) === 0, 5_000);
  }, 30_000);
});
