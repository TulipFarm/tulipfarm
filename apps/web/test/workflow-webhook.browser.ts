import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { fixture } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { workspaceTableMigrations } from '../../../packages/workspaces/src/table-migrations.ts';
import { createWorkspaceRuntime } from '../../../packages/workspace-storage/src/runtime.ts';
import { registerWorkflows } from '../../api/src/workflows.ts';
import { protectBusinessRequests } from '../../api/src/business.ts';
import {
  saveWorkflow,
  openWorkflow,
  assertConfiguration,
  showWorkflowSettings,
} from './workflow-definition.fixture.ts';

const requireApi = createRequire(new URL('../../api/package.json', import.meta.url));
const Fastify = requireApi('fastify'),
  cors = requireApi('@fastify/cors');
const { createWorkflows } = await import(pathToFileURL(requireApi.resolve('@tulipfarm/workflows')).href);
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright'
);

test(
  'Chromium creates signed and bearer webhook keys once, shows the previous key grace period, and revokes it',
  { timeout: 120000 },
  async () => {
    const db = await fixture();
    const origin = 'http://127.0.0.1:5395',
      apiOrigin = 'http://127.0.0.1:3395';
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
      let workflow = await service.save(w.id, w.userId, id, {
        revision,
        expectedRevision: null,
        definition: {
          version: 1,
          name: 'Order intake',
          triggers: [{ id: 'orders', kind: 'webhook' }],
          steps: [{ id: 'copy', kind: 'transform', fields: { order: { kind: 'input', path: [] } } }],
        },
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
        name: 'Webhook proof',
        slug: 'webhook-proof',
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
      app.get('/v1/workspaces/webhook-proof', async () => workspace);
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
      await app.listen({ host: '127.0.0.1', port: 3395 });
      vite = spawn(process.execPath, ['test/serve-built-app.ts', '--host', '127.0.0.1', '--port', '5395'], {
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
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const errors = [];
      page.on('pageerror', error => errors.push(String(error)));
      const setup = page.getByRole('region', { name: /^Webhook setup for / });
      const keyStatus = setup.getByLabel('Webhook key status'),
        endpointStatus = setup.getByLabel('Webhook endpoint status'),
        previousStatus = setup.getByLabel('Previous webhook key status');
      const hookUrl = `${apiOrigin}/v1/workspaces/${w.id}/workflows/${id}/triggers/orders/webhook`;
      const signed = (secret, order) => {
        const body = JSON.stringify({ order }),
          timestamp = Math.floor(Date.now() / 1000);
        return fetch(hookUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-tulipfarm-timestamp': String(timestamp),
            'x-tulipfarm-signature': `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`,
            'x-github-delivery': randomUUID(),
          },
          body,
        });
      };
      const bearer = (secret, order) =>
        fetch(hookUrl, {
          method: 'POST',
          headers: {
            authorization: ['Bearer', secret].join(' '),
            'content-type': 'application/json',
            'x-github-delivery': randomUUID(),
          },
          body: JSON.stringify({ order }),
        });

      await page.goto(`${origin}/webhook-proof/workflows`);
      await page.getByRole('link', { name: 'Order intake', exact: true }).click();
      await showWorkflowSettings(page);
      await keyStatus.getByText('Not configured', { exact: true }).waitFor();
      await endpointStatus.getByText('Not receiving requests. Create a key to start accepting calls.').waitFor();
      workflow = await saveWorkflow(
        service,
        w,
        {
          ...workflow.definition,
          triggers: [
            {
              id: 'orders',
              kind: 'webhook',
              payload: { mode: 'raw', dedupe: { source: 'header', name: 'x-github-delivery' } },
            },
          ],
        },
        workflow,
      );
      let viewer = await openWorkflow(page, workflow);
      await assertConfiguration(viewer, 0, workflow.definition.triggers);
      await showWorkflowSettings(page);
      await page.getByRole('button', { name: 'Review saved revision' }).click();
      await page.getByRole('button', { name: 'Activate saved revision' }).click();
      await page.getByRole('button', { name: 'Disable workflow' }).waitFor();
      assert.deepEqual((await service.list(w.id, w.userId)).find(item => item.id === id).activeTriggers[0].payload, {
        mode: 'raw',
        dedupe: { source: 'header', name: 'x-github-delivery' },
      });
      const example = await setup.getByRole('region', { name: 'curl example' }).textContent();
      assert.match(example, new RegExp(`/v1/workspaces/${w.id}/workflows/${id}/triggers/orders/webhook`));
      assert.match(
        example,
        /openssl dgst -sha256 -hmac "\$TULIPFARM_WEBHOOK_KEY"/,
        'New keys default to signed requests',
      );
      assert.equal(
        await setup.getByRole('button', { name: 'Signed requests (HMAC-SHA256)' }).getAttribute('aria-pressed'),
        'true',
      );

      await setup.getByRole('button', { name: 'Create webhook key' }).click();
      await keyStatus.getByText('Signed requests (HMAC-SHA256).').waitFor();
      await endpointStatus.getByText('Receiving', { exact: true }).waitFor();
      const signingKey = await setup.getByLabel('New webhook key').inputValue();
      assert.match(signingKey, /^[a-f0-9]{64}$/);
      assert.equal(
        (await setup.textContent()).includes(signingKey),
        false,
        'The key appears only inside its read-only field',
      );
      assert.equal((await signed(signingKey, 1)).status, 200);
      assert.equal((await bearer(signingKey, 1)).status, 404, 'A signing key is never accepted as a bearer key');

      await setup.getByRole('button', { name: 'Bearer key' }).click();
      assert.match(
        await setup.getByRole('region', { name: 'curl example' }).textContent(),
        /openssl/,
        'The example follows the current key until it is replaced',
      );
      await setup.getByRole('button', { name: 'Replace webhook key' }).click();
      await keyStatus.getByText('Bearer key.').waitFor();
      await previousStatus.getByText('Still accepted', { exact: true }).waitFor();
      const keyInput = setup.getByLabel('New webhook key');
      let key = await keyInput.inputValue();
      for (let i = 0; key === signingKey && i < 50; i++) {
        await setTimeout(100);
        key = await keyInput.inputValue();
      }
      assert.notEqual(key, signingKey);
      assert.match(
        await setup.getByRole('region', { name: 'curl example' }).textContent(),
        /Bearer \$TULIPFARM_WEBHOOK_KEY/,
      );
      assert.equal((await bearer(key, 2)).status, 200);
      assert.equal(
        (await signed(signingKey, 3)).status,
        200,
        'The previous signing key keeps working during its grace period',
      );
      await previousStatus.getByRole('button', { name: 'Revoke previous key now' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke previous key' }).click();
      await page.getByText('Previous webhook key revoked. Only the current key works now.').waitFor();
      assert.equal(await previousStatus.count(), 0);
      assert.equal((await signed(signingKey, 4)).status, 404, 'A revoked previous key stops at once');

      workflow = await saveWorkflow(
        service,
        w,
        {
          ...workflow.definition,
          triggers: [
            { id: 'orders', kind: 'webhook', payload: { mode: 'raw', dedupe: { source: 'body', path: ['order'] } } },
          ],
        },
        workflow,
      );
      viewer = await openWorkflow(page, workflow);
      await assertConfiguration(viewer, 0, workflow.definition.triggers);
      await showWorkflowSettings(page);
      await page.getByRole('button', { name: 'Review saved revision' }).click();
      await page.getByRole('button', { name: 'Activate saved revision' }).click();
      await page.getByRole('button', { name: 'Disable workflow' }).waitFor();
      assert.deepEqual(
        (await service.list(w.id, w.userId)).find(item => item.id === id).activeTriggers[0].payload.dedupe,
        {
          source: 'body',
          path: ['order'],
        },
      );

      await setup.getByRole('button', { name: 'Stripe signature' }).click();
      const stripeSecret = 'whsec_browser_fixture_signing_secret';
      await setup.getByLabel('Stripe endpoint signing secret').fill(stripeSecret);
      await setup.getByRole('button', { name: 'Replace webhook key' }).click();
      await keyStatus.getByText('Stripe signature.').waitFor();
      await page.getByText('Stripe signing secret saved encrypted.', { exact: true }).waitFor();
      const stripeBody = JSON.stringify({ order: 5 }),
        stripeTimestamp = Math.floor(Date.now() / 1000);
      const stripeSignature = createHmac('sha256', stripeSecret)
        .update(`${stripeTimestamp}.${stripeBody}`)
        .digest('hex');
      const stripeResponse = await fetch(hookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': `t=${stripeTimestamp},v1=${stripeSignature}`,
        },
        body: stripeBody,
      });
      assert.equal(stripeResponse.status, 200);
      assert.equal(await setup.getByLabel('Stripe endpoint signing secret').inputValue(), '');

      workflow = await saveWorkflow(service, w, { ...workflow.definition, triggers: [] }, workflow);
      viewer = await openWorkflow(page, workflow);
      await assertConfiguration(viewer, 0, []);
      await showWorkflowSettings(page);
      await setup
        .getByRole('note')
        .getByText('The saved revision removes this trigger. Activating it stops this endpoint and deletes its key.')
        .waitFor();
      await endpointStatus.getByText('Receiving', { exact: true }).waitFor();

      await page.getByRole('button', { name: 'Review saved revision' }).click();
      await page.getByRole('button', { name: 'Activate saved revision' }).click();
      await page.getByRole('button', { name: 'Disable workflow' }).waitFor();
      assert.equal(await setup.count(), 0);

      workflow = await saveWorkflow(
        service,
        w,
        { ...workflow.definition, triggers: [{ id: 'orders', kind: 'webhook' }] },
        workflow,
      );
      await openWorkflow(page, workflow);
      await showWorkflowSettings(page);
      await keyStatus.getByText('Not configured', { exact: true }).waitFor();
      await endpointStatus.getByText('Not receiving requests. Activate the saved revision to accept calls.').waitFor();
      await page.getByRole('button', { name: 'Review saved revision' }).click();
      await page.getByRole('button', { name: 'Activate saved revision' }).click();
      await page.getByRole('button', { name: 'Disable workflow' }).waitFor();
      await endpointStatus.getByText('Not receiving requests. Create a key to start accepting calls.').waitFor();
      await keyStatus.getByText('Not configured', { exact: true }).waitFor();
      assert.equal((await bearer(key, 5)).status, 404);

      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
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

test(
  'Chromium shows the webhook delivery log through load failure, empty, test send, and rejected calls, and opens the run',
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
      const service = createWorkflows(runtime),
        id = randomUUID(),
        revision = randomUUID();
      await service.save(w.id, w.userId, id, {
        revision,
        expectedRevision: null,
        definition: {
          version: 1,
          name: 'Order intake',
          triggers: [{ id: 'orders', kind: 'webhook' }],
          steps: [{ id: 'copy', kind: 'transform', fields: { order: { kind: 'input', path: [] } } }],
        },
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
      const { key } = await service.webhookKey(
        w.id,
        w.userId,
        id,
        { commandId: randomUUID(), expectedGeneration: 3, mode: 'bearer' },
        'orders',
      );
      const workspace = {
        id: w.id,
        name: 'Webhook log proof',
        slug: 'webhook-log-proof',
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
      app.get('/v1/workspaces/webhook-log-proof', async () => workspace);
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
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const errors = [];
      page.on('pageerror', error => errors.push(String(error)));
      const log = page.getByRole('region', { name: 'Recent deliveries' });
      const hookUrl = `${apiOrigin}/v1/workspaces/${w.id}/workflows/${id}/triggers/orders/webhook`;
      const call = (authorization, requestId) =>
        fetch(hookUrl, {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify({ requestId, input: { order: 7 } }),
        });

      let failReads = true,
        emptyShownWhileLoading = false;
      await page.route('**/webhook-deliveries', async route => {
        if (!failReads) return route.continue();
        await setTimeout(600);
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: '{"error":"workflow-operation-failed"}',
        });
      });
      await page.goto(`${origin}/webhook-log-proof/workflows`);
      await page.getByRole('link', { name: 'Order intake', exact: true }).click();
      await showWorkflowSettings(page);
      await log.getByText('Loading deliveries…').waitFor();
      emptyShownWhileLoading = (await log.getByText('No deliveries yet').count()) > 0;
      await log.getByRole('alert').getByText('Deliveries could not load').waitFor({ timeout: 20000 });
      assert.equal(emptyShownWhileLoading, false, 'The empty state never shows before a successful read');
      assert.equal(await log.getByText('No deliveries yet').count(), 0);
      failReads = false;
      await log.getByRole('button', { name: 'Retry loading deliveries' }).click();
      await log.getByText('No deliveries yet').waitFor();

      await log.getByRole('button', { name: 'Send test event' }).click();
      await page.getByText('Test event sent. Open its run from the webhook panel.').waitFor();
      const rows = log.getByRole('table', { name: 'Webhook deliveries' }).getByRole('row');
      await rows.filter({ hasText: 'Run started' }).filter({ hasText: 'Test' }).waitFor();
      const testRun = (await service.history(w.id, w.userId, id).then(page => page.runs))[0];
      assert.deepEqual([testRun.source, testRun.input], ['webhook', { test: true }]);
      await log.getByRole('button', { name: 'Open test run' }).click();
      const article = page.locator(`#workflow-run-${testRun.id}`);
      await article.waitFor();
      assert.equal(await article.isVisible(), true, 'Open test run shows that run in run history');
      const pinned = page.getByRole('region', { name: 'Selected run details', exact: true });
      await pinned.getByRole('button', { name: 'Close run details', exact: true }).waitFor();
      await pinned.getByText('Run diagram', { exact: true }).click();
      await pinned.locator('.workflow-node').first().waitFor();
      assert.equal((await service.runDetail(w.id, w.userId, id, testRun.id)).run.revision, revision);

      const sent = randomUUID();
      assert.equal((await call(`Bearer ${'0'.repeat(64)}`, sent)).status, 404);
      const accepted = await call(`Bearer ${key}`, sent);
      assert.equal(accepted.status, 200);
      const { runId } = await accepted.json();
      await showWorkflowSettings(page);
      await log.getByRole('button', { name: 'Check deliveries' }).click();
      const rejected = rows.filter({ hasText: 'Key or signature not accepted' });
      await rejected.waitFor();
      assert.match(await rejected.textContent(), new RegExp(sent));
      assert.match(await rejected.textContent(), /No run/);
      const started = rows.filter({ hasText: sent }).filter({ hasText: 'Run started' });
      await started.getByRole('button', { name: 'Open run' }).click();
      await page.locator(`#workflow-run-${runId}`).waitFor();
      assert.equal(await page.locator(`#workflow-run-${runId}`).isVisible(), true);
      await pinned.getByRole('button', { name: 'Close run details', exact: true }).waitFor();
      await pinned.getByText('Run diagram', { exact: true }).click();
      await pinned.locator('.workflow-node').first().waitFor();

      await showWorkflowSettings(page);
      await page.getByRole('button', { name: 'Disable workflow' }).click();
      await page.getByRole('button', { name: 'Review workflow' }).click();
      await page.getByRole('button', { name: 'Activate workflow' }).waitFor();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await log.getByText('Activate the revision with this webhook to send a test event.').waitFor();
      assert.equal(await log.getByRole('button', { name: 'Send test event' }).isDisabled(), true);

      const triggers = page.getByRole('region', { name: 'Triggers', exact: true });
      await page.getByRole('tab', { name: 'Workflow', exact: true }).click();
      await triggers
        .getByRole('button', { name: /^Remove / })
        .last()
        .click();
      const removal = page.getByRole('alertdialog');
      await removal
        .getByText('It stops starting runs once you save and activate the change.', { exact: false })
        .waitFor();
      await removal.getByRole('button', { name: 'Keep trigger', exact: true }).click();
      await showWorkflowSettings(page);

      await page.route('**/settings/action-review', route =>
        route.fulfill({
          json: { mode: 'auto', revision: 1, rule: null, interpretation: null, actions: [], canManage: true },
        }),
      );
      const active = async () => (await service.list(w.id, w.userId)).find(item => item.id === id);
      const dialogs = page.getByRole('alertdialog').or(page.getByRole('dialog'));
      const shots = process.env.WORKFLOW_AUTO_SCREENSHOTS;
      const shot = name => shots && page.screenshot({ path: `${shots}/workflow-${name}.png`, fullPage: true });
      await shot('ask-disabled');
      await page.reload();
      await showWorkflowSettings(page);
      await page.getByRole('button', { name: 'Activate workflow' }).waitFor();
      await shot('auto-disabled');
      await page.getByRole('button', { name: 'Activate workflow' }).click();
      await page.getByRole('button', { name: 'Disable workflow' }).waitFor();
      assert.equal(await dialogs.count(), 0);
      assert.equal((await active()).enabled, true);

      const current = await active();
      const saved = await saveWorkflow(
        service,
        w,
        { ...current.definition, triggers: [...current.definition.triggers, { id: 'returns', kind: 'webhook' }] },
        current,
      );
      await page.reload();
      await page.getByRole('tab', { name: 'Workflow', exact: true }).click();
      await triggers
        .getByRole('button', { name: /^Remove / })
        .nth(1)
        .waitFor();
      await triggers
        .getByRole('button', { name: /^Remove / })
        .last()
        .click();
      await triggers.getByRole('button', { name: 'Save and activate', exact: true }).waitFor();
      assert.equal(await dialogs.count(), 0);
      assert.equal(await triggers.getByRole('button', { name: 'Save only', exact: true }).count(), 1);
      await triggers.getByRole('button', { name: 'Discard', exact: false }).click();
      await showWorkflowSettings(page);
      await page.getByRole('button', { name: 'Activate saved revision' }).click();
      await page.getByRole('button', { name: 'Disable workflow' }).waitFor();
      assert.equal(await dialogs.count(), 0);
      assert.equal((await active()).activeRevision, saved.revision);

      const scheduled = page.getByRole('region', { name: 'Scheduled runs', exact: true });
      assert.doesNotMatch(await scheduled.textContent(), /pauses the workflow/);
      await scheduled.getByRole('button', { name: 'Save scheduled runs', exact: true }).click();
      await page.getByRole('status').getByText('Scheduled runs saved.', { exact: true }).waitFor();
      assert.equal((await active()).enabled, true);
      assert.equal((await active()).activeRevision, saved.revision);

      await page.getByRole('tab', { name: 'Workflow', exact: true }).click();
      await triggers
        .getByRole('button', { name: /^Remove / })
        .last()
        .click();
      const saveTriggers = triggers.getByRole('button', { name: 'Save', exact: true });
      await saveTriggers.waitFor();
      assert.equal(await dialogs.count(), 0);
      assert.equal(await triggers.getByRole('button', { name: /^Save (only|and activate)$/ }).count(), 0);
      await shot('auto-triggers');
      await saveTriggers.click();
      await page.getByText(/ is active with 1 trigger\.$/).waitFor();
      const applied = await active();
      assert.equal(applied.activeRevision, applied.revision);
      assert.deepEqual(
        applied.activeTriggers.map(trigger => trigger.id),
        ['orders'],
      );

      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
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
