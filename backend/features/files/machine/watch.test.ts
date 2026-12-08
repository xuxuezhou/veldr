// Following files (watch.ts): a path's state goes out once when it is
// added and again only when it changes; directory watches are shared and
// closed with their last path; a directory not there is looked for again;
// network file systems and limits are refused, for the clients to poll.
// The fake watch below stands for inotify/FSEvents; the test with the
// system's own watch is extended (it waits on the kernel's events).
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { extended } from '#shared/testdata/extended.ts';
import { tempHome, until } from '#machine/testing.ts';
import { WatchError, type Entry, type WatchEvent } from '../protocol.ts';
import { DirWatches, NETWORK_FS_TYPES, WatchSession, type WatchDir } from './watch.ts';

/** A watch of directories the test fires itself. */
function fakeWatch() {
  const live = new Map<string, Array<{ fire: (name: string | null) => void; fail: () => void }>>();
  let opened = 0;
  const watch: WatchDir = (dir, onEvent, onError) => {
    opened++;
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
    watching: (dir: string) => (live.get(dir) ?? []).length,
    get opened() {
      return opened;
    },
  };
}

const homes: Array<{ remove(): void }> = [];
afterEach(() => {
  for (const h of homes.splice(0)) h.remove();
});
const home = () => {
  const h = tempHome();
  homes.push(h);
  return h.home;
};

const entry = (p: string, abs = p): Entry => {
  try {
    const fi = statSync(abs);
    return { path: p, exists: true, ...(fi.isDirectory() ? { is_dir: true } : {}), size: fi.size, mtime: Math.floor(fi.mtimeMs) };
  } catch {
    return { path: p, exists: false, size: 0, mtime: 0 };
  }
};

/** A session over the fake watch with immediate timers; sent: its lines. */
function session(o: { dirs?: DirWatches; max?: number; stat?: (p: string) => Promise<Entry> } = {}) {
  const fake = fakeWatch();
  const dirs = o.dirs ?? new DirWatches({ watch: fake.watch, platform: 'darwin', rewatchMs: 5, throttleMs: 0 });
  const sent: WatchEvent[] = [];
  let stats = 0;
  const s = new WatchSession({
    dirs,
    expand: (p) => p,
    stat:
      o.stat ??
      (async (p) => {
        stats++;
        return entry(p);
      }),
    send: (ev) => void sent.push(ev),
    max: o.max,
    coalesceMs: 0,
    throttleMs: 0,
  });
  return { s, sent, fake, dirs, stats: () => stats };
}

