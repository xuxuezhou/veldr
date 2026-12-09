// Desktop Web Apps partition whitelist, cleanup, and favicon cache tests (PLAN.md §13 Step 2):
// - Strict profile whitelist synced from built-in Hub `/api/web-apps`.
// - Refuses unknown and deleted profiles; allows default `persist:browser`.
// - Deleting a profile clears its partition (callback + `<userData>/Partitions/profile-<id>`).
// - Startup deletes orphaned `profile-*` dirs while preserving active ones, non-profile dirs,
//   and symlinks; never sweeps when `/api/web-apps` sync fails.
// - Favicon cache enforces max 64 icons and max 32 KiB per icon with LRU eviction on memory & disk.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { APP_ORIGIN } from './origin';
import { BROWSER_PARTITION } from './policy';
import {
  cleanupOrphanedProfileDirs,
  FaviconCache,
  MAX_FAVICON_BYTES,
  MAX_FAVICON_ICONS,
  parseWebAppsApps,
  parseWebAppsProfileIds,
  profileUserAgentModes,
  ProfileWhitelist,
} from './webApps';

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'veldr-webapps-test-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('parseWebAppsProfileIds validates IDs and enforces 64-profile cap', () => {
  assert.deepEqual(
    parseWebAppsProfileIds({
      version: 1,
      profiles: [
        { id: 'work', name: 'Work', color: 'blue' },
        { id: 'personal_1', name: 'Personal', color: '#09f' },
      ],
    }),
    ['work', 'personal_1'],
  );
  assert.equal(parseWebAppsProfileIds({ profiles: [{ id: '../evil', name: 'Bad', color: 'red' }] }), undefined);
  assert.equal(parseWebAppsProfileIds({ profiles: [{ id: '', name: 'Bad', color: 'red' }] }), undefined);
  const tooMany = Array.from({ length: 65 }, (_, i) => ({ id: `p${i}`, name: `P${i}`, color: 'blue' }));
  assert.equal(parseWebAppsProfileIds({ profiles: tooMany }), undefined);
});

test(
  'ProfileWhitelist syncs from /api/web-apps, refuses unknown/deleted profiles, sweeps orphans on startup, and clears deleted partitions',
  withTempDir(async (userData) => {
    const partDir = join(userData, 'Partitions');
    mkdirSync(join(partDir, 'profile-work'), { recursive: true });
    mkdirSync(join(partDir, 'profile-orphan'), { recursive: true });
    mkdirSync(join(partDir, 'browser'), { recursive: true });
    mkdirSync(join(partDir, 'app'), { recursive: true });
    mkdirSync(join(partDir, 'code-local_local'), { recursive: true });
    // Symlink must never be followed or deleted.
    const outside = join(userData, 'outside-target');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(partDir, 'profile-symlink'), process.platform === 'win32' ? 'junction' : 'dir');

    let hubOk = false;
    let hubProfiles = ['work', 'personal'];
    const removedCallbacks: string[] = [];

    const wl = new ProfileWhitelist({
      hub: {
        fetch: async (path) => {
          assert.equal(path, '/api/web-apps');
          if (!hubOk) return { ok: false, json: async () => ({}) };
          return {
            ok: true,
            json: async () => ({ version: 1, apps: [], profiles: hubProfiles.map((id) => ({ id, name: id, color: 'blue' })) }),
          };
        },
      },
      userDataDir: userData,
      platform: 'linux',
      onProfileRemoved: (id) => {
        removedCallbacks.push(id);
      },
    });

    // Before sync: default partition works; named profiles are refused.
    assert.deepEqual(wl.resolve(undefined), { ok: true, partition: BROWSER_PARTITION });
    assert.deepEqual(wl.resolve(''), { ok: true, partition: BROWSER_PARTITION });
    assert.deepEqual(wl.resolve('work'), { ok: false, error: 'unknown_profile' });

    // Failed startup sync must NOT delete any directories!
    assert.deepEqual(await wl.sync(), { ok: false, profiles: [] });
    assert.equal(existsSync(join(partDir, 'profile-orphan')), true);

    // Successful startup sync populates whitelist and deletes ONLY orphaned `profile-*` dirs.
    hubOk = true;
    assert.deepEqual(await wl.sync(), { ok: true, profiles: ['personal', 'work'] });
    assert.deepEqual(wl.resolve('work'), { ok: true, partition: 'persist:profile-work', profile: 'work' });
    assert.deepEqual(wl.resolve('personal'), { ok: true, partition: 'persist:profile-personal', profile: 'personal' });
    assert.deepEqual(wl.resolve('unknown'), { ok: false, error: 'unknown_profile' });
    assert.deepEqual(wl.resolve('../escape'), { ok: false, error: 'unknown_profile' });

    assert.equal(existsSync(join(partDir, 'profile-work')), true);
    assert.equal(existsSync(join(partDir, 'profile-orphan')), false, 'orphaned profile dir deleted on startup');
    assert.equal(existsSync(join(partDir, 'browser')), true, 'default browser dir preserved');
    assert.equal(existsSync(join(partDir, 'app')), true, 'app partition preserved');
    assert.equal(existsSync(join(partDir, 'code-local_local')), true, 'code partition preserved');
    assert.equal(existsSync(outside), true, 'symlink target untouched');

    // deletePartition refuses while profile is still active in /api/web-apps.
    assert.equal(await wl.deletePartition('work'), false);
    assert.equal(existsSync(join(partDir, 'profile-work')), true);

    // After removing `work` from /api/web-apps, deletePartition clears its partition and marks it deleted.
    hubProfiles = ['personal'];
    assert.equal(await wl.deletePartition('work'), true);
    assert.deepEqual(wl.resolve('work'), { ok: false, error: 'deleted_profile' });
    assert.equal(existsSync(join(partDir, 'profile-work')), false);
    assert.ok(removedCallbacks.includes('work'));

    // Invalid profile IDs are rejected by deletePartition.
    assert.equal(await wl.deletePartition('../browser'), false);
    assert.equal(existsSync(join(partDir, 'browser')), true);
  }),
);

