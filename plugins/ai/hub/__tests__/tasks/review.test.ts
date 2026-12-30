import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fail } from '../../../../../backend/kernel/fail.ts';
import { openShared } from '../../../../../backend/shared/store/index.ts';
import { AiStore, MemoryAiStore } from '../../store.ts';
import type { ReviewRunRequest } from '../../../protocol.ts';
import { PROMPT_VERSION } from '../../prompts.ts';
import { computeReviewCacheKey, parseReviewOutput, ReviewService } from '../../tasks/review.ts';

const H1 = '1'.repeat(64);
const C1 = '2'.repeat(64);

function makeReq(overrides: Partial<ReviewRunRequest> = {}): ReviewRunRequest {
  return {
    task: 'review',
    machine: 'local',
    repo: '/repo/demo',
    language: 'en',
    scope: 'hunk',
    files: [
      {
        path: 'src/a.ts',
        mode: 'worktree',
        hunks: [
          {
            hunkId: 'h1',
            contentHash: H1,
            contextHash: C1,
            oldStart: 10,
            oldLines: 2,
            newStart: 10,
            newLines: 3,
            diffText: '-old()\n+new()\n+check()',
          },
        ],
      },
    ],
    ...overrides,
  };
}

describe('computeReviewCacheKey & parseReviewOutput', () => {
  test('cache key is sensitive to all 8 composite fields and nothing else', () => {
    const base = {
      machine: 'm1',
      repo: '/repo/a',
      path: 'src/a.ts',
      hunkDigest: H1,
      language: 'en',
      provider: 'openai',
      model: 'gpt-4.1-mini',
      promptVersion: 'v1',
    };
    const baseKey = computeReviewCacheKey(base);
    expect(baseKey).toMatch(/^[a-f0-9]{64}$/);
    // The hunk's surroundings and the diff's mode are not part of the key.
    expect(computeReviewCacheKey({ ...base, ...({ contextDigest: '8'.repeat(64), mode: 'staged' } as object) })).toBe(baseKey);
    const mutations: Array<Partial<typeof base>> = [
      { machine: 'm2' },
      { repo: '/repo/b' },
      { path: 'src/b.ts' },
      { hunkDigest: '9'.repeat(64) },
      { language: 'zh-CN' },
      { provider: 'anthropic' },
      { model: 'gpt-5-mini' },
      { promptVersion: 'v2' },
    ];
    for (const m of mutations) {
      expect(computeReviewCacheKey({ ...base, ...m })).not.toBe(baseKey);
    }
  });

  test('parseReviewOutput handles raw JSON, markdown code fences, and surrounding prose', () => {
    expect(parseReviewOutput('{"items":[{"hunkId":"h1","summary":"Fixed null check."}]}').get('h1')).toBe('Fixed null check.');
    expect(parseReviewOutput('Here is the review:\n```json\n{"items":[{"hunkId":"h2","summary":"Adds retry."}]}\n```').get('h2')).toBe(
      'Adds retry.',
    );
    expect(parseReviewOutput('Summary: {"items":[{"hunkId":"h3","summary":"Refactors loop."}]} done.').get('h3')).toBe('Refactors loop.');
    expect(
      parseReviewOutput('<think>Analyzing diff...</think>\n```json\n{"items":[{"hunkId":"h4","summary":"Handles empty list."}]}\n```').get(
        'h4',
      ),
    ).toBe('Handles empty list.');
    expect(parseReviewOutput('```ts\nconst x = 1;\n```\n```json\n[{"hunkId":"h5","summary":"Array fallback."}]\n```').get('h5')).toBe(
      'Array fallback.',
    );
    expect(parseReviewOutput('{"hunkId":"h6","summary":"Single object fallback."}').get('h6')).toBe('Single object fallback.');
    // ACP edge cases: outer ```json fence containing nested triple backticks inside summary, tilde fences, jsonc, BOM, and trailing prose with braces.
    expect(
      parseReviewOutput('\uFEFF```json\n{"items":[{"hunkId":"h7","summary":"Replace ```var``` with ```const```."}]}\n```').get('h7'),
    ).toBe('Replace ```var``` with ```const```.');
    expect(
      parseReviewOutput('~~~jsonc\n{"items":[{"hunkId":"h8","summary":"Handles tilde fence."}]}\n~~~\nNote: applies to {a, b}.').get('h8'),
    ).toBe('Handles tilde fence.');
    expect(
      parseReviewOutput('Here is the review:\n{"items":[{"hunkId":"h9","summary":"Balanced JSON."}]}\nExtra note: {not json}').get('h9'),
    ).toBe('Balanced JSON.');
    expect(parseReviewOutput('not json at all').size).toBe(0);
  });
});

