// Hub AI Assistant (docs/features/43-ai-assistant.md): default-off plugin
// gating, Settings › Plugins enablement and AI Settings UI, offline API
// validation and same-origin AudioWorklet CSP, a viewer's refusals (a
// paired viewer user over hublink) without review cache writes, Git panel
// CommitButton integration, and a diff's hunk review in the real editor
// (each hunk's chip in a row of its own, covering no code, clickable).

import { readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { expect, test } from '../harness/fixtures';
import { gitConfig, repo } from '../harness/git';
import { generateX25519KeyPair } from '../harness/hublink';
import { paths } from '../harness/paths';
import { cdInTerminal, newTerminalTab, showPanel, terminalOfPane } from '../harness/ui';

interface AiStatus {
  tasks: Record<string, { ready: boolean; provider: string; model: string; reason?: string; cloud: boolean }>;
  engines: { llama: { available: boolean }; speech: { available: boolean } };
  models: Array<{ id: string; role: string; state: string; license: string }>;
  cache: { entries: number; bytes: number; maxBytes: number; ttlDays: number };
}

/** The hub database of an instance's home, which its hub created. */
const hubDB = (homeDir: string, instanceName: string) => {
  const dataDir = join(homeDir, `.${paths.slug}-${instanceName}`);
  const files = readdirSync(dataDir).filter((f) => f.startsWith('hub-') && f.endsWith('.db'));
  expect(files).toHaveLength(1);
  return join(dataDir, files[0]);
};

test('AI Assistant is off by default, enables in Settings, validates API inputs, and serves AudioWorklet same-origin', async ({
  app,
  instance,
}) => {
  // Default-off: every /api/p/ai/* route refuses with 404 plugin_disabled.
  for (const [method, path, body] of [
    ['GET', '/api/p/ai/status', undefined],
    ['GET', '/api/p/ai/usage', undefined],
    ['GET', '/api/p/ai/cache', undefined],
    ['GET', '/api/p/ai/models', undefined],
    ['POST', '/api/p/ai/run', { task: 'explain', text: 'const x = 1;' }],
  ] as const) {
    const res = await instance.fetch(method, path, body);
    expect(res.status, `${method} ${path}`).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'plugin_disabled' });
  }

  // Enable AI Assistant through Settings › Plugins in the UI.
  await app.locator('.sidebar-head button').last().click();
  const dialog = app.locator('[role=tabpanel] .settings-page');
  await expect(dialog).toBeVisible();
  await dialog
    .locator('.settings-nav button')
    .filter({ hasText: /^Plugins$/ })
    .click();
  const aiRow = dialog.locator('.plugin-row[data-plugin="ai"]');
  await expect(aiRow).toBeVisible();
  await aiRow.locator('[role=switch]').click();

  // Status route is now live and lists all 7 tasks and the local models.
  await expect.poll(async () => (await instance.fetch('GET', '/api/p/ai/status')).status, { timeout: 10_000 }).toBe(200);
  const status = await instance.api<AiStatus>('GET', '/api/p/ai/status');
  expect(Object.keys(status.tasks).sort()).toEqual(['commit', 'complete', 'explain', 'polish', 'review', 'speech', 'translate']);
  expect(status.models.map((m) => m.id)).toEqual([
    'qwen2.5-coder-0.5b-fim',
    'qwen2.5-coder-1.5b-fim',
    'qwen2.5-coder-3b-fim',
    'qwen2.5-1.5b-instruct',
    'sensevoice-int8',
    'silero-vad',
  ]);

  // The AI assistant's page: read-only summary of all 7 tasks linking to
  // Settings › AI Providers › Purposes, then translation, dictation and
  // completion; statistics and the review cache on tabs of their own.
  await dialog
    .locator('.settings-nav button')
    .filter({ hasText: /^AI Assistant$/ })
    .click();
  await expect(dialog.locator('[data-ai-models-summary] .ai-task-row')).toHaveCount(7);
  await expect(dialog.locator('.ai-task-row .picker-button')).toHaveCount(0);
  await expect(dialog).toContainText('Inline completion');
  await expect(dialog).not.toContainText('OPENAI_API_KEY');
  await dialog.locator('[role=tab][data-value="cache"]').click();
  await expect(dialog).toContainText('Cached review explanations');
  await dialog.locator('[role=tab][data-value="settings"]').click();

  // Following a task summary link opens canonical Settings › AI Providers › Purposes with all 7 task pickers.
  await dialog.locator('[data-ai-models-summary] .ai-task-row button.link').first().click();
  await expect(dialog.locator('.ai-purpose[data-key^="purpose.ai."] .picker-button')).toHaveCount(7);

  // Settings › AI: add an OpenAI-compatible endpoint with a key; the key is never answered.
  const providers = await instance.api<{ providers: Array<{ id: string; type: string }> }>('GET', '/api/p/providers');
  expect(providers.providers.map((p) => p.id)).toEqual(['claude', 'codex', 'agy', 'kimi', 'grok', 'local']);
  const created = await instance.api<{ id: string; key: { set: boolean; hint?: string } }>('POST', '/api/p/providers', {
    type: 'openai-compatible',
    name: 'Local LLM',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-e2e-secret-0123456789',
  });
  expect(created).toMatchObject({ id: 'local-llm', key: { set: true, hint: 'sk-…6789' } });
  expect(JSON.stringify(await instance.api('GET', '/api/p/providers'))).not.toContain('sk-e2e-secret');
  expect(JSON.stringify(await instance.api('GET', '/api/settings'))).not.toContain('sk-e2e-secret');
  // An http endpoint on a public host is refused.
  expect(
    (await instance.fetch('POST', '/api/p/providers', { type: 'openai-compatible', name: 'x', baseUrl: 'http://example.com/v1' })).status,
  ).toBe(400);

  // A task with no model chosen says so; one on the endpoint fails with what the endpoint did.
  const unconfigured = await instance.fetch('POST', '/api/p/ai/run', { task: 'explain', text: 'const x = 1;' });
  expect(unconfigured.status).toBe(400);
  expect(await unconfigured.json()).toMatchObject({ error: 'not_configured' });
  await instance.fetch('PUT', '/api/settings', { key: 'purpose.ai.explain', value: 'local-llm/qwen2.5' });
  const unreachable = await instance.fetch('POST', '/api/p/ai/run', { task: 'explain', text: 'const x = 1;' });
  expect(unreachable.status).toBe(502);
  // Which entry and model (provider), and what the network said (detail: the host and its error code).
  const said = (await unreachable.json()) as { error: string; provider: unknown; detail: string };
  expect(said).toMatchObject({ error: 'upstream_unreachable', provider: { id: 'local-llm', model: 'qwen2.5' } });
  expect(said.detail).toMatch(/^127\.0\.0\.1:9: \S/);

  // Removing the provider resets the purpose that used it.
  expect((await instance.fetch('DELETE', '/api/p/providers/local-llm')).status).toBe(200);
  await expect
    .poll(
      async () =>
        (await instance.api<{ values: Record<string, { value: unknown }> }>('GET', '/api/settings')).values['purpose.ai.explain']?.value,
    )
    .toBe('');

  const badLang = await instance.fetch('POST', '/api/p/ai/run', { task: 'translate', text: 'hi', targetLanguage: 'not valid!' });
  expect(badLang.status).toBe(400);
  expect(await badLang.json()).toMatchObject({ error: 'bad_request' });

  const tooLarge = await instance.fetch('POST', '/api/p/ai/run', { task: 'explain', text: 'a'.repeat(520 * 1024) });
  expect(tooLarge.status).toBe(413);
  expect(await tooLarge.json()).toMatchObject({ error: 'too_large' });

  expect((await instance.fetch('GET', '/api/p/ai/usage?range=30d')).status).toBe(200);
  expect((await instance.fetch('GET', '/api/p/ai/cache')).status).toBe(200);
  expect((await instance.fetch('GET', '/api/p/ai/models')).status).toBe(200);
  const cleared = await instance.api<{ ok: boolean; removed: number }>('DELETE', '/api/p/ai/cache', { scope: 'all' });
  expect(cleared).toEqual({ ok: true, removed: 0 });

  // Same-origin AudioWorklet is served from the UI origin without relaxing script-src CSP.
  const uiAssets = await app.evaluate(async () => {
    const indexRes = await fetch('/');
    const workletRes = await fetch('/ai-pcm-worklet.js');
    return {
      csp: indexRes.headers.get('content-security-policy') ?? '',
      workletStatus: workletRes.status,
      workletText: await workletRes.text(),
    };
  });
  expect(uiAssets.csp).toContain("script-src 'self'");
  expect(uiAssets.csp).not.toMatch(/script-src[^;]*(?:blob:|data:)/);
  expect(uiAssets.workletStatus).toBe(200);
  expect(uiAssets.workletText).toContain("registerProcessor('ai-pcm-worklet'");
});

