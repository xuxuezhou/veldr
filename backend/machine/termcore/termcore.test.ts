import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { posix } from 'node:path';
import { duplexPair } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Dirs } from '#shared/host/hostdirs.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { extended } from '#shared/testdata/extended.ts';
import { Op, readLine, writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import { Conn, HCError, probe, type Hello, type Notification, type Terminal } from '#shared/proto/hc/index.ts';
import { WINDOW } from '#shared/proto/hc/wire.ts';
import { Session as Yamux, closeStream } from '#shared/proto/yamux.ts';
import { TerminalCore } from '../core.ts';
import { serveHC } from '../coreop.ts';
import { FakeCore } from '../testdata/fakehc.ts';
import { EventBus } from './events.ts';
import { execInHolder } from './holder.ts';
import { InternalCoreServer } from './server.ts';
import { VtTracker, sameForeground } from './vt.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BUILD_SH = posix.join(REPO_ROOT, 'native/build.sh');

function makeDirs(root: string, name: string): Dirs {
  const home = posix.join(root, name);
  const base = posix.join(home, '.state');
  const host = posix.join(base, 'h');
  const run = posix.join(root, `r-${name}`);
  for (const d of [home, base, host, run]) mkdirSync(d, { recursive: true, mode: 0o700 });
  return { home, base, host, run };
}

async function dialCore(sockPath: string): Promise<{ conn: Conn; hello: Hello }> {
  const sock = connect(sockPath);
  sock.on('error', () => {});
  await new Promise<void>((res, rej) => {
    sock.once('connect', res);
    sock.once('error', rej);
  });
  return Conn.dial(sock, AbortSignal.timeout(5000));
}

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await Bun.sleep(25);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function nextMatchingEvent(
  events: { recv(sig?: AbortSignal): Promise<Notification> },
  pred: (n: Notification) => boolean,
  timeoutMs = 5000,
): Promise<Notification> {
  const sig = AbortSignal.timeout(timeoutMs);
  for (;;) {
    const n = await events.recv(sig);
    if (pred(n)) return n;
  }
}

async function callServeHC(hc: TerminalCore, header: Header): Promise<Reply> {
  const [a, b] = duplexPair();
  const client = new Yamux(a, true);
  const server = new Yamux(b, false);
  const srvTask = (async () => {
    const st = await server.accept();
    const reader = new Reader(st);
    const h = await readLine<Header>(reader);
    await serveHC({ stream: st, reader }, h, hc, AbortSignal.timeout(10_000));
    reader.release();
    closeStream(st);
  })();
  try {
    const st = await client.open();
    const reader = new Reader(st);
    await writeLine(st, header);
    const rep = await readLine<Reply>(reader);
    reader.release();
    closeStream(st);
    await srvTask;
    return rep;
  } finally {
    client.close();
    server.close();
  }
}

describe.skipIf(process.platform === 'win32')('InternalCoreServer', () => {
  let tmpRoot = '';
  let holderBin = '';
  let caseSeq = 0;
  const cleanupCores: InternalCoreServer[] = [];
  const cleanupTcs: TerminalCore[] = [];

  const nextDirs = (tag: string): Dirs => makeDirs(tmpRoot, `${tag}${++caseSeq}`);

  beforeAll(() => {
    // Keep unix socket paths short (macOS sun_path max is 104 bytes).
    tmpRoot = mkdtempSync('/tmp/tc-');
    const explicit = process.env.PTY_HOLDER_BIN;
    if (explicit && existsSync(explicit)) {
      holderBin = explicit;
    } else {
      holderBin = posix.join(tmpRoot, 'pty-holder');
      execFileSync(BUILD_SH, ['host', 'pty-holder', holderBin], { stdio: 'pipe' });
    }
  });

  afterEach(async () => {
    for (const c of cleanupCores.splice(0)) await c.stop({ killTerminals: true }).catch(() => {});
    for (const tc of cleanupTcs.splice(0)) await tc.internal.stop().catch(() => {});
  });

  afterAll(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('1. handshake Hello, doc.set / doc.get + CAS conflict + doc subscription event, templates.list', async () => {
    const dirs = nextDirs('h');
    const core = new InternalCoreServer({ dirs, session: 'sess-doc', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core);
    await core.start();

    expect(statSync(core.socketPath).mode & 0o777).toBe(0o600);
    expect(statSync(core.dbPath).mode & 0o777).toBe(0o600);

    // Probe (unframed handshake) reports internal version and closes cleanly.
    const probeSock = connect(core.socketPath);
    await new Promise<void>((r) => probeSock.once('connect', r));
    const probed = await probe(probeSock, AbortSignal.timeout(5000));
    expect(probed.generation).toBe(1);
    expect(probed.version.startsWith('internal-')).toBe(true);
    expect(probed.framed).toBe(false);
    expect(probed.core.name).toBe('sess-doc');
    expect(probed.features).toEqual(['paint_end', 'internal']);

    const { conn, hello } = await dialCore(core.socketPath);
    try {
      expect(hello.framed).toBe(true);
      expect(hello.core.id).toBe(core.id);
      expect(hello.methods).toContain('terminal.run');
      expect(hello.methods).toContain('doc.set');

      // templates.list returns []
      expect(await conn.call('templates.list')).toEqual([]);

      // doc.get on absent doc -> version 0, value null
      expect(await conn.call('doc.get', { name: 'layout' })).toEqual({ name: 'layout', version: 0, value: null });

      const { events, subscribed } = await conn.subscribe({ docs: ['layout'] });
      expect(subscribed.terminals).toEqual([]);

      // doc.set version 0 -> version 1 + doc subscription notification
      expect(await conn.call('doc.set', { name: 'layout', value: { v: 2, workspaces: [] }, version: 0 })).toEqual({
        name: 'layout',
        version: 1,
      });
      const ev = await nextMatchingEvent(events, (n) => n.type === 'doc');
      expect(ev.terminal).toBe('');
      expect(ev.data).toEqual({ name: 'layout', version: 1 });

      // doc.get reads persisted value
      expect(await conn.call('doc.get', { name: 'layout' })).toEqual({
        name: 'layout',
        version: 1,
        value: { v: 2, workspaces: [] },
      });

      // Stale CAS version fails with conflict
      const err = await conn.call('doc.set', { name: 'layout', value: { v: 3 }, version: 0 }).catch((e) => e);
      expect(err).toBeInstanceOf(HCError);
      expect((err as HCError).kind).toBe('conflict');

      events.close();
    } finally {
      conn.close();
    }
  });

  test('2. terminal.run, list, get, label, keep, read, OSC 0 title & OSC 7501 status + events.subscribe', async () => {
    const dirs = nextDirs('r');
    const core = new InternalCoreServer({ dirs, session: 'sess-run', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core);
    await core.start();

    const { conn } = await dialCore(core.socketPath);
    try {
      const { events } = await conn.subscribe({});

      const created = await conn.call<Terminal>('terminal.run', {
        argv: ['/bin/sh'],
        cwd: dirs.home,
        name: 'work-sh',
        labels: { app: 'demo' },
        size: { cols: 80, rows: 24 },
      });
      expect(created.address).toBe('t1');
      expect(created.name).toBe('work-sh');
      expect(created.state).toBe('live');
      expect(created.pid).toBeGreaterThan(0);

      const createdEv = await nextMatchingEvent(events, (n) => n.type === 'created' && n.terminal === 't1');
      expect((createdEv.data as Terminal).address).toBe('t1');

      // Duplicate live name is refused with name_taken.
      const dupErr = await conn.call('terminal.run', { argv: ['/bin/sh'], name: 'work-sh' }).catch((e) => e);
      expect((dupErr as HCError).kind).toBe('name_taken');

      // list, get, label, keep
      const listRes = await conn.call<{ terminals: Terminal[] }>('terminal.list');
      expect(listRes.terminals.map((t) => t.address)).toEqual(['t1']);

      const got = await conn.call<Terminal>('terminal.get', { terminal: 'work-sh' });
      expect(got.address).toBe('t1');
      expect(got.foreground?.pid).toBeGreaterThan(0);

      const labeled = await conn.call<Terminal>('terminal.label', { terminal: 't1', labels: { role: 'build', app: '' } });
      expect(labeled.labels).toEqual({ role: 'build' });
      await nextMatchingEvent(events, (n) => n.type === 'labels' && n.terminal === 't1');

      const kept = await conn.call<Terminal>('terminal.keep', { terminal: 't1', keep: true });
      expect(kept.keep).toBe(true);
      await nextMatchingEvent(events, (n) => n.type === 'keep' && n.terminal === 't1');

      // Attach and emit visible output, OSC 0 title, and OSC 7501 status transitions.
      // Emit working and wait for its event before emitting done: a PTY may coalesce
      // back-to-back writes into a single DATA chunk, and VtTracker.feed emits only
      // the final status snapshot of a chunk.
      const { stream } = await conn.attach({ terminal: 't1', cols: 80, rows: 24 });
      stream.write(
        Buffer.from(
          'printf "SCREEN_MARKER_42\\n"\n' +
            'printf "\\033]0;MyBuildTitle\\007"\n' +
            'printf "\\033]7501;state=working;app=agent;msg=compiling;progress=50\\033\\\\"\n',
        ),
      );

      const titleEv = await nextMatchingEvent(events, (n) => n.type === 'title' && n.terminal === 't1');
      expect(titleEv.data).toEqual({ title: 'MyBuildTitle' });

      const statusWorking = await nextMatchingEvent(
        events,
        (n) => n.type === 'status' && n.terminal === 't1' && (n.data as { status?: { state?: string } })?.status?.state === 'working',
      );
      expect((statusWorking.data as { status: { app: string; progress: number }; reported: boolean }).status.app).toBe('agent');
      expect((statusWorking.data as { status: { progress: number } }).status.progress).toBe(50);

      stream.write(Buffer.from('printf "\\033]7501;state=done;app=agent;msg=ready\\033\\\\"\n'));

      const statusDone = await nextMatchingEvent(
        events,
        (n) => n.type === 'status' && n.terminal === 't1' && (n.data as { status?: { state?: string } })?.status?.state === 'done',
      );
      expect((statusDone.data as { turn: number; reported: boolean }).turn).toBe(1);
      expect((statusDone.data as { reported: boolean }).reported).toBe(true);

      await waitFor(
        async () => {
          const rd = await conn.call<{ text: string }>('terminal.read', { terminal: 't1' });
          return rd.text.includes('SCREEN_MARKER_42');
        },
        5000,
        'terminal.read SCREEN_MARKER_42',
      );

      const finalRec = await conn.call<Terminal>('terminal.get', { terminal: 't1' });
      expect(finalRec.title).toBe('MyBuildTitle');
      expect(finalRec.status?.state).toBe('done');
      expect(finalRec.turn).toBe(1);

      // terminal.interrupt sends SIGINT, and terminal.kill ends with reason 'killed'.
      await conn.call('terminal.interrupt', { terminal: 't1' });
      await conn.call('terminal.kill', { terminal: 't1' });
      const finEv = await nextMatchingEvent(events, (n) => n.type === 'finished' && n.terminal === 't1');
      expect((finEv.data as { reason?: string }).reason).toBe('killed');

      stream.close();
      events.close();
    } finally {
      conn.close();
    }
  });

  test('3. terminal.attach interactive echo, resize, credit-window backpressure, and clean Exit frame on exit 7', async () => {
    const dirs = nextDirs('a');
    const core = new InternalCoreServer({ dirs, session: 'sess-att', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core);
    await core.start();

    const { conn } = await dialCore(core.socketPath);
    try {
      const term = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh'], cwd: dirs.home, size: { cols: 80, rows: 24 } });
      const { stream } = await conn.attach({ terminal: term.address, cols: 80, rows: 24 });

      const readUntil = async (needle: string, ack = true): Promise<string> => {
        let acc = '';
        const sig = AbortSignal.timeout(8000);
        while (!acc.includes(needle)) {
          const out = await stream.recv(sig);
          if (!out) throw new Error(`stream closed before ${needle}; got ${JSON.stringify(acc)}`);
          if ('data' in out) {
            acc += out.data.toString('utf8');
            if (ack) stream.ack(out.data.length);
          }
        }
        return acc;
      };

      // Interactive echo + resize verification via stty size.
      stream.resize(112, 34);
      await Bun.sleep(60);
      stream.write(Buffer.from('echo "ECHO_OK $(stty size)"\n'));
      expect(await readUntil('ECHO_OK 34 112')).toContain('ECHO_OK 34 112');

      // Backpressure test: emit > WINDOW (~320 KiB) without matching command echo.
      // First hold acks briefly while verifying Conn never disconnects on credit overrun,
      // then ack each chunk until the sentinel prints after awk completes.
      stream.write(Buffer.from('awk "BEGIN{for(i=0;i<4096;i++) printf \\"%079d\\\\n\\", i}" && printf "BP_%s\\\\n" DONE\n'));
      let bpBytes = 0;
      let bpTail = '';
      let unacked = 0;
      const bpSig = AbortSignal.timeout(10_000);
      while (!bpTail.includes('BP_DONE')) {
        const out = await stream.recv(bpSig);
        if (!out) throw new Error('stream ended during backpressure test');
        if ('data' in out) {
          bpBytes += out.data.length;
          unacked += out.data.length;
          bpTail = (bpTail + out.data.toString('utf8')).slice(-256);
          if (unacked >= 32 * 1024 || bpTail.includes('BP_DONE')) {
            stream.ack(unacked);
            unacked = 0;
          }
        }
      }
      if (unacked > 0) stream.ack(unacked);
      expect(bpBytes).toBeGreaterThan(WINDOW);
      expect(conn.err).toBeNull();

      // Clean Exit frame on `exit 7`
      stream.write(Buffer.from('exit 7\n'));
      const exitSig = AbortSignal.timeout(5000);
      for (;;) {
        const out = await stream.recv(exitSig);
        if (out === null) break;
        if ('data' in out) stream.ack(out.data.length);
      }
      expect(stream.exit()).toEqual({ reason: 'exited', exit_code: 7, signal: null });

      // Finished terminal can be removed with terminal.rm.
      await conn.call('terminal.rm', { terminal: term.address });
      const list = await conn.call<{ terminals: Terminal[] }>('terminal.list');
      expect(list.terminals).toEqual([]);
    } finally {
      conn.close();
    }
  }, 15_000);

  test('4. Hot-Restart Survival: node restart preserves live PTYs, ring-buffer replay, and live continuation', async () => {
    const dirs = nextDirs('hr');
    const core1 = new InternalCoreServer({ dirs, session: 'sess-hot', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core1);
    await core1.start();

    let addr = '';
    let childPid = 0;
    {
      const { conn } = await dialCore(core1.socketPath);
      try {
        const term = await conn.call<Terminal>('terminal.run', {
          argv: ['/bin/sh'],
          cwd: dirs.home,
          name: 'survivor',
          labels: { keep_tag: 'yes' },
          keep: true,
          size: { cols: 90, rows: 28 },
        });
        addr = term.address;
        childPid = term.pid!;
        const { stream } = await conn.attach({ terminal: addr, cols: 90, rows: 28 });
        stream.write(Buffer.from('echo "BEFORE_RESTART_TOKEN_999"\n'));
        let seen = '';
        const sig = AbortSignal.timeout(5000);
        while (!seen.includes('BEFORE_RESTART_TOKEN_999')) {
          const out = await stream.recv(sig);
          if (out && 'data' in out) {
            seen += out.data.toString('utf8');
            stream.ack(out.data.length);
          }
        }
        stream.close();
      } finally {
        conn.close();
      }
    }

    // Simulate node restart / upgrade: stop core #1 WITHOUT killing terminals!
    await core1.stop({ killTerminals: false });
    cleanupCores.pop();

    // Child shell process MUST still be alive!
    expect(() => process.kill(childPid, 0)).not.toThrow();

    // Start core #2 on the exact same dirs (SQLite + `<run>/pty/*.sock`).
    const core2 = new InternalCoreServer({ dirs, session: 'sess-hot', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core2);
    await core2.start();

    const { conn } = await dialCore(core2.socketPath);
    try {
      const list = await conn.call<{ terminals: Terminal[] }>('terminal.list');
      expect(list.terminals).toHaveLength(1);
      expect(list.terminals[0]!.address).toBe(addr);
      expect(list.terminals[0]!.state).toBe('live');
      expect(list.terminals[0]!.pid).toBe(childPid);
      expect(list.terminals[0]!.name).toBe('survivor');
      expect(list.terminals[0]!.labels).toEqual({ keep_tag: 'yes' });

      // Attach on core #2 -> receive ring-buffer replay from before restart + live echo!
      const { stream } = await conn.attach({ terminal: addr, cols: 90, rows: 28 });
      let buf = '';
      const sig = AbortSignal.timeout(5000);
      while (!buf.includes('BEFORE_RESTART_TOKEN_999')) {
        const out = await stream.recv(sig);
        if (!out) throw new Error('stream closed before ring replay');
        if ('data' in out) {
          buf += out.data.toString('utf8');
          stream.ack(out.data.length);
        }
      }
      expect(buf).toContain('BEFORE_RESTART_TOKEN_999');

      stream.write(Buffer.from('echo "AFTER_RESTART_ALIVE_777"\n'));
      while (!buf.includes('AFTER_RESTART_ALIVE_777')) {
        const out = await stream.recv(sig);
        if (!out) throw new Error('stream closed before live response');
        if ('data' in out) {
          buf += out.data.toString('utf8');
          stream.ack(out.data.length);
        }
      }
      expect(buf).toContain('AFTER_RESTART_ALIVE_777');
      stream.close();
    } finally {
      conn.close();
    }
  });

  test("5. the terminal's variables and machine.exec in a pty-holder of its own", async () => {
    const dirs = nextDirs('v');
    const core = new InternalCoreServer({ dirs, session: 'sess-var', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core);
    await core.start();
    const { conn } = await dialCore(core.socketPath);
    try {
      const out = posix.join(dirs.home, 'vars.txt');
      const t = await conn.call<Terminal>('terminal.run', {
        argv: ['/bin/sh', '-c', `printf '%s|%s' "$HC_TERMINAL_SOCKET" "$HC_TERMINAL_ID" > ${out}`],
        cwd: dirs.home,
      });
      await waitFor(() => existsSync(out) && readFileSync(out, 'utf8').includes('|'), 5000, 'the variables');
      expect(readFileSync(out, 'utf8')).toBe(`${core.socketPath}|${t.address}`);

      const res = await conn.call<{ code: number | null; stdout: string; timed_out: boolean }>('machine.exec', {
        argv: ['/bin/sh', '-c', 'echo probe-ok; exit 3'],
        timeout: 10,
      });
      expect(res.code).toBe(3);
      expect(res.timed_out).toBe(false);
      expect(res.stdout).toContain('probe-ok');

      // Startup + delayed output arrives once each without duplication.
      const mixed = await conn.call<{ code: number | null; stdout: string; timed_out: boolean }>('machine.exec', {
        argv: ['/bin/sh', '-c', 'echo START_TOKEN; sleep 0.05; echo END_TOKEN'],
        timeout: 10,
      });
      expect(mixed.code).toBe(0);
      expect(mixed.timed_out).toBe(false);
      expect(mixed.stdout.match(/START_TOKEN/g)).toHaveLength(1);
      expect(mixed.stdout.match(/END_TOKEN/g)).toHaveLength(1);
      expect(mixed.stdout.indexOf('START_TOKEN')).toBeLessThan(mixed.stdout.indexOf('END_TOKEN'));
    } finally {
      conn.close();
    }
  });

  test('6. which core: a running herdr-core is adopted, else the choice; the node lets go and adopts again', async () => {
    // A herdr-core already answers on hc.sock: it is adopted whatever the
    // hub asks for, and nothing is started over it.
    const dirsH = nextDirs('lg');
    const herdr = new FakeCore();
    await herdr.listen(posix.join(dirsH.run, 'hc.sock'));
    try {
      const tc = new TerminalCore('test', dirsH, { ptyHolderBin: holderBin });
      cleanupTcs.push(tc);
      expect(await tc.choose('internal')).toEqual({ kind: 'herdr-core', running: true });
      const st = await tc.status();
      expect([st.running, st.version, st.kind]).toEqual([true, '9.9.9', 'herdr-core']);
      const ensured = await callServeHC(tc, { op: Op.HC, action: 'ensure', core: 'internal' });
      expect(ensured.ok).toBe(true);
      expect([ensured.hc?.running, ensured.hc?.kind]).toEqual([true, 'herdr-core']);
      expect(tc.internal.running).toBe(false);
    } finally {
      herdr.close();
    }

    // Nothing runs: the choice decides; auto takes the node's own core when
    // there is a pty-holder.
    const dirsI = nextDirs('in');
    const tc = new TerminalCore('test', dirsI, { ptyHolderBin: holderBin });
    cleanupTcs.push(tc);
    expect(await tc.choose('auto')).toEqual({ kind: 'internal', running: false });
    expect(await tc.choose('herdr-core')).toEqual({ kind: 'herdr-core', running: false });
    // herdr-core asked for but missing: not installed, nothing started.
    const missing = await callServeHC(tc, { op: Op.HC, action: 'start', core: 'herdr-core' });
    expect([missing.ok, missing.code]).toEqual([false, 'not_installed']);

    const ensured = await callServeHC(tc, { op: Op.HC, action: 'ensure' });
    expect(ensured.ok).toBe(true);
    expect([ensured.hc?.running, ensured.hc?.kind, ensured.hc?.atomic_ensure]).toEqual([true, 'internal', true]);
    expect(ensured.hc?.version?.startsWith('internal-')).toBe(true);
    // A hub of an earlier release checks herdr-core's digest only when it runs.
    expect(ensured.hc?.digest).toBeUndefined();

    // A shell; the node lets go (exit or hand-over): the shell lives on, and
    // the pty-holders alone make the next start the node's own core again,
    // whatever is asked for.
    let shellPid = 0;
    {
      const { conn } = await dialCore(tc.socket);
      try {
        shellPid = (await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh'], cwd: dirsI.home })).pid!;
      } finally {
        conn.close();
      }
    }
    await tc.close();
    expect(tc.internal.running).toBe(false);
    expect(() => process.kill(shellPid, 0)).not.toThrow();
    expect(await tc.choose('herdr-core')).toEqual({ kind: 'internal', running: false });

    // Another node of the instance adopts them (the lock is free again).
    const next = new TerminalCore('test', dirsI, { ptyHolderBin: holderBin });
    cleanupTcs.push(next);
    const adopted = await callServeHC(next, { op: Op.HC, action: 'ensure', core: 'herdr-core' });
    expect([adopted.ok, adopted.hc?.kind, adopted.hc_action]).toEqual([true, 'internal', 'start']);
    {
      const { conn } = await dialCore(next.socket);
      try {
        const list = await conn.call<{ terminals: Terminal[] }>('terminal.list');
        expect(list.terminals.some((t) => t.pid === shellPid && t.state === 'live')).toBe(true);
      } finally {
        conn.close();
      }
    }
    // A restart keeps the kind and the terminals, also with a client
    // connected (the hub's), which it disconnects.
    const held = await dialCore(next.socket);
    const restarted = await callServeHC(next, { op: Op.HC, action: 'ensure', restart: true, core: 'herdr-core' });
    expect([restarted.ok, restarted.error, restarted.hc?.kind, restarted.hc_action]).toEqual([true, undefined, 'internal', 'restart']);
    held.conn.close();
    const again = await callServeHC(next, { op: Op.HC, action: 'restart' });
    expect([again.ok, again.error, again.hc?.kind]).toEqual([true, undefined, 'internal']);
    {
      const { conn } = await dialCore(next.socket);
      try {
        const list = await conn.call<{ terminals: Terminal[] }>('terminal.list');
        expect(list.terminals.some((t) => t.pid === shellPid && t.state === 'live')).toBe(true);
      } finally {
        conn.close();
      }
    }
    // One server per instance: a second one waits for the lock in vain.
    await expect(tc.internal.start()).rejects.toThrow(/still runs its terminal core/);

    const stopped = await callServeHC(next, { op: Op.HC, action: 'stop' });
    expect(stopped.ok).toBe(true);
    expect(stopped.hc?.running).toBe(false);
    expect(next.internal.running).toBe(false);
    await waitFor(
      () => {
        try {
          process.kill(shellPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      5000,
      'the shell to end',
    );
  }, 40_000);

  test('9. a kept terminal comes back as a new shell at its address, in its directory, when the core runs again; others are gone', async () => {
    const dirs = nextDirs('kp');
    const work = posix.join(dirs.home, 'work');
    mkdirSync(work);
    const core1 = new InternalCoreServer({ dirs, session: 'sess-keep', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core1);
    await core1.start();
    let kept: Terminal;
    let plain: Terminal;
    {
      const { conn } = await dialCore(core1.socketPath);
      try {
        // Started in the home, then cd'd into work: it comes back where its
        // shell was.
        kept = await conn.call<Terminal>('terminal.run', {
          argv: ['/bin/sh'],
          cwd: dirs.home,
          name: 'kept',
          keep: true,
          size: { cols: 90, rows: 28 },
        });
        const { stream } = await conn.attach({ terminal: kept.address, cols: 90, rows: 28 });
        stream.write(Buffer.from(`cd '${work}' && echo CD_$((40+2))\n`));
        let seen = '';
        const sig = AbortSignal.timeout(5000);
        while (!seen.includes('CD_42')) {
          const out = await stream.recv(sig);
          if (out && 'data' in out) {
            seen += out.data.toString('utf8');
            stream.ack(out.data.length);
          }
        }
        stream.close();
        plain = await conn.call<Terminal>('terminal.run', { argv: ['/bin/sh'], cwd: work });
      } finally {
        conn.close();
      }
    }
    // Stopped, ending its terminals (the UI's Stop Terminal Service).
    await core1.stop({ killTerminals: true });
    cleanupCores.pop();
    const core2 = new InternalCoreServer({ dirs, session: 'sess-keep', ptyHolderBin: holderBin, heartbeatMs: 0 });
    cleanupCores.push(core2);
    await core2.start();
    const { conn } = await dialCore(core2.socketPath);
    try {
      const list = (await conn.call<{ terminals: Terminal[] }>('terminal.list')).terminals;
      const again = list.find((t) => t.address === kept.address)!;
      expect([again.state, again.name, realpathSync(again.cwd), again.keep, again.cols]).toEqual([
        'live',
        'kept',
        realpathSync(work),
        true,
        90,
      ]);
      expect(again.pid).not.toBe(kept.pid);
      expect(() => process.kill(again.pid!, 0)).not.toThrow();
      // A terminal not kept ended with the core and is gone.
      expect(list.some((t) => t.address === plain.address)).toBe(false);
    } finally {
      conn.close();
    }
  });

  // A kept terminal whose program ended while no node was there, its holder
  // gone since (past its grace): the node coming back finishes it with the
  // exit its holder left when the program exited with a code, and starts no
  // new shell for it; one a signal ended (a shutdown) gets its new shell as
  // before. The program ends only once the node has gone (a marker).
  extended('9b. a kept program that ended while the node was away: an exit stays, a signal comes back', async () => {
    for (const how of ['exit', 'signal'] as const) {
      const dirs = nextDirs('ex');
      const go = posix.join(dirs.home, 'go');
      const argv = ['/bin/sh', '-c', `while [ ! -e '${go}' ]; do sleep 0.05; done; ${how === 'exit' ? 'exit 3' : 'kill -TERM $$'}`];
      const core1 = new InternalCoreServer({ dirs, session: 'sess-exit', ptyHolderBin: holderBin, heartbeatMs: 0, exitGraceMs: 200 });
      cleanupCores.push(core1);
      await core1.start();
      let kept: Terminal;
      {
        const { conn } = await dialCore(core1.socketPath);
        try {
          kept = await conn.call<Terminal>('terminal.run', { argv, cwd: dirs.home, keep: true });
        } finally {
          conn.close();
        }
      }
      // The node goes (an upgrade), leaving the terminal to its holder.
      await core1.stop({ killTerminals: false });
      cleanupCores.pop();
      // The program ends and its holder after it, while no node is there.
      writeFileSync(go, '');
      const sock = posix.join(dirs.run, 'pty', `${kept.address}.sock`);
      await waitFor(() => !existsSync(sock), 10_000, 'the holder to go');
      const record = posix.join(dirs.run, 'pty', `${kept.address}.exit`);
      expect(readFileSync(record, 'utf8')).toBe(how === 'exit' ? `3 0 ${kept.pid}\n` : `-1 15 ${kept.pid}\n`);

      const core2 = new InternalCoreServer({ dirs, session: 'sess-exit', ptyHolderBin: holderBin, heartbeatMs: 0 });
      cleanupCores.push(core2);
      await core2.start();
      const { conn } = await dialCore(core2.socketPath);
      try {
        const again = (await conn.call<{ terminals: Terminal[] }>('terminal.list')).terminals.find((t) => t.address === kept.address)!;
        if (how === 'exit') expect([again.state, again.reason, again.exit_code, again.pid]).toEqual(['finished', 'exited', 3, kept.pid]);
        else expect([again.state, again.pid === kept.pid]).toEqual(['live', false]);
      } finally {
        conn.close();
      }
      // Known now: what it left is gone.
      expect(existsSync(record)).toBe(false);
    }
  });

  test("7. a run directory that is a link or not the user's: no core starts or stops in it", async () => {
    const dirs = nextDirs('ln');
    const real = posix.join(tmpRoot, `elsewhere${caseSeq}`);
    mkdirSync(real, { mode: 0o700 });
    rmSync(dirs.run, { recursive: true, force: true });
    symlinkSync(real, dirs.run);
    const tc = new TerminalCore('test', dirs, { ptyHolderBin: holderBin });
    cleanupTcs.push(tc);
    await expect(tc.internal.start()).rejects.toThrow(/is not a directory/);
    await expect(tc.stop()).rejects.toThrow(/is not a directory/);
    expect(readdirSync(real)).toEqual([]);
  });

  extended(
    '8. machine.exec past its limit: timed out, its program and pty-holder gone, nothing left in pty-exec',
    async () => {
      const dirs = nextDirs('ex');
      const execDir = posix.join(dirs.run, 'pty-exec');
      const marker = posix.join(dirs.home, 'exec-pid');
      const t0 = Date.now();
      const r = await execInHolder(holderBin, ['/bin/sh', '-c', `echo $$ > ${marker}; exec sleep 30`], {
        cwd: dirs.home,
        execDir,
        timeoutSec: 1,
      });
      expect(r.timed_out).toBe(true);
      expect(Date.now() - t0).toBeLessThan(10_000);
      const pid = Number(readFileSync(marker, 'utf8').trim());
      await waitFor(
        () => {
          try {
            process.kill(pid, 0);
            return false;
          } catch {
            return true;
          }
        },
        5000,
        'the program to end',
      );
      expect(readdirSync(execDir)).toEqual([]);
      // One that ends on its own leaves nothing either: not its program's exit.
      expect(await execInHolder(holderBin, ['/bin/sh', '-c', 'exit 3'], { cwd: dirs.home, execDir, timeoutSec: 5 })).toMatchObject({
        code: 3,
        timed_out: false,
      });
      expect(readdirSync(execDir)).toEqual([]);
    },
    20_000,
  );

  // The node tracks every terminal's screen on its one thread: feeding is
  // what a flood of output costs it. Measured about 70 MiB/s of coloured
  // build output on an Apple M-series machine (December 2026); the floor
  // here only catches a fall by an order of magnitude.
  extended('VtTracker.feed keeps up with a flood of output', () => {
    const enc = new TextEncoder();
    const line = (i: number) => `\x1b[32m${String(i).padStart(6)}\x1b[0m built \x1b[1m/usr/lib/x${i}.so\x1b[0m\r\n`;
    let text = '';
    for (let i = 0; text.length < 64 << 10; i++) text += line(i);
    const chunk = enc.encode(text);
    const vt = new VtTracker(200, 50);
    const rounds = 128; // 8 MiB
    const t0 = performance.now();
    for (let r = 0; r < rounds; r++) vt.feed(chunk);
    const mibPerSec = (chunk.byteLength * rounds) / 1048576 / ((performance.now() - t0) / 1000);
    expect(mibPerSec).toBeGreaterThan(8);
  });

  test('unit: VtTracker OSC 7/7501 & EventBus missed-snapshot overflow recovery', () => {
    const vt = new VtTracker(40, 5);
    const d1 = vt.feed(Buffer.from('hello\r\n\x1b]7;file://host/tmp/my%20dir\x07\x1b]7501;state=working;msg=go\x1b\\'));
    expect(d1.cwdChanged).toBe('/tmp/my dir');
    expect(d1.statusChanged?.status).toEqual({ state: 'working', msg: 'go' });
    const d2 = vt.feed(Buffer.from('\x1b]7501;clear\x07'));
    expect(d2.statusChanged?.status).toBeNull();
    expect(d2.statusChanged?.reported).toBe(true);

    // EventBus overflow collapses queued events into a `missed` snapshot once credit returns.
    const frames: string[] = [];
    const snapTerm = { address: 't1', state: 'live', argv: null, cwd: '/', cols: 80, rows: 24, created_ms: 1, labels: {}, screen: '' };
    const bus = new EventBus({ maxQueueItems: 2, heartbeatMs: 0, snapshot: () => [snapTerm] });
    const { sub } = bus.subscribe({}, { writeData: (b) => frames.push(b.toString('utf8')), isOpen: () => true });
    // Drain initial credit window so subsequent events queue and overflow.
    const bigPayload = 'x'.repeat(WINDOW);
    bus.emit({ type: 'updated', terminal: 't1', data: bigPayload, record: snapTerm });
    bus.emit({ type: 'updated', terminal: 't1', data: 'a', record: snapTerm });
    bus.emit({ type: 'updated', terminal: 't1', data: 'b', record: snapTerm });
    bus.emit({ type: 'updated', terminal: 't1', data: 'c', record: snapTerm });
    frames.length = 0;
    sub.addCredit(WINDOW);
    const joined = frames.join('');
    expect(joined).toContain('"method":"missed"');
    expect(joined).toContain('"address":"t1"');
    sub.close();
  });

  test('unit: sameForeground compares argv element-by-element alongside pid, name and cwd', () => {
    const base = { pid: 42, name: 'sh', argv: ['/bin/sh', '-c', 'exec /tmp/claude'], cwd: '/tmp' };
    expect(sameForeground(null, null)).toBe(true);
    expect(sameForeground(base, null)).toBe(false);
    expect(sameForeground(base, { ...base, argv: ['/bin/sh', '-c', 'exec /tmp/claude'] })).toBe(true);
    expect(sameForeground(base, { ...base, argv: ['/bin/sh', '/tmp/claude'] })).toBe(false);
    expect(sameForeground(base, { ...base, argv: ['/bin/sh', '-c', 'exec /tmp/codex'] })).toBe(false);
    expect(sameForeground(base, { ...base, argv: null })).toBe(false);
    expect(sameForeground({ ...base, argv: null }, { ...base, argv: null })).toBe(true);
    expect(sameForeground({ ...base, argv: [] }, { ...base, argv: null })).toBe(false);
    expect(sameForeground(base, { ...base, pid: 43 })).toBe(false);
    expect(sameForeground(base, { ...base, name: 'bash' })).toBe(false);
    expect(sameForeground(base, { ...base, cwd: '/var' })).toBe(false);
  });

  test('same-pid exec changing argv emits a foreground event via poll and terminal.get', async () => {
    for (const mode of ['poll', 'get'] as const) {
      const dirs = nextDirs(`fg-${mode}`);
      const go = posix.join(dirs.home, 'go');
      const ready = posix.join(dirs.home, 'ready');
      const script = posix.join(dirs.home, 'target-agent');
      writeFileSync(script, `#!/bin/sh\necho ready > '${ready}'\nsleep 30\n`, { mode: 0o755 });
      const core = new InternalCoreServer({
        dirs,
        session: `sess-fg-${mode}`,
        ptyHolderBin: holderBin,
        heartbeatMs: 0,
        foregroundPollMs: mode === 'poll' ? 40 : 0,
      });
      cleanupCores.push(core);
      await core.start();
      const { conn } = await dialCore(core.socketPath);
      try {
        const { events } = await conn.subscribe({});
        const wrapperArgv = ['/bin/sh', '-c', `while [ ! -e '${go}' ]; do sleep 0.02; done; exec /bin/sh '${script}'`];
        const term = await conn.call<Terminal>('terminal.run', {
          argv: wrapperArgv,
          cwd: dirs.home,
        });
        await nextMatchingEvent(events, (n) => n.type === 'created' && n.terminal === term.address);
        const pid = term.pid!;
        expect(pid).toBeGreaterThan(0);
        // Confirm the initial foreground is still the `-c` wrapper before releasing `go`.
        const before = await conn.call<Terminal>('terminal.get', { terminal: term.address });
        expect(before.foreground?.pid).toBe(pid);
        expect(before.foreground?.argv).toEqual(wrapperArgv);

        writeFileSync(go, '');
        await waitFor(() => existsSync(ready), 5000, 'exec target ready');
        if (mode === 'get') {
          await conn.call<Terminal>('terminal.get', { terminal: term.address });
        }
        const fgEv = await nextMatchingEvent(events, (n) => {
          if (n.type !== 'foreground' || n.terminal !== term.address) return false;
          const fg = n.data as { pid?: number; argv?: string[] | null } | null;
          return (
            fg !== null &&
            fg.pid === pid &&
            Array.isArray(fg.argv) &&
            fg.argv.length === 2 &&
            fg.argv[0] === '/bin/sh' &&
            fg.argv[1] === script
          );
        });
        expect((fgEv.data as { pid: number; argv: string[] }).pid).toBe(pid);
        expect((fgEv.data as { pid: number; argv: string[] }).argv).toEqual(['/bin/sh', script]);
        events.close();
      } finally {
        conn.close();
      }
    }
  });
});