describe('ReviewService', () => {
  test('caches explanations, serves cacheOnly & subsequent hits without provider call, and skips binary/oversized hunks', async () => {
    const store = new MemoryAiStore();
    const svc = new ReviewService(store);
    let calls = 0;

    const generate = async (req: { user: string }) => {
      calls++;
      const m = /hunkId=(p0_h1)/.exec(req.user);
      return {
        text: JSON.stringify({ items: [{ hunkId: m?.[1] ?? 'p0_h1', summary: 'Replaces old() with new() and adds check().' }] }),
        model: 'gpt-4.1-mini',
        inputTokens: 50,
        outputTokens: 20,
      };
    };

    const req = makeReq({
      files: [
        ...makeReq().files,
        { path: 'logo.png', binary: true, hunks: [] },
        {
          path: 'huge.ts',
          hunks: [
            {
              hunkId: 'big-lines',
              contentHash: '3'.repeat(64),
              contextHash: '4'.repeat(64),
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              // Even if client-reported oldLines/newLines are small, >200 actual diff lines is rejected.
              diffText: '+x\n'.repeat(210),
            },
            {
              hunkId: 'big-bytes',
              contentHash: '5'.repeat(64),
              contextHash: '6'.repeat(64),
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              diffText: '+' + 'a'.repeat(20_000),
            },
          ],
        },
      ],
    });

    // cacheOnly miss returns unavailable(cache_miss) with 0 provider calls.
    const precheck = await svc.run(makeReq({ cacheOnly: true }), {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      signal: new AbortController().signal,
      generate,
    });
    expect(calls).toBe(0);
    expect(precheck.items[0]).toMatchObject({ hunkId: 'h1', status: 'unavailable', reason: 'cache_miss' });

    const first = await svc.run(req, {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      signal: new AbortController().signal,
      generate,
    });
    expect(calls).toBe(1);
    expect(first.items[0]).toMatchObject({ hunkId: 'h1', status: 'ok', summary: 'Replaces old() with new() and adds check().' });
    expect(first.items[1]).toMatchObject({ path: 'logo.png', status: 'unavailable', reason: 'binary' });
    expect(first.items[2]).toMatchObject({ hunkId: 'big-lines', status: 'unavailable', reason: 'too_large' });
    expect(first.items[3]).toMatchObject({ hunkId: 'big-bytes', status: 'unavailable', reason: 'too_large' });

    // Second call (and cacheOnly) hits cache with zero provider invocations.
    const second = await svc.run(makeReq({ cacheOnly: true }), {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      signal: new AbortController().signal,
      generate,
    });
    expect(calls).toBe(1);
    expect(second.items[0]).toMatchObject({ hunkId: 'h1', status: 'cached', summary: 'Replaces old() with new() and adds check().' });
  });

  test('batches >12 uncached hunks across multiple LLM calls and prevents cross-file hunkId collision poisoning', async () => {
    const store = new MemoryAiStore();
    const svc = new ReviewService(store);
    let calls = 0;

    // 14 unique hunks -> 2 batches (12 + 2).
    const manyHunks = Array.from({ length: 14 }, (_, i) => ({
      hunkId: `h${i}`,
      contentHash: String(i + 1).padStart(64, 'a'),
      contextHash: String(i + 1).padStart(64, 'b'),
      oldStart: i + 1,
      oldLines: 1,
      newStart: i + 1,
      newLines: 1,
      diffText: `-old${i}\n+new${i}`,
    }));
    const batchRes = await svc.run(makeReq({ scope: 'batch', files: [{ path: 'src/big.ts', hunks: manyHunks }] }), {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      signal: new AbortController().signal,
      generate: async (gReq) => {
        calls++;
        const ids = [...gReq.user.matchAll(/hunkId=(p\d+_h\d+)/g)].map((m) => m[1]!);
        return {
          text: JSON.stringify({ items: ids.map((id) => ({ hunkId: id, summary: `Reviewed ${id}` })) }),
          model: 'gpt-4.1-mini',
        };
      },
    });
    expect(calls).toBe(2);
    expect(batchRes.items).toHaveLength(14);
    expect(batchRes.items.every((it) => it.status === 'ok')).toBe(true);

    // Multi-file duplicate hunkId ("h0" in both files): if model drops p0_/p1_ prefix,
    // neither file may receive the ambiguous bare hunkId or poison the cache.
    const dupStore = new MemoryAiStore();
    const dupSvc = new ReviewService(dupStore);
    const dupRes = await dupSvc.run(
      makeReq({
        scope: 'batch',
        files: [
          {
            path: 'src/a.ts',
            hunks: [
              {
                hunkId: 'h0',
                contentHash: 'a'.repeat(64),
                contextHash: C1,
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 1,
                diffText: '-a\n+b',
              },
            ],
          },
          {
            path: 'src/b.ts',
            hunks: [
              {
                hunkId: 'h0',
                contentHash: 'b'.repeat(64),
                contextHash: C1,
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 1,
                diffText: '-c\n+d',
              },
            ],
          },
        ],
      }),
      {
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        signal: new AbortController().signal,
        generate: async () => ({
          text: JSON.stringify({ items: [{ hunkId: 'h0', summary: 'Ambiguous bare id' }] }),
          model: 'claude-haiku-4-5',
        }),
      },
    );
    expect(dupRes.items[0]!.status).toBe('error');
    expect(dupRes.items[1]!.status).toBe('error');
    expect(dupStore.cacheSummary().totalEntries).toBe(0);
  });

  test("names the model the provider reported: an agent on its own default model (the purpose's model '') shows the one it ran", async () => {
    const store = new MemoryAiStore();
    const svc = new ReviewService(store);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const generate = async () => {
      await gate;
      return { text: JSON.stringify({ items: [{ hunkId: 'p0_h1', summary: 'Explained by the agent.' }] }), model: 'claude-sonnet-4-5' };
    };
    const exec = () => ({ provider: 'claude', model: '', signal: new AbortController().signal, generate });
    const first = svc.run(makeReq(), exec());
    const joined = svc.run(makeReq(), exec());
    release();
    const [r1, r2] = await Promise.all([first, joined]);
    expect(r1).toMatchObject({ provider: 'claude', model: 'claude-sonnet-4-5' });
    expect(r1.items[0]).toMatchObject({ status: 'ok', model: 'claude-sonnet-4-5' });
    expect(r2.items[0]).toMatchObject({ status: 'joined', model: 'claude-sonnet-4-5' });
    // Cached under the purpose's choice (''), with the model that wrote it.
    const hit = await svc.run(makeReq({ cacheOnly: true }), exec());
    expect(hit.items[0]).toMatchObject({ status: 'cached', summary: 'Explained by the agent.', model: 'claude-sonnet-4-5' });
    // A cache-only answer names the purpose's model: no provider ran.
    expect(hit.model).toBe('');
    // A provider that reports no model: the purpose's.
    const quiet = await new ReviewService(new MemoryAiStore()).run(makeReq(), {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      signal: new AbortController().signal,
      generate: async () => ({ text: JSON.stringify({ items: [{ hunkId: 'p0_h1', summary: 'Quiet.' }] }), model: '' }),
    });
    expect(quiet.items[0]).toMatchObject({ status: 'ok', model: 'gpt-4.1-mini' });
    expect(quiet.model).toBe('gpt-4.1-mini');
  });

  // The review queue's one sentence per hunk: asked for in its own words,
  // and cached apart from the full explanation of the same hunk.
  test('a brief review asks for one sentence and never mixes with the full explanation', async () => {
    const svc = new ReviewService(new MemoryAiStore());
    const systems: string[] = [];
    const exec = (summary: string) => ({
      provider: 'openai',
      model: 'gpt-4.1-mini',
      signal: new AbortController().signal,
      generate: async (g: { system: string }) => {
        systems.push(g.system);
        return { text: JSON.stringify({ items: [{ hunkId: 'p0_h1', summary }] }), model: '' };
      },
    });
    const brief = await svc.run(makeReq({ brief: true }), exec('Checks the input before using it.'));
    expect(brief.promptVersion).toBe(PROMPT_VERSION.reviewBrief);
    expect(systems[0]).toContain('exactly one short sentence');
    // The full explanation is not the brief one's cache entry.
    const fullMiss = await svc.run(makeReq({ cacheOnly: true }), exec('unused'));
    expect(fullMiss.items[0]).toMatchObject({ status: 'unavailable', reason: 'cache_miss' });
    const full = await svc.run(makeReq(), exec('A longer explanation.'));
    expect(systems[1]).not.toContain('exactly one short sentence');
    expect(full.items[0]).toMatchObject({ status: 'ok', summary: 'A longer explanation.' });
    // Each is read back from its own entry.
    expect((await svc.run(makeReq({ brief: true, cacheOnly: true }), exec('unused'))).items[0]).toMatchObject({
      status: 'cached',
      summary: 'Checks the input before using it.',
    });
    expect((await svc.run(makeReq({ cacheOnly: true }), exec('unused'))).items[0]).toMatchObject({
      status: 'cached',
      summary: 'A longer explanation.',
    });
    expect(systems).toHaveLength(2);
  });

  test('coalesces concurrent identical hunks, unblocks aborted coalesced waiters, and never caches failures', async () => {
    const store = new MemoryAiStore();
    const svc = new ReviewService(store);
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));

    const generate = async () => {
      calls++;
      await gate;
      return { text: JSON.stringify({ items: [{ hunkId: 'p0_h1', summary: 'Coalesced explanation.' }] }), model: 'gpt-4.1-mini' };
    };

    const p1 = svc.run(makeReq(), {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      signal: new AbortController().signal,
      generate,
    });
    const p2 = svc.run(makeReq(), {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      signal: new AbortController().signal,
      generate,
    });
    const waiterAc = new AbortController();
    const p3Aborted = svc.run(makeReq(), {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      signal: waiterAc.signal,
      generate,
    });
    // Aborted coalesced waiter rejects immediately without waiting for leader gate.
    waiterAc.abort(new Error('waiter disconnected'));
    await expect(p3Aborted).rejects.toThrow('waiter disconnected');

    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(r1.items[0]).toMatchObject({ status: 'ok', summary: 'Coalesced explanation.', model: 'gpt-4.1-mini' });
    // The waiter got a fresh explanation computed for another request: joined, not cached.
    expect(r2.items[0]).toMatchObject({ status: 'joined', summary: 'Coalesced explanation.', model: 'gpt-4.1-mini' });

    // Failure must not enter cache.
    store.clearCache({ scope: 'all' });
    await expect(
      svc.run(makeReq(), {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        signal: new AbortController().signal,
        generate: async () => {
          throw new Fail('provider_error', 502, 'boom');
        },
      }),
    ).rejects.toMatchObject({ code: 'provider_error' });
    expect(store.cacheSummary().totalEntries).toBe(0);
  });

  test('epoch fences all 5 clear scopes and detaches pre-clear inFlight so regenerate runs fresh', async () => {
    const scopes = [
      { scope: 'all' as const },
      { scope: 'machine' as const, machine: 'local' },
      { scope: 'repo' as const, machine: 'local', repo: '/repo/demo' },
      { scope: 'file' as const, machine: 'local', repo: '/repo/demo', path: 'src/a.ts' },
      { scope: 'hunk' as const, machine: 'local', repo: '/repo/demo', path: 'src/a.ts', hunkDigest: H1 },
    ];

    for (const clearReq of scopes) {
      const store = new MemoryAiStore();
      const svc = new ReviewService(store);
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((r) => (releaseFirst = r));
      let firstStarted!: () => void;
      const waitFirstStarted = new Promise<void>((r) => (firstStarted = r));
      let genCount = 0;

      const preClear = svc.run(makeReq(), {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        signal: new AbortController().signal,
        generate: async () => {
          genCount++;
          firstStarted();
          await firstGate;
          return { text: JSON.stringify({ items: [{ hunkId: 'p0_h1', summary: 'Pre-clear stale.' }] }), model: 'gpt-4.1-mini' };
        },
      });
      await waitFirstStarted;

      // Clear while preClear is actively in-flight.
      svc.onCacheCleared(clearReq);
      store.clearCache(clearReq);

      // Post-clear regenerate must NOT coalesce onto preClear; it runs fresh and persists.
      const postClear = await svc.run(makeReq(), {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        signal: new AbortController().signal,
        generate: async () => {
          genCount++;
          return { text: JSON.stringify({ items: [{ hunkId: 'p0_h1', summary: 'Fresh post-clear.' }] }), model: 'gpt-4.1-mini' };
        },
      });
      expect(genCount).toBe(2);
      expect(postClear.items[0]!.summary).toBe('Fresh post-clear.');

      // Release preClear: it returns its own response without overwriting postClear in cache.
      releaseFirst();
      const preRes = await preClear;
      expect(preRes.items[0]!.summary).toBe('Pre-clear stale.');

      const verify = await svc.run(makeReq({ cacheOnly: true }), {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        signal: new AbortController().signal,
        generate: async () => {
          throw new Error('should not invoke');
        },
      });
      expect(verify.items[0]).toMatchObject({ status: 'cached', summary: 'Fresh post-clear.' });
    }
  });

  test('keeps one explanation for the same change staged or unstaged and moved, and a new one in another file', async () => {
    const store = new MemoryAiStore();
    let now = Date.parse('2026-11-29T10:00:00Z');
    const svc = new ReviewService(store, { now: () => now });
    let calls = 0;
    const exec = () => ({
      provider: 'openai',
      model: 'gpt-4.1-mini',
      signal: new AbortController().signal,
      generate: async (gReq: { user: string }) => {
        calls++;
        const ids = [...gReq.user.matchAll(/hunkId=(p\d+_[A-Za-z0-9._:~-]+)/g)].map((m) => m[1]!);
        return { text: JSON.stringify({ items: ids.map((id) => ({ hunkId: id, summary: `Explained ${calls}` })) }), model: 'gpt-4.1-mini' };
      },
    });
    const hunk = (o: Partial<ReviewRunRequest['files'][number]['hunks'][number]> = {}) => ({
      hunkId: 'h-0123456789abcdef',
      contentHash: H1,
      contextHash: C1,
      oldStart: 10,
      oldLines: 1,
      newStart: 10,
      newLines: 1,
      diffText: '-old()\n+new()',
      ...o,
    });

    const unstaged = await svc.run(makeReq({ files: [{ path: 'src/a.ts', mode: 'worktree', hunks: [hunk()] }] }), exec());
    expect(unstaged.items[0]).toMatchObject({ status: 'ok', summary: 'Explained 1' });

    // Staged: the index's surroundings differ (another contextHash) — still the cached explanation.
    now += 60_000;
    const staged = await svc.run(
      makeReq({ files: [{ path: 'src/a.ts', mode: 'staged', hunks: [hunk({ contextHash: '7'.repeat(64), contextBefore: 'other' })] }] }),
      exec(),
    );
    expect(calls).toBe(1);
    expect(staged.items[0]).toMatchObject({
      status: 'cached',
      summary: 'Explained 1',
      model: 'gpt-4.1-mini',
      createdAt: Date.parse('2026-11-29T10:00:00Z'),
    });

    // Moved by lines added above it: same hunk, cache hit.
    const moved = await svc.run(
      makeReq({ files: [{ path: 'src/a.ts', mode: 'worktree', hunks: [hunk({ oldStart: 40, newStart: 52 })] }] }),
      exec(),
    );
    expect(calls).toBe(1);
    expect(moved.items[0]).toMatchObject({ status: 'cached', summary: 'Explained 1' });

    // The same change in another file is explained anew.
    const other = await svc.run(makeReq({ files: [{ path: 'src/b.ts', mode: 'worktree', hunks: [hunk()] }] }), exec());
    expect(calls).toBe(2);
    expect(other.items[0]).toMatchObject({ status: 'ok', summary: 'Explained 2' });
  });

  test('explains identical hunks of one request once and answers each of them', async () => {
    const store = new MemoryAiStore();
    const svc = new ReviewService(store);
    const prompts: string[] = [];
    const h = { contentHash: H1, contextHash: C1, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, diffText: '-a\n+b' };
    const res = await svc.run(
      makeReq({
        scope: 'file',
        files: [
          {
            path: 'src/a.ts',
            hunks: [
              { ...h, hunkId: 'h-0123456789abcdef' },
              { ...h, hunkId: 'h-0123456789abcdef~2', oldStart: 30, newStart: 30 },
            ],
          },
        ],
      }),
      {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        signal: new AbortController().signal,
        generate: async (gReq) => {
          prompts.push(gReq.user);
          return { text: JSON.stringify({ items: [{ hunkId: 'p0_h-0123456789abcdef', summary: 'Same change.' }] }), model: 'gpt-4.1-mini' };
        },
      },
    );
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain('~2');
    expect(res.items).toEqual([
      expect.objectContaining({ hunkId: 'h-0123456789abcdef', status: 'ok', summary: 'Same change.' }),
      expect.objectContaining({ hunkId: 'h-0123456789abcdef~2', status: 'ok', summary: 'Same change.' }),
    ]);
    expect(store.cacheSummary().totalEntries).toBe(1);
  });

  test('read-only review reads SQLite cache and computes misses without mutating hub DB', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ai-review-ro-'));
    try {
      const dbPath = join(dir, 'hub-ro.db');
      const rwStore = new AiStore(dbPath, () => {});
      const rwSvc = new ReviewService(rwStore, { now: () => 1000 });
      await rwSvc.run(makeReq(), {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        signal: new AbortController().signal,
        generate: async () => ({
          text: JSON.stringify({ items: [{ hunkId: 'p0_h1', summary: 'Cached explanation.' }] }),
          model: 'gpt-4.1-mini',
        }),
      });

      // Read-only hit must NOT update last_accessed_at in SQLite; read-only miss must NOT write new row.
      const roStore = new AiStore(dbPath, () => {}, { readOnly: true });
      const roSvc = new ReviewService(roStore, { now: () => 9999 });
      const hit = await roSvc.run(makeReq(), {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        signal: new AbortController().signal,
        generate: async () => {
          throw new Error('should hit cache');
        },
      });
      expect(hit.items[0]).toMatchObject({ status: 'cached', summary: 'Cached explanation.' });

      const missReq = makeReq({ language: 'zh-CN' });
      const miss = await roSvc.run(missReq, {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        signal: new AbortController().signal,
        generate: async () => ({
          text: JSON.stringify({ items: [{ hunkId: 'p0_h1', summary: 'Live read-only explanation.' }] }),
          model: 'gpt-4.1-mini',
        }),
      });
      expect(miss.items[0]).toMatchObject({ status: 'ok', summary: 'Live read-only explanation.' });

      const db = openShared(dbPath);
      try {
        const rows = db.all<{ last_accessed_at: number }>('SELECT last_accessed_at FROM ai_review_cache');
        expect(rows).toHaveLength(1);
        expect(rows[0]!.last_accessed_at).toBe(1000);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
