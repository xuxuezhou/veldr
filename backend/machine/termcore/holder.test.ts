import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachPtyHolder, discoverHolders, spawnPtyHolder, type PtyExit, type PtyHolderClient } from './holder.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const BUILD_SH = posix.join(REPO_ROOT, 'native/build.sh');

const decoder = new TextDecoder();

function waitFor(pred: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  if (pred()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (pred()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        clearInterval(timer);
        reject(new Error(`timed out after ${timeoutMs}ms waiting for ${label}`));
      }
    }, 15);
    timer.unref?.();
  });
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

describe.skipIf(process.platform === 'win32')('pty-holder', () => {
  let tmpDir = '';
  let binPath = '';
  let seqCounter = 0;
  const activeHolders: Array<{ sockPath: string; client?: PtyHolderClient; holderPid?: number }> = [];

  const nextSock = (label: string): string => posix.join(tmpDir, `${label}-${++seqCounter}.sock`);

  async function trackSpawn(label: string, opts: Omit<Parameters<typeof spawnPtyHolder>[1], 'sockPath'> & { sockPath?: string }) {
    const sockPath = opts.sockPath ?? nextSock(label);
    const client = await spawnPtyHolder(binPath, { ...opts, sockPath });
    activeHolders.push({ sockPath, client, holderPid: client.holderPid });
    return { sockPath, client };
  }

  beforeAll(() => {
    // Keep socket paths short (macOS sun_path limit is 104 bytes).
    tmpDir = mkdtempSync('/tmp/ph-');
    const explicit = process.env.PTY_HOLDER_BIN;
    if (explicit && existsSync(explicit)) {
      binPath = explicit;
    } else {
      binPath = posix.join(tmpDir, 'pty-holder');
      execFileSync(BUILD_SH, ['host', 'pty-holder', binPath], { stdio: 'pipe' });
    }
  });

  afterEach(async () => {
    for (const entry of activeHolders.splice(0)) {
      if (entry.client && !entry.client.closed) {
        await entry.client.stop().catch(() => {});
      } else if (existsSync(entry.sockPath)) {
        try {
          const c = await attachPtyHolder(entry.sockPath, { timeoutMs: 500 });
          await c.stop();
        } catch {
          if (entry.holderPid) {
            try {
              process.kill(entry.holderPid, 'SIGKILL');
            } catch {
              // already gone
            }
          }
        }
      }
    }
  });

  afterAll(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  test('spawns /bin/sh, reports HELLO metadata, and streams DATA with advancing seq', async () => {
    const { client } = await trackSpawn('basic', {
      argv: ['/bin/sh'],
      cols: 80,
      rows: 24,
    });

    expect(client.info.v).toBe(1);
    expect(client.info.pid).toBeGreaterThan(0);
    expect(client.info.pgid).toBe(client.info.pid);
    expect(client.info.cols).toBe(80);
    expect(client.info.rows).toBe(24);
    expect(client.info.exited).toBe(false);
    expect(client.info.exit_code).toBe(0);
    expect(client.info.signal).toBe(0);

    let output = '';
    const seqs: bigint[] = [];
    client.onData((chunk, seq) => {
      seqs.push(seq);
      output += decoder.decode(chunk, { stream: true });
    });

    await client.write('printf "hello_%s\\n" pty\n');
    await waitFor(() => output.includes('hello_pty'), 5000, 'hello_pty output');
    await client.write('printf "second_%s\\n" line\n');
    await waitFor(() => output.includes('second_line'), 5000, 'second_line output');

    expect(seqs.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < seqs.length; i++) {
      expect(seqs[i]!).toBeGreaterThan(0n);
      if (i > 0) expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    }

    const st = await client.status();
    expect(st.pid).toBe(client.info.pid);
    expect(st.ring_end_seq).toBeGreaterThanOrEqual(seqs[seqs.length - 1]!);
  });

  test('an argument that reads like --detach (a relative cwd) reaches the detached holder; --detach twice is refused', async () => {
    const dir = posix.join(tmpDir, `cwd-${++seqCounter}`);
    await mkdir(posix.join(dir, '--detach'), { recursive: true });
    const sockPath = nextSock('cwd');
    const out = execFileSync(binPath, ['--detach', '--sock', sockPath, '--cwd', '--detach', '--', '/bin/sh', '-c', 'pwd; sleep 30'], {
      cwd: dir,
      encoding: 'utf8',
    });
    activeHolders.push({ sockPath, holderPid: (JSON.parse(out) as { holder_pid: number }).holder_pid });
    const client = await attachPtyHolder(sockPath, { timeoutMs: 2000 });
    activeHolders[activeHolders.length - 1].client = client;
    let text = '';
    client.onData((d) => (text += Buffer.from(d).toString('utf8')));
    await client.replay(0n);
    for (const until = Date.now() + 5000; !text.includes('/--detach') && Date.now() < until;) await new Promise((r) => setTimeout(r, 20));
    expect(text).toContain(`${dir.split('/').pop()}/--detach`);
    expect(() =>
      execFileSync(binPath, ['--detach', '--detach', '--sock', nextSock('twice'), '--', '/bin/true'], { stdio: 'pipe' }),
    ).toThrow();
  });

  test('resizes PTY to 120x40 and stty size reports 40 120', async () => {
    const { client } = await trackSpawn('resize', {
      argv: ['/bin/sh'],
      cols: 80,
      rows: 24,
    });

    let output = '';
    client.onData((chunk) => {
      output += decoder.decode(chunk, { stream: true });
    });

    await client.resize(120, 40);
    const st = await client.status();
    expect(st.cols).toBe(120);
    expect(st.rows).toBe(40);

    await client.write('stty size\n');
    await waitFor(() => /\b40 120\b/.test(output), 5000, 'stty size 40 120');
  });

  test('hot-reattach survival: disconnect leaves shell alive, replay restores ring output, live I/O continues', async () => {
    const { sockPath, client: client1 } = await trackSpawn('reattach', {
      argv: ['/bin/sh'],
      cols: 80,
      rows: 24,
    });

    const childPid = client1.info.pid;
    let out1 = '';
    client1.onData((chunk) => {
      out1 += decoder.decode(chunk, { stream: true });
    });

    await client1.write('printf "marker_1_%s\\n" persist\n');
    await waitFor(() => out1.includes('marker_1_persist'), 5000, 'marker_1_persist on client1');

    // Simulate node crash/restart by detaching without STOP.
    client1.disconnect();
    expect(client1.closed).toBe(true);

    // Child shell must remain alive after client disconnect.
    expect(isProcessAlive(childPid)).toBe(true);

    // Hot-reattach a brand new client to the same socket.
    const client2 = await attachPtyHolder(sockPath);
    activeHolders.push({ sockPath, client: client2 });

    expect(client2.info.pid).toBe(childPid);
    expect(client2.info.exited).toBe(false);

    let replayed = '';
    let live = '';
    let replayDone = false;
    let liveSeq = 0n;
    client2.onData((chunk, seq) => {
      const text = decoder.decode(chunk, { stream: true });
      if (!replayDone) replayed += text;
      else {
        live += text;
        liveSeq = seq;
      }
    });

    const replayEndSeq = await client2.replay(0n);
    replayDone = true;

    expect(replayEndSeq).toBeGreaterThan(0n);
    expect(replayed).toContain('marker_1_persist');

    await client2.write('printf "marker_2_%s\\n" live\n');
    await waitFor(() => live.includes('marker_2_live'), 5000, 'marker_2_live on client2');
    expect(liveSeq).toBeGreaterThan(replayEndSeq);
  });

  test('delivers SIGINT to interrupt sleep, reports EXITED { exit_code: 42, signal: 0 }, and unlinks socket', async () => {
    const { sockPath, client } = await trackSpawn('signal-exit', {
      argv: ['/bin/sh'],
      cols: 80,
      rows: 24,
    });

    let output = '';
    client.onData((chunk) => {
      output += decoder.decode(chunk, { stream: true });
    });

    const exitedPromise = new Promise<PtyExit>((resolve) => {
      client.onExit(resolve);
    });

    await client.write('printf "BEFORE_%s\\n" SLEEP; sleep 30; printf "AFTER_%s\\n" SLEEP\n');
    await waitFor(() => output.includes('BEFORE_SLEEP'), 5000, 'BEFORE_SLEEP marker');
    // Give the shell a moment to enter sleep 30 before delivering SIGINT.
    await new Promise((r) => setTimeout(r, 80));

    await client.signal('SIGINT');
    await client.write('printf "INTERRUPTED_%s\\n" OK\n');
    await waitFor(() => output.includes('INTERRUPTED_OK'), 5000, 'INTERRUPTED_OK after SIGINT');

    await client.write('exit 42\n');
    const exit = await exitedPromise;
    expect(exit).toEqual({ exit_code: 42, signal: 0 });

    // Disconnecting after receiving EXITED lets the holder unlink its socket and exit immediately.
    client.disconnect();
    await waitFor(() => !existsSync(sockPath), 3000, 'socket unlink after exit');
  });

  test('creates unix socket with 0600 permissions', async () => {
    const { sockPath } = await trackSpawn('perms', {
      argv: ['/bin/sh'],
      cols: 80,
      rows: 24,
    });

    const st = await lstat(sockPath);
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
  });

  test('discoverHolders finds live holders, skips stale sockets, and prunes stale sockets on request', async () => {
    const ptyDir = posix.join(tmpDir, 'pty');
    await mkdir(ptyDir, { recursive: true, mode: 0o700 });

    const { client: c1 } = await trackSpawn('disc-a', {
      sockPath: posix.join(ptyDir, 'term-a.sock'),
      argv: ['/bin/sh'],
    });
    const { client: c2 } = await trackSpawn('disc-b', {
      sockPath: posix.join(ptyDir, 'term-b.sock'),
      argv: ['/bin/sh'],
    });

    // Spawn a third holder and SIGKILL it to create a genuine stale unix socket.
    const staleSock = posix.join(ptyDir, 'stale.sock');
    const staleClient = await spawnPtyHolder(binPath, {
      sockPath: staleSock,
      argv: ['/bin/sh'],
    });
    expect(staleClient.holderPid).toBeDefined();
    process.kill(staleClient.holderPid!, 'SIGKILL');
    await waitFor(() => staleClient.closed, 3000, 'stale holder close');
    expect(existsSync(staleSock)).toBe(true);

    const pid1 = c1.info.pid;
    const pid2 = c2.info.pid;
    c1.disconnect();
    c2.disconnect();

    const found = await discoverHolders(ptyDir);
    expect(found.map((h) => h.addr)).toEqual(['term-a', 'term-b']);
    expect(found[0]!.info.pid).toBe(pid1);
    expect(found[1]!.info.pid).toBe(pid2);
    expect(existsSync(staleSock)).toBe(true);

    // Live shells remain untouched by discovery.
    expect(isProcessAlive(pid1)).toBe(true);
    expect(isProcessAlive(pid2)).toBe(true);

    const foundPruned = await discoverHolders(ptyDir, { pruneStale: true });
    expect(foundPruned.map((h) => h.addr)).toEqual(['term-a', 'term-b']);
    expect(existsSync(staleSock)).toBe(false);
  });

  test('seamless client takeover supersedes older client and stop() cleans up child + socket', async () => {
    const { sockPath, client: client1 } = await trackSpawn('takeover', {
      argv: ['/bin/sh'],
    });
    const childPid = client1.info.pid;

    const c1Closed = new Promise<void>((resolve) => {
      client1.onClose(() => resolve());
    });

    const client2 = await attachPtyHolder(sockPath);
    activeHolders.push({ sockPath, client: client2 });

    await c1Closed;
    expect(client1.closed).toBe(true);
    expect(client2.closed).toBe(false);
    expect(client2.info.pid).toBe(childPid);

    await client2.stop();
    await waitFor(() => !existsSync(sockPath), 3000, 'socket unlink after stop');
    await waitFor(() => !isProcessAlive(childPid), 3000, 'child exit after stop');
  });

  test('ring buffer wraps cleanly at configured cap and clamps replay from_seq to ring_start_seq', async () => {
    const ringCap = 65536;
    const { sockPath, client: client1 } = await trackSpawn('ring-wrap', {
      argv: ['/bin/sh'],
      ringBytes: ringCap,
    });

    let live = '';
    client1.onData((chunk) => {
      live += decoder.decode(chunk, { stream: true });
    });

    await client1.write(
      'awk \'BEGIN{for(i=0;i<1800;i++) printf "L%04d_01234567890123456789012345678901234567890123456789\\n", i; printf "WRAP_%s\\n", "END"}\'\n',
    );
    await waitFor(() => live.includes('WRAP_END'), 5000, 'WRAP_END output');

    const st = await client1.status();
    expect(st.ring_end_seq).toBeGreaterThan(BigInt(ringCap));
    expect(st.ring_start_seq).toBeGreaterThan(0n);
    expect(st.ring_end_seq - st.ring_start_seq).toBe(BigInt(ringCap));

    client1.disconnect();

    const client2 = await attachPtyHolder(sockPath);
    activeHolders.push({ sockPath, client: client2 });

    let replayBytes = 0;
    let replayed = '';
    client2.onData((chunk) => {
      replayBytes += chunk.byteLength;
      replayed += decoder.decode(chunk, { stream: true });
    });

    const endSeq = await client2.replay(0n);
    expect(endSeq).toBe(st.ring_end_seq);
    expect(replayBytes).toBe(ringCap);
    expect(replayed).toContain('WRAP_END');
    expect(replayed).not.toContain('L0000_');
  });

  test('late-reattach during exit grace window still observes exit status', async () => {
    const { sockPath, client: client1 } = await trackSpawn('late-exit', {
      argv: ['/bin/sh', '-c', 'echo BYE_MSG; sleep 0.15; exit 7'],
      exitGraceMs: 3000,
    });

    // Disconnect before child exits.
    client1.disconnect();
    await new Promise((r) => setTimeout(r, 350));

    // Socket should still be open within exit-grace-ms.
    expect(existsSync(sockPath)).toBe(true);
    const client2 = await attachPtyHolder(sockPath);
    activeHolders.push({ sockPath, client: client2 });

    expect(client2.info.exited).toBe(true);
    expect(client2.info.exit_code).toBe(7);
    expect(client2.info.signal).toBe(0);

    let replayed = '';
    client2.onData((chunk) => {
      replayed += decoder.decode(chunk, { stream: true });
    });
    await client2.replay(0n);
    expect(replayed).toContain('BYE_MSG');

    await client2.stop();
    await waitFor(() => !existsSync(sockPath), 3000, 'socket unlink after late stop');
  });
});