test(
  'cleanupOrphanedProfileDirs handles case-insensitive platforms safely',
  withTempDir((userData) => {
    const partDir = join(userData, 'Partitions');
    mkdirSync(join(partDir, 'profile-Work'), { recursive: true });
    mkdirSync(join(partDir, 'profile-stale'), { recursive: true });
    const removed = cleanupOrphanedProfileDirs(userData, new Set(['work']), 'darwin');
    assert.deepEqual(removed, ['profile-stale']);
    assert.equal(existsSync(join(partDir, 'profile-Work')), true);
    assert.equal(existsSync(join(partDir, 'profile-stale')), false);
  }),
);

test(
  'FaviconCache enforces 32 KiB per-icon cap, 64-icon LRU bound on memory & disk, and safeWebUrl',
  withTempDir(async (dir) => {
    const cacheDir = join(dir, 'favicons');
    let t = 1000;
    const cache = new FaviconCache({ dir: cacheDir, now: () => ++t });

    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // Exact 32 KiB accepted, 32 KiB + 1 rejected.
    const exact = new Uint8Array(MAX_FAVICON_BYTES);
    exact.set(pngHeader);
    const over = new Uint8Array(MAX_FAVICON_BYTES + 1);
    over.set(pngHeader);
    assert.ok(cache.put('https://example.com/exact.png', 'image/png', exact)?.startsWith('data:image/png;base64,'));
    assert.equal(cache.put('https://example.com/over.png', 'image/png', over), undefined);
    // Disallowed MIME rejected.
    assert.equal(cache.put('https://example.com/bad.html', 'text/html', new TextEncoder().encode('<script>')), undefined);

    // Unsafe URLs (Hub origin, file:) never fetched by capture().
    let fetchCalls = 0;
    const fetcher = async (url: string) => {
      fetchCalls++;
      if (url.endsWith('stream-big.png')) {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(20_000));
            c.enqueue(new Uint8Array(20_000));
            c.close();
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response(pngHeader, { status: 200, headers: { 'content-type': 'image/png' } });
    };
    assert.equal(await cache.capture(`${APP_ORIGIN}/favicon.ico`, fetcher, APP_ORIGIN), '');
    assert.equal(await cache.capture('file:///tmp/icon.png', fetcher, APP_ORIGIN), '');
    assert.equal(fetchCalls, 0);

    // Streaming response exceeding 32 KiB without Content-Length is aborted & rejected.
    assert.equal(await cache.capture('https://example.com/stream-big.png', fetcher, APP_ORIGIN), '');
    assert.equal(fetchCalls, 1);

    // Valid inline data:image/png URL works without network fetch; oversized inline rejected.
    const smallData = `data:image/png;base64,${Buffer.from(pngHeader).toString('base64')}`;
    assert.equal(await cache.capture(smallData, fetcher, APP_ORIGIN), smallData);
    assert.equal(fetchCalls, 1);
    const bigData = `data:image/png;base64,${Buffer.from(over).toString('base64')}`;
    assert.equal(await cache.capture(bigData, fetcher, APP_ORIGIN), '');

    // Fill cache past 64 icons -> evicts oldest on memory & disk.
    for (let i = 0; i < MAX_FAVICON_ICONS + 10; i++) {
      assert.ok(cache.put(`https://site${i}.example.com/icon.png`, 'image/png', pngHeader));
    }
    assert.equal(cache.size, MAX_FAVICON_ICONS);
    assert.equal(readdirSync(cacheDir).filter((f) => f.endsWith('.json')).length, MAX_FAVICON_ICONS);
    assert.equal(cache.get('https://example.com/exact.png'), undefined, 'oldest evicted');
    assert.ok(cache.get(`https://site${MAX_FAVICON_ICONS + 9}.example.com/icon.png`), 'newest retained');

    // Reloading from disk restores bounded cache and ignores corrupt/oversized files.
    writeFileSync(join(cacheDir, 'deadbeefdeadbeefdeadbeefdeadbeef.json'), '{bad json');
    const reloaded = new FaviconCache({ dir: cacheDir, now: () => ++t });
    assert.equal(reloaded.size, MAX_FAVICON_ICONS);
    assert.ok(reloaded.get(`https://site${MAX_FAVICON_ICONS + 9}.example.com/icon.png`));
  }),
);