describe('watch session', () => {
  test('a path is told once when added, then only when it changes', async () => {
    const d = home();
    const p = join(d, 'paper.pdf');
    writeFileSync(p, 'one');
    const { s, sent, fake } = session();
    await s.add(p);
    expect(sent).toEqual([entry(p)]);
    // Another file of the directory, and an event that changes nothing.
    writeFileSync(join(d, 'paper.aux'), 'x');
    fake.fire(d, 'paper.aux');
    fake.fire(d, 'paper.pdf');
    await new Promise((r) => setTimeout(r, 20));
    expect(sent.length).toBe(1);
    writeFileSync(p, 'two, longer');
    fake.fire(d, 'paper.pdf');
    await until(() => sent.length === 2, 'the change');
    expect(sent[1]).toEqual(entry(p));
    // Gone, and there again (a compiler's rewrite): each told.
    unlinkSync(p);
    fake.fire(d, 'paper.pdf');
    await until(() => sent.length === 3, 'the removal');
    expect(sent[2]).toMatchObject({ path: p, exists: false });
    writeFileSync(p, 'three');
    fake.fire(d, null);
    await until(() => sent.length === 4, 'the file back');
    expect(sent[3]).toEqual(entry(p));
    s.close();
    expect(fake.watching(d)).toBe(0);
  });

  test('a burst of events is one stat', async () => {
    const d = home();
    const p = join(d, 'a.png');
    writeFileSync(p, 'x');
    const fake = fakeWatch();
    const dirs = new DirWatches({ watch: fake.watch, platform: 'darwin', throttleMs: 0 });
    let stats = 0;
    const sent: WatchEvent[] = [];
    const s = new WatchSession({
      dirs,
      expand: (x) => x,
      stat: async (x) => (stats++, entry(x)),
      send: (ev) => void sent.push(ev),
      coalesceMs: 30,
      throttleMs: 30,
    });
    await s.add(p);
    expect(stats).toBe(1);
    writeFileSync(p, 'xyz');
    for (let i = 0; i < 20; i++) fake.fire(d, 'a.png');
    await until(() => sent.length === 2, 'the change');
    expect(stats).toBe(2);
    s.close();
  });

  test('paths of a directory share its watch, closed with the last', async () => {
    const d = home();
    const { s, fake } = session();
    await s.add(join(d, 'a.png'));
    await s.add(join(d, 'b.png'));
    expect(fake.opened).toBe(1);
    s.remove(join(d, 'a.png'));
    expect(fake.watching(d)).toBe(1);
    s.remove(join(d, 'b.png'));
    expect(fake.watching(d)).toBe(0);
  });

  test('two streams share the agent’s watch of a directory', async () => {
    const d = home();
    const fake = fakeWatch();
    const dirs = new DirWatches({ watch: fake.watch, platform: 'darwin' });
    const a = session({ dirs });
    const b = session({ dirs });
    await a.s.add(join(d, 'x.pdf'));
    await b.s.add(join(d, 'x.pdf'));
    expect(fake.opened).toBe(1);
    a.s.close();
    expect(dirs.size).toBe(1);
    b.s.close();
    expect(dirs.size).toBe(0);
  });

  test('a directory is watched inside too: what changes in it is told (rev)', async () => {
    const h = home();
    const d = join(h, 'figures');
    mkdirSync(d);
    const { s, sent, fake } = session();
    await s.add(d);
    await until(() => fake.watching(d) === 1, 'the directory watched inside');
    expect(sent).toEqual([{ ...entry(d), rev: 0 }]);
    // A file written in it changes neither the directory's size nor (on
    // every system) its time: its own watch says so.
    fake.fire(d, 'plot.png');
    await until(() => sent.length === 2, 'the change inside');
    expect(sent[1]).toMatchObject({ path: d, rev: 1 });
    s.close();
    expect(fake.watching(d)).toBe(0);
    expect(fake.watching(h)).toBe(0);
  });

  test('past its limit a path is refused', async () => {
    const d = home();
    const { s, sent } = session({ max: 1 });
    await s.add(join(d, 'a.png'));
    await s.add(join(d, 'b.png'));
    expect(sent.at(-1)).toEqual({ path: join(d, 'b.png'), exists: false, size: 0, mtime: 0, error: WatchError.Limit });
    expect(s.size).toBe(1);
  });

  test('a directory whose own watch hits a limit or unsupported FS degrades instead of claiming watching', async () => {
    const h = home();
    const d = join(h, 'sub');
    mkdirSync(d);
    const fake = fakeWatch();
    const dirs = new DirWatches({ watch: fake.watch, platform: 'darwin', maxDirs: 1 });
    const { s, sent } = session({ dirs });
    // Parent h takes slot 1; inside watch of d exceeds maxDirs=1 and must degrade cleanly.
    await s.add(d);
    expect(sent).toEqual([{ path: d, exists: false, size: 0, mtime: 0, error: WatchError.Limit }]);
    expect(s.size).toBe(0);
    expect(dirs.size).toBe(0);
  });

  test('a symbolic link follows edits to its resolved target too', async () => {
    const h = home();
    const srcDir = join(h, 'src');
    const linkDir = join(h, 'links');
    mkdirSync(srcDir);
    mkdirSync(linkDir);
    const target = join(srcDir, 'real.txt');
    const link = join(linkDir, 'alias.txt');
    writeFileSync(target, 'v1');
    symlinkSync(target, link);
    const { s, sent, fake } = session();
    await s.add(link);
    expect(sent).toEqual([entry(link)]);
    expect(fake.watching(linkDir)).toBe(1);
    expect(fake.watching(srcDir)).toBe(1);
    writeFileSync(target, 'version-2');
    fake.fire(srcDir, 'real.txt');
    await until(() => sent.length === 2, 'symlink target change');
    expect(sent[1]).toEqual(entry(link));
    s.close();
    expect(fake.watching(linkDir)).toBe(0);
    expect(fake.watching(srcDir)).toBe(0);
  });

  test('a stat that fails is no change', async () => {
    const d = home();
    const p = join(d, 'a.png');
    writeFileSync(p, 'x');
    let fail = false;
    const { s, sent, fake } = session({
      stat: async (x) => (fail ? { path: x, exists: false, size: 0, mtime: 0, error: 'timeout' } : entry(x)),
    });
    await s.add(p);
    fail = true;
    fake.fire(d, 'a.png');
    await new Promise((r) => setTimeout(r, 20));
    expect(sent.length).toBe(1);
    s.close();
  });
});

