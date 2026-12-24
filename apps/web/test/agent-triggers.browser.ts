import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { agentBuilderFixture } from './agent-builder.fixture.ts';
import { captureBuilderScreenshot, startBuiltApp } from './built-app.fixture.ts';
import { reviewDefinition } from './workflow-definition.fixture.ts';

async function environment(t) {
  const server = await startBuiltApp({ devMode: true });
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  const fixture = agentBuilderFixture();
  const overrides = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/v1/**', route => {
    const request = route.request();
    const call = { method: request.method(), path: new URL(request.url()).pathname, body: request.postDataJSON() };
    for (const override of overrides) {
      const reply = override(call);
      if (reply) return route.fulfill(reply);
    }
    if (call.path.endsWith('/workflows')) return route.fulfill({ json: [] });
    if (call.path.endsWith('/linked-workflow'))
      return route.fulfill({
        json: {
          workflowId: randomUUID(),
          revision: null,
          generation: null,
          archived: false,
          separateWorkflowIds: [],
        },
      });
    if (call.method === 'PUT' && call.path.endsWith('/setup-draft')) {
      const saved = fixture.setups.get(call.path.split('/').at(-2))?.version ?? 0;
      if (call.body.expectedVersion !== saved)
        return route.fulfill({ status: 409, json: { error: 'setup-version-conflict' } });
    }
    return route.fulfill(fixture.respond(call.method, request.url(), call.body));
  });
  const base = `${server.origin}/${fixture.workspace.slug}/agents`;
  await page.goto(`${base}/new`);
  const form = page.getByRole('form', { name: 'New agent', exact: true });
  await form.getByLabel('Agent name', { exact: true }).waitFor({ timeout: 30000 });
  async function createAgent() {
    await form.getByLabel('Agent name', { exact: true }).fill('Morning brief');
    await form.getByRole('textbox', { name: 'Instructions', exact: true }).fill('Summarize overnight updates.');
    await form.getByRole('button', { name: 'Create agent', exact: true }).click();
    await page.waitForURL(/\/agents\/[a-f0-9-]{36}(#run-agent-now)?$/);
    return [...fixture.setups.keys()][0];
  }
  async function openEditor(agentId) {
    await page.goto(`${base}/${agentId}/edit?tab=triggers`);
    const triggers = page.getByRole('region', { name: 'Triggers', exact: true });
    await triggers.getByRole('button', { name: 'Add Repeating interval trigger', exact: true }).waitFor();
    return triggers;
  }
  const save = () => page.getByRole('button', { name: 'Save triggers', exact: true });
  const saved = () => page.getByText('Triggers saved and activated.', { exact: true });
  return { page, fixture, overrides, errors, base, form, createAgent, openEditor, save, saved };
}

const conflictText = /An agent, policy, or workspace definition changed\./;

test(
  'the first trigger saves on an agent made with the form, also after a failed activation',
  { timeout: 90000 },
  async t => {
    const { page, fixture, overrides, errors, createAgent, openEditor, save, saved } = await environment(t);
    const agentId = await createAgent();
    const triggers = await openEditor(agentId);
    let failures = 1;
    overrides.push(({ method, path }) =>
      method === 'POST' && path.endsWith('/setup') && failures-- > 0
        ? { status: 500, json: { error: 'setup-operation-unavailable' } }
        : null,
    );
    await triggers.getByRole('button', { name: 'Add Repeating interval trigger', exact: true }).click();
    await save().click();
    await page.getByRole('alert').first().waitFor();
    await captureBuilderScreenshot(page, '1307-first-trigger-attempt');
    assert.equal(fixture.setups.get(agentId).version, 2, 'the draft is saved on top of the one the form made');
    await save().click();
    await saved().waitFor();
    await captureBuilderScreenshot(page, '1307-first-trigger-saved');
    assert.equal(fixture.setups.get(agentId).version, 3);
    assert.equal(fixture.setups.get(agentId).setup.triggers[0].trigger.kind, 'interval');
    assert.deepEqual(errors, []);
  },
);

test(
  'the first trigger saves without a setup draft and a real conflicting edit is still reported',
  { timeout: 90000 },
  async t => {
    const { page, fixture, overrides, errors, createAgent, openEditor, save, saved } = await environment(t);
    const agentId = await createAgent();
    delete fixture.setups.get(agentId).version;
    overrides.push(({ method, path }) =>
      method === 'GET' && path.endsWith('/setup-draft') && !fixture.setups.get(agentId).version
        ? { status: 404, json: { error: 'setup-draft-not-found' } }
        : null,
    );
    const triggers = await openEditor(agentId);
    await triggers.getByRole('button', { name: 'Add On a schedule trigger', exact: true }).click();
    fixture.setups.get(agentId).version = 4;
    await save().click();
    await page.getByText(conflictText).waitFor();
    assert.equal(fixture.setups.get(agentId).version, 4);
    delete fixture.setups.get(agentId).version;
    await save().click();
    await saved().waitFor();
    assert.equal(fixture.setups.get(agentId).version, 1);
    assert.deepEqual(errors, []);
  },
);

test('agent schedules under 30 minutes are refused beside the field before saving', { timeout: 90000 }, async t => {
  const { page, fixture, errors, createAgent, openEditor, save, saved } = await environment(t);
  const agentId = await createAgent();
  const triggers = await openEditor(agentId);
  await triggers.getByRole('button', { name: 'Add Repeating interval trigger', exact: true }).click();
  const minutes = triggers.getByLabel('Repeat every, in minutes', { exact: true });
  await minutes.fill('29');
  await captureBuilderScreenshot(page, '1291-interval-29');
  await triggers.getByText(/Enter a whole number from 30 to 525600\./).waitFor();
  await triggers.getByText(/^Enter repeat minutes from 30 to 525600 before saving\. This trigger keeps/).waitFor();
  assert.equal(await triggers.getByText(/^Enter repeat minutes from 30/).count(), 1, 'the card says it once');
  assert.equal(await minutes.getAttribute('aria-invalid'), 'true');
  assert.equal(await save().count(), 0);
  await minutes.fill('30');
  assert.equal(await minutes.getAttribute('aria-invalid'), 'false');

  await triggers.getByRole('button', { name: 'Add', exact: true }).click();
  await triggers.getByRole('button', { name: 'Add On a schedule trigger', exact: true }).click();
  await triggers.getByRole('tab', { name: 'Cron', exact: true }).click();
  const expression = triggers.getByLabel('Cron expression', { exact: true });
  await triggers.getByLabel('IANA time zone', { exact: true }).fill('UTC');
  await expression.fill('*/10 * * * *');
  await captureBuilderScreenshot(page, '1291-cron-10');
  await triggers
    .locator('#cron-help')
    .getByText('Choose a schedule that runs at most once every 30 minutes.')
    .waitFor();
  assert.equal(await expression.getAttribute('aria-invalid'), 'true');
  assert.equal(
    await triggers.getByText('Choose a schedule that runs at most once every 30 minutes.').count(),
    1,
    'the card says it once',
  );
  assert.equal(await save().isDisabled(), true);
  await expression.fill('*/30 * * * *');
  assert.equal(await expression.getAttribute('aria-invalid'), 'false');
  await expression.fill('5,50 * * * *');
  assert.equal(await expression.getAttribute('aria-invalid'), 'true');
  await expression.fill('*/30 * * * *');
  assert.equal(await expression.getAttribute('aria-invalid'), 'false');
  await save().click();
  await saved().waitFor();
  assert.deepEqual(
    fixture.setups.get(agentId).setup.triggers.map(item => item.trigger.minutes ?? item.trigger.expression),
    [30, '*/30 * * * *'],
  );
  assert.deepEqual(errors, []);
});

