// The review queue's marks: what one user marked in a repository, kept
// apart from other users, machines and repositories, independent of the
// commit, bounded, and forgotten with their machine; and the routes that
// read and change them.
import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { running, sshSpec, testHub, testMachines } from '../../../../backend/kernel/testing.ts';
import { gitPlugin, MAX_MARKS_PER_REQUEST } from '../index.ts';
import { ReviewMarks, type MarkScope } from '../reviewed.ts';

const h = (n: number) => n.toString(16).padStart(64, '0');
const c = (n: number) => n.toString(16).padStart(40, '0');
const S: MarkScope = { user: 'ann', machine: 'x', repo: '/r' };
const store = (limits?: { perRepo?: number; total?: number }) => new ReviewMarks(join(tempDir('review-'), 'hub.db'), discard, limits);

test('a mark is kept per user, machine and repository', () => {
  const s = store();
  s.mark(S, [{ path: 'a.ts', contentHash: h(1), commit: c(1) }], 1000);
  expect(s.list(S)).toEqual([{ path: 'a.ts', contentHash: h(1), commit: c(1), at: 1000 }]);
  expect(s.list({ ...S, user: 'bob' })).toEqual([]);
  expect(s.list({ ...S, machine: 'y' })).toEqual([]);
  expect(s.list({ ...S, repo: '/other' })).toEqual([]);
});

// A rebase gives the same change another commit: marking it again keeps
// one mark, which names the newer commit.
test('a hunk is one mark whatever its commit', () => {
  const s = store();
  s.mark(S, [{ path: 'a.ts', contentHash: h(1), commit: c(1) }], 1000);
  s.mark(S, [{ path: 'a.ts', contentHash: h(1), commit: c(2) }], 2000);
  expect(s.list(S)).toEqual([{ path: 'a.ts', contentHash: h(1), commit: c(2), at: 2000 }]);
  // The same change in another file is another hunk.
  s.mark(S, [{ path: 'b.ts', contentHash: h(1), commit: c(2) }], 3000);
  expect(s.list(S).map((m) => m.path)).toEqual(['b.ts', 'a.ts']);
});

test('unmark forgets only the named hunks', () => {
  const s = store();
  s.mark(
    S,
    [1, 2, 3].map((n) => ({ path: 'a.ts', contentHash: h(n), commit: c(1) })),
    1000,
  );
  expect(
    s.unmark(S, [
      { path: 'a.ts', contentHash: h(2) },
      { path: 'a.ts', contentHash: h(9) },
    ]),
  ).toBe(1);
  expect(s.unmark({ ...S, user: 'bob' }, [{ path: 'a.ts', contentHash: h(1) }])).toBe(0);
  expect(
    s
      .list(S)
      .map((m) => m.contentHash)
      .sort(),
  ).toEqual([h(1), h(3)]);
});

test('the oldest marks go past the bounds', () => {
  const s = store({ perRepo: 3, total: 5 });
  for (let n = 1; n <= 5; n++) s.mark(S, [{ path: 'a.ts', contentHash: h(n), commit: c(n) }], n);
  expect(s.list(S).map((m) => m.at)).toEqual([5, 4, 3]);
  // Another repository's marks count towards the total: the oldest of all go.
  for (let n = 6; n <= 8; n++) s.mark({ ...S, repo: '/b' }, [{ path: 'a.ts', contentHash: h(n), commit: c(n) }], n);
  expect(s.list(S).map((m) => m.at)).toEqual([5, 4]);
  expect(s.list({ ...S, repo: '/b' }).map((m) => m.at)).toEqual([8, 7, 6]);
});

test('a removed machine takes its marks', () => {
  const s = store();
  s.mark(S, [{ path: 'a.ts', contentHash: h(1), commit: c(1) }], 1);
  s.mark({ ...S, machine: 'y' }, [{ path: 'a.ts', contentHash: h(1), commit: c(1) }], 1);
  s.forgetMachine('x');
  expect(s.list(S)).toEqual([]);
  expect(s.list({ ...S, machine: 'y' })).toHaveLength(1);
});

test('a hub without a settings file keeps nothing', () => {
  const s = new ReviewMarks('', discard);
  s.mark(S, [{ path: 'a.ts', contentHash: h(1), commit: c(1) }]);
  expect(s.list(S)).toEqual([]);
});

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

function hub(reviewed = store()) {
  const tc = testHub({
    catalog: [gitPlugin({ reviewed })],
    machines: testMachines([sshSpec('x', 'x', 'x', false)]),
    settings: { 'plugins.git.enabled': true },
  });
  stops.push(running(tc.hub));
  return tc;
}

const marksOf = async (res: Response) => ((await res.json()) as { marks: { path: string; contentHash: string; commit: string }[] }).marks;

// The routes need no machine online, and each user reads back only what
// they marked.
test('routes mark, list and unmark the caller’s hunks', async () => {
  const tc = hub();
  const mark = { path: 'src/a.ts', contentHash: h(1), commit: c(7) };
  const post = await tc.request('POST', '/api/m/x/p/git/reviewed', { body: JSON.stringify({ repo: '/r', marks: [mark] }), user: 'ann' });
  expect(post.status).toBe(200);
  const mine = await tc.request('GET', '/api/m/x/p/git/reviewed?repo=%2Fr', { user: 'ann' });
  expect(mine.headers.get('Cache-Control')).toBe('no-store');
  expect((await marksOf(mine)).map(({ path, contentHash, commit }) => ({ path, contentHash, commit }))).toEqual([mark]);
  expect(await marksOf(await tc.request('GET', '/api/m/x/p/git/reviewed?repo=%2Fr', { user: 'bob' }))).toEqual([]);

  const del = await tc.request('DELETE', '/api/m/x/p/git/reviewed', {
    body: JSON.stringify({ repo: '/r', marks: [{ path: 'src/a.ts', contentHash: h(1) }] }),
    user: 'ann',
  });
  expect(await del.json()).toEqual({ removed: 1 });
  expect(await marksOf(await tc.request('GET', '/api/m/x/p/git/reviewed?repo=%2Fr', { user: 'ann' }))).toEqual([]);
});

test('routes refuse what is no mark', async () => {
  const tc = hub();
  const bad = async (method: string, body: unknown) =>
    (await tc.request(method, '/api/m/x/p/git/reviewed', { body: JSON.stringify(body) })).status;
  const ok = { path: 'a', contentHash: h(1), commit: c(1) };
  expect(await bad('POST', { repo: '/r', marks: [{ ...ok, contentHash: 'abc' }] })).toBe(400);
  expect(await bad('POST', { repo: '/r', marks: [{ ...ok, commit: 'HEAD' }] })).toBe(400);
  expect(await bad('POST', { repo: '/r', marks: [] })).toBe(400);
  expect(await bad('POST', { repo: '/r', marks: Array.from({ length: MAX_MARKS_PER_REQUEST + 1 }, () => ok) })).toBe(400);
  expect(await bad('DELETE', { marks: [{ path: 'a', contentHash: h(1) }] })).toBe(400);
  expect((await tc.request('GET', '/api/m/x/p/git/reviewed')).status).toBe(400);
});