describe('directory watches', () => {
  test('a directory not there yet is looked for again, and its paths told', async () => {
    const d = join(home(), 'build');
    const p = join(d, 'out.pdf');
    const { s, sent, fake } = session();
    await s.add(p);
    expect(sent).toEqual([{ path: p, exists: false, size: 0, mtime: 0 }]);
    expect(fake.watching(d)).toBe(0);
    mkdirSync(d);
    writeFileSync(p, 'pdf');
    await until(() => sent.length === 2, 'the directory found');
    expect(sent[1]).toEqual(entry(p));
    expect(fake.watching(d)).toBe(1);
    s.close();
  });

  test('a directory replaced by another is watched again', async () => {
    const h = home();
    const d = join(h, 'out');
    mkdirSync(d);
    const p = join(d, 'fig.png');
    writeFileSync(p, 'one');
    const { s, sent, fake } = session();
    await s.add(p);
    // Keep the old directory alive under another name so the replacement
    // directory gets a distinct inode instead of reusing the freed one.
    renameSync(d, join(h, 'out-old'));
    mkdirSync(d);
    writeFileSync(p, 'two!');
    // The old watch says something changed; its inode tells it is another.
    fake.fire(d, 'fig.png');
    await until(() => fake.opened === 2, 'the new directory watched');
    await until(() => sent.at(-1)?.size === 4, 'the new file told');
    s.close();
  });

  test('a network file system is not watched (Linux), nor past the limit', async () => {
    const d = home();
    const nfs = new DirWatches({ watch: fakeWatch().watch, platform: 'linux', statfsType: async () => [...NETWORK_FS_TYPES][0] });
    let code = '';
    await nfs.subscribe(d, () => {}).catch((e: { code: string }) => (code = e.code));
    expect(code).toBe(WatchError.Unsupported);
    const local = new DirWatches({ watch: fakeWatch().watch, platform: 'linux', statfsType: async () => 0xef53, maxDirs: 1 });
    await local.subscribe(d, () => {});
    await local.subscribe(join(d, 'sub'), () => {}).catch((e: { code: string }) => (code = e.code));
    expect(code).toBe(WatchError.Limit);
    local.close();
    const macRemote = new DirWatches({ watch: fakeWatch().watch, platform: 'darwin', isWatchableFs: async () => false });
    let macCode = '';
    await macRemote.subscribe(d, () => {}).catch((e: { code: string }) => (macCode = e.code));
    expect(macCode).toBe(WatchError.Unsupported);
  });

  test('a watch the system refuses is unsupported', async () => {
    const d = home();
    const dirs = new DirWatches({
      platform: 'darwin',
      watch: () => {
        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      },
      stat: async () => ({ ino: 1 }) as Stats,
    });
    let code = '';
    await dirs.subscribe(d, () => {}).catch((e: { code: string }) => (code = e.code));
    expect(code).toBe(WatchError.Unsupported);
    expect(dirs.size).toBe(0);
  });
});

describe('the system’s watch', () => {
  // inotify or FSEvents: in-place writes, an atomic replace and a removal
  // and rewrite are each told.
  extended(
    'in place, replaced, removed and written again',
    async () => {
      const d = home();
      const p = join(d, 'paper.pdf');
      writeFileSync(p, 'one');
      const sent: WatchEvent[] = [];
      const dirs = new DirWatches();
      const s = new WatchSession({ dirs, expand: (x) => x, stat: async (x) => entry(x), send: (ev) => void sent.push(ev) });
      await s.add(p);
      const told = (pred: (e: Entry) => boolean, what: string) => until(() => pred(sent.at(-1)!), what, 5000);
      writeFileSync(p, 'two, longer');
      await told((e) => e.size === 11, 'an in-place write');
      writeFileSync(join(d, '.tmp'), 'three!');
      renameSync(join(d, '.tmp'), p);
      await told((e) => e.size === 6, 'an atomic replace');
      unlinkSync(p);
      await told((e) => !e.exists, 'a removal');
      writeFileSync(p, 'four');
      await told((e) => e.exists && e.size === 4, 'the file written again');
      s.close();
      expect(dirs.size).toBe(0);
    },
    15_000,
  );
});