test(
  'the agent page links open the trigger panel and the execution switch with focus on them',
  { timeout: 90000 },
  async t => {
    const { page, fixture, overrides, errors, base, createAgent } = await environment(t);
    const agentId = await createAgent();
    const definition = reviewDefinition('Morning brief', { kind: 'interval', minutes: 60 });
    overrides.push(({ method, path }) => {
      if (path.endsWith('/workflows'))
        return {
          json: [
            {
              id: randomUUID(),
              revision: randomUUID(),
              activeRevision: randomUUID(),
              enabled: true,
              generation: 1,
              nextRunAt: null,
              definition,
              activeTriggers: definition.triggers,
              agentId,
            },
          ],
        };
      if (method === 'GET' && path.endsWith('/policy')) {
        const { json } = fixture.respond(method, `http://localhost${path}`);
        return { json: { ...json, enabled: false } };
      }
    });
    await page.goto(`${base}/${agentId}`);
    await page.getByRole('button', { name: 'Turn on execution', exact: true }).press('Enter');
    await page.waitForURL(/\/edit\?/);
    await page.getByRole('tab', { name: 'Activation', exact: true, selected: true }).waitFor();
    const execution = page.getByRole('checkbox', { name: 'Enable execution', exact: true });
    await execution.and(page.locator(':focus')).waitFor();
    await captureBuilderScreenshot(page, '1293-turn-on-execution');
    assert.equal(new URL(page.url()).searchParams.get('tab'), 'execution');

    await page.goto(`${base}/${agentId}`);
    await page.getByRole('button', { name: 'Manage', exact: true }).press('Enter');
    await page
      .getByRole('link', { name: 'Configure triggers', exact: true })
      .or(page.getByRole('button', { name: 'Configure triggers', exact: true }))
      .press('Enter');
    await page.waitForURL(/\/edit\?/);
    await page.locator('#agent-trigger-workflows:focus').waitFor();
    await captureBuilderScreenshot(page, '1293-configure-triggers');
    assert.equal(new URL(page.url()).searchParams.get('tab'), 'triggers');
    assert.deepEqual(errors, []);
  },
);

