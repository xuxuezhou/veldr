// Tests for machine-side GitWatchSession (machine/watchStream.ts) and
// hub-side GitWatches multiplexer (watch.ts).
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { duplexPair, type Duplex } from 'node:stream';
import { Reader } from '#shared/lib/streamio.ts';
import { readLine, writeLine } from '#shared/proto/agentproto/index.ts';
import type { AgentStream } from '#kernel/machines/transport/session.ts';
import { waitFor } from '#kernel/testing.ts';
import { tempHome, until } from '#machine/testing.ts';
import { DirWatches, type WatchDir } from '#features/files/machine/watch.ts';
import { GitWatchError, type GitWatchCommand, type GitWatchEvent } from './protocol.ts';
import { GitWatchSession } from './machine/watchStream.ts';
import { GitNotWatched, GitWatches, GitWatchUnsupported, type GitWatcher, type GitWatchMessage } from './watch.ts';

function fakeWatch() {
  const live = new Map<string, Array<{ fire: (name: string | null) => void; fail: () => void }>>();
  const watch: WatchDir = (dir, onEvent, onError) => {
    const w = { fire: onEvent, fail: () => onError(new Error('gone')) };
    live.set(dir, [...(live.get(dir) ?? []), w]);
    return {
      close: () =>
        live.set(
          dir,
          (live.get(dir) ?? []).filter((x) => x !== w),
        ),
    };
  };
  return {
    watch,
    fire: (dir: string, name: string | null) => {
      for (const w of live.get(dir) ?? []) w.fire(name);
    },
    watchingCount: () => [...live.values()].reduce((acc, xs) => acc + xs.length, 0),
  };
}

const homes: Array<{ remove(): void }> = [];
afterEach(() => {
  for (const h of homes.splice(0)) h.remove();
});
const makeRepoDir = () => {
  const h = tempHome();
  homes.push(h);
  const root = join(h.home, 'repo');
  mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), '1111111111111111111111111111111111111111\n');
  return root;
};

describe.skipIf(process.platform === 'win32')('GitWatchSession (machine)', () => {
  test('emits initial tokens, coalesces .git metadata & working-tree events, filters .git/.lock/node_modules, and closes cleanly', async () => {
    const root = makeRepoDir();
    const fake = fakeWatch();
    let recFire: ((rel: string | null) => void) | undefined;
    let recClosed = false;
    const dirs = new DirWatches({ watch: fake.watch, platform: 'darwin', rewatchMs: 10, throttleMs: 0 });
    const sent: GitWatchEvent[] = [];
    const s = new GitWatchSession({
      dirs,
      expand: (p) => p,
      send: (ev) => sent.push(ev),
      platform: 'darwin',
      recursiveWatch: (_r, onEvent) => {
        recFire = onEvent;
        return { close: () => void (recClosed = true) };
      },
      metaCoalesceMs: 5,
      metaThrottleMs: 5,
      worktreeCoalesceMs: 5,
      worktreeThrottleMs: 5,
    });

    await s.add(root);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ repo: root, worktreeRev: 0 });
    expect(sent[0].token).toBeTruthy();

    // Ignored recursive working-tree paths (.git, node_modules) raise no event.
    recFire?.('.git/index.lock');
    recFire?.('node_modules/pkg/index.js');
    await new Promise((r) => setTimeout(r, 25));
    expect(sent).toHaveLength(1);

    // Working-tree source edit increments worktreeRev.
    recFire?.('src/app.ts');
    await until(() => sent.length === 2, 'worktreeRev bump');
    expect(sent[1]).toMatchObject({ repo: root, worktreeRev: 1, token: sent[0].token });

    // .git ref update advances token & refs.
    writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), '2222222222222222222222222222222222222222\n');
    fake.fire(join(root, '.git', 'refs', 'heads'), 'main');
    await until(() => sent.length === 3, '.git refs token update');
    expect(sent[2].token).not.toBe(sent[0].token);
    expect(sent[2].refs).not.toBe(sent[0].refs);

    // .git/worktrees addition advances config token.
    const prevConfig = sent[2].config;
    mkdirSync(join(root, '.git', 'worktrees', 'wt1'), { recursive: true });
    fake.fire(join(root, '.git', 'worktrees'), 'wt1');
    await until(() => sent.length === 4, '.git/worktrees config token update');
    expect(sent[3].config).not.toBe(prevConfig);

    s.close();
    expect(recClosed).toBe(true);
    expect(dirs.size).toBe(0);
    expect(fake.watchingCount()).toBe(0);
  });

  test('marks Linux working tree degraded when directory count exceeds maxLinuxWorktreeDirs while keeping .git watched', async () => {
    const root = makeRepoDir();
    mkdirSync(join(root, 'a'));
    mkdirSync(join(root, 'b'));
    const fake = fakeWatch();
    const dirs = new DirWatches({ watch: fake.watch, platform: 'linux', rewatchMs: 10, throttleMs: 0 });
    const sent: GitWatchEvent[] = [];
    const s = new GitWatchSession({
      dirs,
      expand: (p) => p,
      send: (ev) => sent.push(ev),
      platform: 'linux',
      maxLinuxWorktreeDirs: 2,
      metaCoalesceMs: 0,
      metaThrottleMs: 0,
    });
    await s.add(root);
    expect(sent[0]).toMatchObject({ repo: root, degraded: true });
    s.close();
    expect(dirs.size).toBe(0);
  });

  test('reports not_a_repo for non-repository paths', async () => {
    const h = tempHome();
    homes.push(h);
    const fake = fakeWatch();
    const dirs = new DirWatches({ watch: fake.watch, platform: 'darwin' });
    const sent: GitWatchEvent[] = [];
    const s = new GitWatchSession({ dirs, expand: (p) => p, send: (ev) => sent.push(ev) });
    await s.add(h.home);
    expect(sent).toEqual([{ repo: h.home, error: GitWatchError.NotRepo }]);
    s.close();
  });
});

