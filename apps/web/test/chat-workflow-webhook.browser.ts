import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { fixture } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { workspaceTableMigrations } from '../../../packages/workspaces/src/table-migrations.ts';
import { createWorkspaceRuntime } from '../../../packages/workspace-storage/src/runtime.ts';
import { registerWorkflows } from '../../api/src/workflows.ts';
import { protectBusinessRequests } from '../../api/src/business.ts';
import { chatCatalog } from './chat-catalog.fixture.ts';
import { credits } from './chat-query.fixture.ts';
import { workspaceShellReads } from './workspace.fixture.ts';

const requireApi = createRequire(new URL('../../api/package.json', import.meta.url));
const Fastify = requireApi('fastify'),
  cors = requireApi('@fastify/cors');
const { createWorkflows } = await import(pathToFileURL(requireApi.resolve('@tulipfarm/workflows')).href);
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright'
);

test(
  'A saved webhook workflow shows its URL, one-time key, curl example and test event in the chat card',
  { timeout: 120000 },
  async () => {
    const db = await fixture();
    const origin = 'http://127.0.0.1:5396',
      apiOrigin = 'http://127.0.0.1:3396';
    let app, runtime, browser, vite;
    const priorOrigin = process.env.WEB_ORIGIN;
    try {
      process.env.WEB_ORIGIN = origin;
      await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
      const w = await db.create(await workspaceTableMigrations());
      runtime = createWorkspaceRuntime({
        replicaCount: 1,
        reservedConnections: 2,
        databaseConnectionBudget: 20,
        resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
      });
      const service = createWorkflows(runtime, {
          keyring: { activeKeyId: 'browser', keys: { browser: '9e'.repeat(32) } },
        }),
        id = randomUUID(),
        revision = randomUUID();
      const definition = {
        version: 1,
        name: 'Release notes',
        triggers: [{ id: 'release', kind: 'webhook' }],
        steps: [
          {
            id: 'message',
            kind: 'transform',
            fields: { version: { kind: 'input', path: ['version'] }, commits: { kind: 'input', path: ['commits'] } },
          },
        ],
      };
      await service.save(w.id, w.userId, id, {
        revision,
        expectedRevision: null,
        definition,
      });
      await service.sponsorship(w.id, w.userId, id, {
        sponsorMembershipId: w.membershipId,
        historyAudience: [w.membershipId],
      });
      await service.activate(w.id, w.userId, id, {
        commandId: randomUUID(),
        expectedGeneration: 2,
        revision,
        enabled: true,
      });
      const workspace = {
        id: w.id,
        name: 'Release chat',
        slug: 'release-chat',
        createdAt: new Date().toISOString(),
        status: 'ready',
        soulCommit: 'a'.repeat(40),
      };
      const session = {
        session: { id: 'local-test-session', userId: w.userId },
        user: { id: w.userId, name: 'Webhook tester', email: 'webhook@example.com' },
      };
      app = Fastify();
      app.register(cors, { origin, credentials: true, methods: ['GET', 'POST', 'PUT', 'OPTIONS'] });
      app.get('/v1/auth/get-session', async () => session);
      app.get('/v1/workspaces', async () => [workspace]);
      app.get('/v1/workspaces/release-chat', async () => workspace);
      app.get(`/v1/workspaces/${w.id}/governance/me`, async () => ({
        membershipId: w.membershipId,
        role: 'admin',
        teams: [],
        capabilities: { manageGovernance: true, canLeave: true },
      }));
      app.register(
        async routes => {
          protectBusinessRequests(routes);
          registerWorkflows(routes, {
            service,
            auth: {
              api: {
                getSession: async ({ headers }) =>
                  headers.get('cookie')?.includes('workflow-test=1') ? session : null,
              },
            },
          });
        },
        { prefix: '/v1' },
      );
      const chatId = randomUUID(),
        draftId = randomUUID(),
        createdAt = '2026-10-11T10:00:00.000000Z';
      const chat = {
        id: chatId,
        title: 'Release webhook',
        titleRevision: 1,
        titleManual: false,
        archived: false,
        activityAt: createdAt,
        createdAt,
        projectId: null,
      };
      const chatRoot = `/v1/workspaces/${w.id}/conversations`;
      const reads = new Map([
        ...workspaceShellReads(w.id).filter(([path]) => !path.endsWith('/workflows')),
        ['/v1/user/visit', { firstSession: false }],
        [`/v1/workspaces/${w.id}/credits`, credits],
        [`/v1/workspaces/${w.id}/model-catalog`, chatCatalog],
        [chatRoot, { chats: [chat], nextCursor: null }],
        [`${chatRoot}/${chatId}`, chat],
        [
          `${chatRoot}/${chatId}/messages`,
          {
            messages: [
              {
                id: randomUUID(),
                sequence: 1,
                author: 'human',
                createdAt: '2026-10-11T10:00:01.000Z',
                parts: [{ kind: 'text', text: 'Create a webhook that posts each release.' }],
                turn: { id: randomUUID(), status: 'completed', generation: 0 },
                tools: [
                  {
                    id: draftId,
                    tool: 'workflows.draft',
                    status: 'completed',
                    activity: null,
                    presentation: { label: 'Creating a workflow', brand: null },
                    web: null,
                  },
                ],
                calendarResults: [],
              },
            ],
            nextBefore: null,
            hasGitHubProposals: false,
          },
        ],
        [
          `${chatRoot}/${chatId}/drafts/${draftId}`,
          {
            id: draftId,
            digest: 'd'.repeat(64),
            status: 'saved',
            proposal: { kind: 'workflow', targetId: id, input: { expectedRevision: null, definition, activate: true } },
            outcome: {
              kind: 'workflow',
              workflowId: id,
              revision,
              enabled: true,
              nextRunAt: null,
              activation: 'activated',
            },
          },
        ],
      ]);
      app.setNotFoundHandler((request, reply) => {
        const found = request.method === 'GET' && reads.get(request.url.split('?')[0]);
        return found ? reply.send(found) : reply.code(404).send({ error: 'not-found' });
      });
      await app.listen({ host: '127.0.0.1', port: 3396 });
      vite = spawn(process.execPath, ['test/serve-built-app.ts', '--host', '127.0.0.1', '--port', '5396'], {
        cwd: new URL('..', import.meta.url),
        env: { ...process.env, VITE_API_URL: apiOrigin },
        stdio: 'ignore',
      });
      for (let attempt = 0; ; attempt++) {
        try {
          if ((await fetch(origin)).ok) break;
        } catch {
          if (attempt > 100) throw new Error('Vite did not start');
        }
        await setTimeout(100);
      }
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext();
      await context.addCookies([{ name: 'workflow-test', value: '1', url: apiOrigin }]);
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const errors = [];
      page.on('pageerror', error => errors.push(String(error)));
      const shots = process.env.WEBHOOK_CARD_SCREENSHOTS;
      const details = page.getByRole('region', { name: /^Webhook details for / });
      const shot = async name => {
        if (shots) await details.screenshot({ path: `${shots}/${name}.png` });
      };
      const chatUrl = `${origin}/release-chat/chat/${chatId}`;
      const hookUrl = `${apiOrigin}/v1/workspaces/${w.id}/workflows/${id}/triggers/release/webhook`;
      const send = key =>
        fetch(hookUrl, {
          method: 'POST',
          headers: { authorization: ['Bearer', key].join(' '), 'content-type': 'application/json' },
          body: JSON.stringify({ requestId: randomUUID(), input: { version: '1.2.0', commits: 'Fix login' } }),
        });
      const block = label => details.locator('.sprout-code-block', { hasText: label }).locator('pre code');

      await page.goto(chatUrl);
      await details.waitFor();
      await details.getByText('Not receiving', { exact: true }).waitFor();
      assert.equal(await block('Webhook URL').textContent(), hookUrl);
      const example = await block('curl example').textContent();
      assert.match(example, /"version":"Sample version"/);
      assert.match(example, /"commits":"Sample commits"/);
      await shot('before-key');

      await details.getByRole('button', { name: 'Create key', exact: true }).click();
      await details.getByText('Receiving', { exact: true }).waitFor();
      const key = await block('Webhook key').textContent();
      assert.ok(!(await block('curl example').textContent()).includes(key), 'The example never contains the key');
      await details.getByRole('button', { name: 'Copy Webhook key' }).click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), key);
      assert.equal((await send(key)).status, 200);
      await shot('key-created');

      await details.getByRole('button', { name: 'Send test event' }).click();
      const run = details.getByRole('link', { name: 'Open test run' });
      await run.waitFor();
      const runs = (await service.history(w.id, w.userId, id)).runs;
      assert.deepEqual(
        runs.map(item => item.input),
        [
          { test: true, version: 'Sample version', commits: 'Sample commits' },
          { version: '1.2.0', commits: 'Fix login' },
        ],
      );
      assert.match(await run.getAttribute('href'), new RegExp(runs[0].id));
      await shot('test-sent');

      await page.reload();
      await details.getByText('A key is already set.', { exact: false }).waitFor();
      assert.ok(!(await page.content()).includes(key), 'A reload never shows the key again');
      await details.getByRole('button', { name: 'Replace key', exact: true }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Replace key', exact: true }).click();
      await block('Webhook key').waitFor();
      const replaced = await block('Webhook key').textContent();
      assert.notEqual(replaced, key);
      assert.equal((await send(replaced)).status, 200);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload();
      await details.waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await shot('mobile');
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      vite?.kill('SIGTERM');
      await app?.close();
      await runtime?.close();
      await db.close();
      if (priorOrigin === undefined) delete process.env.WEB_ORIGIN;
      else process.env.WEB_ORIGIN = priorOrigin;
    }
  },
);