test.describe('viewer authorization', () => {
  test.use({ instanceOptions: { settings: { 'plugins.ai.enabled': true } } });

  test('AI Assistant refuses a viewer on every route and task and writes no review cache', async ({ instance }) => {
    // Keep owner at admin, create a viewer user with strictly `view` level,
    // remove the default wildcard admin grant, and connect as a paired viewer
    // device over hublink (`client.sock` + Noise IK).
    await instance.api('PUT', '/api/access/grants', { subject: 'owner', tag: '*', level: 'admin' });
    await instance.api('POST', '/api/access/users', { id: 'viewer', name: 'Viewer', defaultLevel: 'view' });
    await instance.api('DELETE', '/api/access/grants?subject=*&tag=*');

    const viewerKeys = generateX25519KeyPair();
    const viewerPub = Buffer.from(viewerKeys.publicKey).toString('hex');
    await instance.pairDevice(viewerPub, 'viewer-client', { user: 'viewer', deviceClass: 'desktop' });
    const viewer = await instance.openHublinkClient(viewerKeys);
    try {
      // Every AI read endpoint requires `operate` and refuses a viewer with 403 forbidden.
      for (const path of ['/api/p/ai/status', '/api/p/ai/usage?range=30d', '/api/p/ai/cache', '/api/p/ai/models']) {
        const res = await viewer.fetch('GET', path);
        expect(res.status, `GET ${path}`).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'forbidden' });
      }

      // Every AI task — including explain and translate — is refused with 403 forbidden.
      for (const body of [
        { task: 'commit', machine: 'local', repo: instance.work },
        { task: 'complete', prefix: 'const x = ' },
        { task: 'polish', text: 'um fix the bug' },
        { task: 'explain', text: 'const x = 1;' },
        { task: 'translate', text: 'hello', targetLanguage: 'zh-CN' },
      ]) {
        const res = await viewer.fetch('POST', '/api/p/ai/run', body);
        expect(res.status, `POST /api/p/ai/run (${body.task})`).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'forbidden' });
      }

      // Mutating cache, model and speech routes are refused with 403 forbidden.
      for (const [method, path, body] of [
        ['DELETE', '/api/p/ai/cache', { scope: 'all' }],
        ['POST', '/api/p/ai/models/silero-vad/install', undefined],
        ['DELETE', '/api/p/ai/models/silero-vad/install', undefined],
        ['DELETE', '/api/p/ai/models/silero-vad', undefined],
        ['GET', '/api/p/ai/speech/ws', undefined],
      ] as const) {
        const res = await viewer.fetch(method, path, body);
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'forbidden' });
      }

      // No review cache row for a viewer, read once the hub has stopped.
      viewer.close('done');
      await instance.stopHub();
      const db = new DatabaseSync(hubDB(instance.home, instance.name), { readOnly: true });
      try {
        const table = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ai_review_cache'`).get();
        if (table) expect(db.prepare('SELECT count(*) AS n FROM ai_review_cache').get()).toEqual({ n: 0 });
      } finally {
        db.close();
      }
    } finally {
      viewer.close('cleanup');
    }
  });
});