describe('GitWatches (hub)', () => {
  const watches: GitWatches[] = [];
  afterEach(() => {
    for (const w of watches.splice(0)) w.close();
  });

  function nodeStub() {
    const streams: Array<{ side: Duplex; commands: GitWatchCommand[] }> = [];
    let refuse: Error | undefined;
    return {
      streams,
      refuse: (e?: Error) => (refuse = e),
      open: async (_id: string, signal: AbortSignal): Promise<AgentStream> => {
        if (refuse) throw refuse;
        const [hub, side] = duplexPair();
        signal.addEventListener('abort', () => hub.destroy(), { once: true });
        const reader = new Reader(side);
        const s = { side, commands: [] as GitWatchCommand[] };
        streams.push(s);
        void (async () => {
          try {
            for (;;) s.commands.push(await readLine<GitWatchCommand>(reader));
          } catch {
            // closed
          }
        })();
        return { stream: hub as never, reader: new Reader(hub) };
      },
      tell: (ev: object) => writeLine(streams.at(-1)!.side, ev),
    };
  }

  function makePage(may: (m: string, repo?: string) => boolean = () => true) {
    const got: GitWatchMessage[] = [];
    const w: GitWatcher = { send: (_m, d) => got.push(d), may };
    return { w, got };
  }

  test('multiplexes repositories across pages, handles older nodes, and closes stream when last subscriber leaves', async () => {
    const n = nodeStub();
    const gw = new GitWatches({ ready: () => true, open: n.open, retryMs: 5, maxRetryMs: 20 });
    watches.push(gw);
    const a = makePage();
    const b = makePage();
    gw.set(a.w, 'm1', ['/r1', '/r2']);
    gw.set(b.w, 'm1', ['/r1']);
    await waitFor('stream opened', () => n.streams.length === 1);
    await n.tell({ repo: '/r1', token: 't1', refs: 'rf1', config: 'c1', worktreeRev: 0 });
    await waitFor('both pages heard change', () => a.got.length === 2 && b.got.length === 2);
    expect(a.got[0]).toEqual({ t: 'watch', repo: '/r1', state: 'watching' });
    expect(b.got[1]).toEqual({ t: 'change', repo: '/r1', token: 't1', refs: 'rf1', config: 'c1', worktreeRev: 0 });

    gw.drop(a.w);
    gw.drop(b.w);
    expect(gw.followed('m1')).toEqual([]);

    // Older node refusing watchStream marks unsupported until reconnect.
    n.refuse(new GitWatchUnsupported('unknown action'));
    const c = makePage();
    gw.set(c.w, 'm1', ['/r1']);
    await waitFor('unsupported reported', () => c.got.some((x) => x.t === 'watch' && x.state === GitNotWatched.Unsupported));
  });
});