test('progress matches the chosen save, on the first try and on a retry', { timeout: 90000 }, async t => {
  const { page, fixture, overrides, errors, form } = await environment(t);
  let release = () => {};
  let failures = 0;
  await page.route('**/setup-draft', async route => {
    if (route.request().method() !== 'PUT') return route.fallback();
    await new Promise(resolve => (release = resolve));
    return route.fallback();
  });
  overrides.push(({ method, path }) =>
    method === 'PUT' && path.endsWith('/setup-draft') && failures-- > 0
      ? { status: 500, json: { error: 'unavailable' } }
      : null,
  );
  await form.getByLabel('Agent name', { exact: true }).fill('Morning brief');
  await form.getByRole('textbox', { name: 'Instructions', exact: true }).fill('Summarize overnight updates.');
  const status = form.getByRole('status');
  failures = 1;
  await form.getByRole('button', { name: 'Save draft', exact: true }).click();
  await status.getByText(/Saving agent draft…|Creating and activating agent…/).waitFor();
  await captureBuilderScreenshot(page, '1322-save-draft');
  assert.equal(await form.getByText(/activating|Creating agent/).count(), 0);
  await status.getByText('Saving agent draft…', { exact: true }).waitFor();
  release();
  await form.getByRole('button', { name: 'Check status again', exact: true }).click();
  await status.getByText('Saving agent draft…', { exact: true }).waitFor();
  assert.equal(await form.getByText(/activating|Creating agent/).count(), 0);
  release();
  await form.getByText('Draft saved. Triggers are not started yet.', { exact: true }).waitFor();
  assert.deepEqual(
    [...fixture.publications.values()].map(item => item.body.decision),
    ['save'],
  );
  assert.deepEqual(errors, []);
});

test('progress says activating when the agent is created', { timeout: 90000 }, async t => {
  const { page, overrides, form } = await environment(t);
  let release = () => {};
  await page.route('**/setup-draft', async route => {
    if (route.request().method() === 'PUT') await new Promise(resolve => (release = resolve));
    return route.fallback();
  });
  assert.equal(overrides.length, 0);
  await form.getByLabel('Agent name', { exact: true }).fill('Morning brief');
  await form.getByRole('textbox', { name: 'Instructions', exact: true }).fill('Summarize overnight updates.');
  await form.getByRole('button', { name: 'Create agent', exact: true }).click();
  await form.getByRole('status').getByText('Creating and activating agent…', { exact: true }).waitFor();
  release();
});