test('parseWebAppsApps keeps id, address, profile, user agent and whether the icon is detected; fails closed on what does not read', () => {
  const apps = parseWebAppsApps({
    apps: [
      { id: 'chat', name: 'Chat', url: 'https://chatgpt.com/', profile: 'work', userAgent: 'embedded' },
      { id: 'mail', name: 'Mail', url: 'https://mail.example.com/', icon: { kind: 'lucide', name: 'mail' } },
      { id: 'docs', name: 'Docs', url: 'https://docs.example.com/', icon: { kind: 'auto' } },
    ],
  });
  assert.deepEqual(apps, [
    { id: 'chat', url: 'https://chatgpt.com/', profile: 'work', userAgent: 'embedded', autoIcon: true },
    { id: 'mail', url: 'https://mail.example.com/', userAgent: 'standard', autoIcon: false },
    { id: 'docs', url: 'https://docs.example.com/', userAgent: 'standard', autoIcon: true },
  ]);
  assert.deepEqual(parseWebAppsApps({ profiles: [] }), []);
  for (const bad of [
    { apps: [{ id: '../x', url: 'https://x.example.com/' }] },
    { apps: [{ id: 'a', url: 'https://x.example.com/', userAgent: 'chrome' }] },
    { apps: [{ id: 'a', url: 'https://x.example.com/', profile: 'a/b' }] },
    { apps: [{ id: 'a', url: 42 }] },
    {
      apps: [
        { id: 'a', url: 'https://a.example.com/' },
        { id: 'a', url: 'https://b.example.com/' },
      ],
    },
    { apps: Array.from({ length: 65 }, (_, i) => ({ id: `a${i}`, url: 'https://x.example.com/' })) },
    { apps: 'x' },
  ]) {
    assert.equal(parseWebAppsApps(bad), undefined, JSON.stringify(bad).slice(0, 80));
  }
  // A profile's mode is its apps'; the Default partition is never in the map.
  assert.deepEqual([...profileUserAgentModes(apps!)], [['work', 'embedded']]);
});