test("Git Source Control mounts the CommitButton when AI Assistant is enabled, opens the task's model with none chosen, is disabled with 0 staged files, and detaches when disabled", async ({
  app,
  instance,
  term,
}) => {
  gitConfig(instance);
  const workRepo = join(instance.work, 'ai-demo');
  repo(instance, workRepo, { 'hello.ts': 'export const n = 1;\n' });
  writeFileSync(join(workRepo, 'hello.ts'), 'export const n = 2;\n');

  await instance.api('PUT', '/api/settings', { key: 'plugins.ai.enabled', value: true });

  await newTerminalTab(app);
  await cdInTerminal(app, term, await terminalOfPane(term, 1), workRepo);
  const panel = await showPanel(app, 'Source Control');
  const commitBtn = panel.locator('.ai-commit-btn');
  await expect(commitBtn).toBeVisible();
  // No model chosen: the button opens the task's purpose in Settings › AI.
  await expect(commitBtn).toBeEnabled();
  await commitBtn.click();
  await expect(app.locator('[role=tabpanel] .settings-page .ai-purpose[data-key="purpose.ai.commit"]')).toBeVisible();
  // With a model chosen and nothing staged, it is disabled.
  await instance.api('POST', '/api/p/providers', { type: 'openai', name: 'Work', apiKey: 'sk-e2e-0123456789abcd' });
  await instance.api('PUT', '/api/settings', { key: 'purpose.ai.commit', value: 'work/gpt-5-mini' });
  await app.locator('.tab:not(.settings-tab)').first().click();
  await expect(commitBtn).toBeDisabled();

  // Turning plugins.ai.enabled back off detaches AI UI hooks cleanly.
  await instance.api('PUT', '/api/settings', { key: 'plugins.ai.enabled', value: false });
  await expect(commitBtn).toHaveCount(0);
});