test("ProfileWhitelist reports each partition's user agent mode (Default always standard) and the synced apps", async () => {
  let reply: unknown = {
    profiles: [
      { id: 'work', name: 'Work', color: 'blue' },
      { id: 'home', name: 'Home', color: 'red' },
    ],
    apps: [{ id: 'chat', url: 'https://chatgpt.com/', profile: 'work', userAgent: 'embedded' }],
  };
  const synced: string[][] = [];
  const wl = new ProfileWhitelist({
    hub: { fetch: async () => ({ ok: true, json: async () => reply }) },
    userDataDir: '',
    onAppsSynced: (apps) => synced.push(apps.map((a) => a.id)),
  });
  assert.equal(wl.userAgentMode('work'), 'standard', 'nothing known before the first sync');
  await wl.sync();
  assert.equal(wl.userAgentMode(), 'standard');
  assert.equal(wl.userAgentMode('work'), 'embedded');
  assert.equal(wl.userAgentMode('home'), 'standard');
  assert.deepEqual(
    wl.apps().map((a) => a.id),
    ['chat'],
  );
  assert.deepEqual(synced, [['chat']]);

  // A sync whose apps do not read fails closed and keeps the previous state.
  reply = { profiles: [{ id: 'work', name: 'Work', color: 'blue' }], apps: [{ id: 'chat', url: 'https://chatgpt.com/', userAgent: 'x' }] };
  assert.equal((await wl.sync()).ok, false);
  assert.equal(wl.userAgentMode('work'), 'embedded');
  assert.deepEqual(synced, [['chat']]);
});

test(
  'FaviconCache with iconsOnly keeps raster icons by their bytes (never SVG or GIF), records when each was stored, and forgets one',
  withTempDir(async (dir) => {
    let t = 5_000;
    const cache = new FaviconCache({ dir: join(dir, 'icons'), iconsOnly: true, now: () => t });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const pngUrl = `data:image/png;base64,${Buffer.from(png).toString('base64')}`;
    const gif = new TextEncoder().encode('GIF89a......');
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
    // The declared type does not matter: the bytes do.
    assert.equal(cache.put('k1', 'image/svg+xml', png), pngUrl);
    assert.equal(cache.put('k2', 'image/png', svg), undefined);
    assert.equal(cache.put('k3', 'image/gif', gif), undefined);
    const svgUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
    assert.equal(await cache.capture(svgUrl, async () => new Response(''), APP_ORIGIN), '');
    assert.deepEqual(cache.entry('k1'), { dataUrl: pngUrl, storedAt: 5_000 });
    t = 9_000;
    assert.equal(cache.entry('k1')?.storedAt, 5_000, 'reading does not change when it was stored');
    const reloaded = new FaviconCache({ dir: join(dir, 'icons'), iconsOnly: true, now: () => t });
    assert.equal(reloaded.entry('k1')?.storedAt, 5_000);
    reloaded.delete('k1');
    assert.equal(reloaded.entry('k1'), undefined);
    assert.equal(new FaviconCache({ dir: join(dir, 'icons'), iconsOnly: true }).size, 0, 'gone from disk too');
  }),
);

test("clears the site data of the Default profile or a profile the hub's list names, nothing else", async () => {
  const profiles = ['work'];
  const wl = new ProfileWhitelist({
    hub: {
      fetch: async () => ({
        ok: true,
        json: async () => ({ version: 1, apps: [], profiles: profiles.map((id) => ({ id, name: id, color: 'blue' })) }),
      }),
    },
    userDataDir: '',
  });
  const cleared: string[] = [];
  const clear = async (part: string) => void cleared.push(part);
  assert.equal(await wl.clearData('', clear), true);
  assert.equal(await wl.clearData('work', clear), true);
  assert.equal(await wl.clearData('home', clear), false, 'a profile the hub does not list');
  assert.equal(await wl.clearData('../work', clear), false, 'not a profile id');
  assert.deepEqual(cleared, ['persist:browser', 'persist:profile-work']);
});