test("a diff's hunk review: each hunk's chip in a row of its own above it, covering no code, and a click explains it", async ({
  app,
  instance,
  term,
}, testInfo) => {
  // An OpenAI-compatible endpoint on loopback that explains every hunk the prompt names.
  const asked: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const ids = [...new Set(body.match(/p\d+_h-[0-9a-f]{16}(?:~\d+)?/g) ?? [])];
      asked.push(...ids);
      const content = JSON.stringify({ items: ids.map((hunkId) => ({ hunkId, summary: 'Renames the section.' })) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'fake-model', choices: [{ message: { role: 'assistant', content } }], usage: {} }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    gitConfig(instance);
    const workRepo = join(instance.work, 'review-demo');
    const long = 'A line long enough to run under where a floating chip would sit, '.repeat(3);
    const lines = Array.from({ length: 12 }, (_, i) => `${i + 1}. **Item ${i + 1}**: ${long}`);
    repo(instance, workRepo, { 'NOTES.md': lines.join('\n') + '\n' });
    // A hunk at the very top and one in the middle.
    const edited = lines.map((l, i) => (i === 0 ? `1. **Renamed**: ${long}` : i === 5 ? `6. **Audit**: ${long}` : l));
    writeFileSync(join(workRepo, 'NOTES.md'), edited.join('\n') + '\n');

    await instance.api('PUT', '/api/settings', { key: 'plugins.ai.enabled', value: true });
    const port = (server.address() as AddressInfo).port;
    const provider = await instance.api<{ id: string }>('POST', '/api/p/providers', {
      type: 'openai-compatible',
      name: 'Fake',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-e2e-fake-0123456789',
    });
    await instance.api('PUT', '/api/settings', { key: 'purpose.ai.review', value: `${provider.id}/fake-model` });

    await newTerminalTab(app);
    await cdInTerminal(app, term, await terminalOfPane(term, 1), workRepo);
    const panel = await showPanel(app, 'Source Control');
    await panel.getByRole('tree', { name: 'Changes' }).locator('[role="treeitem"][title="NOTES.md"]').click();
    const diff = app.locator('.git-diff').filter({ has: app.locator('.git-diff-host:not([hidden])') });
    // The editor's own diff is computed (the chips come from the models' texts first).
    await expect(diff.getByText('2 changes', { exact: true })).toBeVisible();
    // Room for the two sides: Monaco shows a narrow diff inline.
    await app.getByRole('navigation', { name: 'Panels' }).getByRole('button', { name: 'Source Control', exact: true }).click();
    await expect(panel).toBeHidden();
    const chips = diff.locator('.ai-hunk-head .ai-hunk-chip');
    await expect(chips).toHaveCount(2);
    await expect(chips.first()).toHaveText('Explain hunk');

    // No chip shares a row with a line of code (or a deletion's lines), and
    // nothing covers it where it is clicked.
    const covered = async () =>
      diff.evaluate((root) => {
        const out: string[] = [];
        const rows = [...root.querySelectorAll('.editor.modified .view-line, .editor.modified .view-lines.line-delete')].map((l) =>
          l.getBoundingClientRect(),
        );
        for (const chip of root.querySelectorAll<HTMLElement>('.ai-hunk-head .ai-hunk-chip')) {
          const r = chip.getBoundingClientRect();
          if (r.height === 0) continue;
          for (const l of rows)
            if (l.height > 0 && r.top < l.bottom - 0.5 && r.bottom > l.top + 0.5)
              out.push(`${chip.textContent} over a line (${r.top}-${r.bottom} over ${l.top}-${l.bottom})`);
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          if (!hit || !chip.contains(hit)) out.push(`${chip.textContent} under ${hit?.className}`);
        }
        return out;
      });
    const sideBySide = () => diff.locator('.editor.original').first().isVisible();
    expect(await sideBySide()).toBe(true);
    await expect.poll(covered).toEqual([]);
    await app.screenshot({ path: testInfo.outputPath('hunk-rows-side-by-side.png') });

    // A real click explains the hunk: its card opens below it.
    await chips.nth(1).click();
    const card = diff.locator('.ai-viewzone-card');
    await expect(card).toContainText('Renames the section.');
    await expect(chips.nth(1)).toHaveText('Hide review');
    expect(asked).toHaveLength(1);
    await expect.poll(covered).toEqual([]);
    await app.screenshot({ path: testInfo.outputPath('hunk-rows-card.png') });
    // The card's own buttons take their clicks too: Close, then the chip shows it again.
    // (Monaco hides its view zones from accessibility: no roles to find them by.)
    await card.locator('button[aria-label="Close"]').click();
    await expect(card).toHaveCount(0);
    await expect(chips.nth(1)).toHaveText('Show review');
    await chips.nth(1).click();
    await expect(card).toContainText('Renames the section.');
    expect(asked).toHaveLength(1);

    // The inline view: the chips stay clear of the code and of the deleted
    // lines, which Monaco shows in zones of its own.
    await diff.getByRole('button', { name: 'Inline View' }).click();
    await expect(diff.getByRole('button', { name: 'Side by Side View' })).toBeVisible();
    await expect(diff.locator('.editor.modified .view-lines.line-delete')).toHaveCount(2);
    await expect(chips).toHaveCount(2);
    await expect.poll(covered).toEqual([]);
    await app.screenshot({ path: testInfo.outputPath('hunk-rows-inline.png') });
    await chips.nth(1).click();
    await expect(card).toHaveCount(0);
    await expect(chips.nth(1)).toHaveText('Show review');
  } finally {
    server.close();
  }
});
