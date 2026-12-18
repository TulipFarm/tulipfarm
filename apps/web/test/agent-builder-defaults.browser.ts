import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { agentBuilderFixture } from './agent-builder.fixture.ts';
import { startBuiltApp } from './built-app.fixture.ts';

async function environment(t, fromDirectory = false) {
  const server = await startBuiltApp();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  const fixture = agentBuilderFixture();
  fixture.tables.length = 0;
  fixture.team.tableScope = [];
  for (const label of ['Customers', 'Orders', 'Customers']) {
    const id = randomUUID();
    fixture.tables.push({
      id,
      revision: 'a'.repeat(40),
      definition: {
        formatVersion: 2,
        id,
        label,
        owningTeamId: label === 'Customers' && fixture.tables.length ? randomUUID() : fixture.team.id,
        fields: [],
        uniqueKeys: [],
      },
      appliedAt: null,
      recordCount: '0',
    });
    fixture.team.tableScope.push({ assetId: id, permissions: ['table.row.read'] });
  }
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/v1/**', route =>
    route.fulfill(fixture.respond(route.request().method(), route.request().url(), route.request().postDataJSON())),
  );
  await page.goto(`${server.origin}/${fixture.workspace.slug}/agents${fromDirectory ? '' : '/new'}`);
  const openBuilder = () => page.getByRole('link', { name: 'New agent', exact: true }).first().click();
  if (fromDirectory) return { page, fixture, openBuilder, errors };
  const form = page.getByRole('form', { name: 'New agent', exact: true });
  try {
    await form.getByLabel('Agent name', { exact: true }).waitFor({ timeout: 30000 });
  } catch (error) {
    console.error(
      await page.locator('body').ariaSnapshot(),
      errors,
      fixture.requests.map(request => request.path),
    );
    throw error;
  }
  return { page, fixture, form, errors, openBuilder };
}

test(
  'an agent can be created and activated from the directory in four interactions without running it',
  { timeout: 60000 },
  async t => {
    const { page, fixture, openBuilder, errors } = await environment(t, true);
    const form = page.getByRole('form', { name: 'New agent', exact: true });
    await page.getByRole('link', { name: 'New agent', exact: true }).first().waitFor({ timeout: 30000 });
    let interactions = 0;
    const started = performance.now();
    const act = async operation => {
      await operation();
      interactions++;
    };
    await act(openBuilder);
    await form.getByLabel('Agent name', { exact: true }).waitFor();
    await act(() => form.getByLabel('Agent name', { exact: true }).fill('Customer reader'));
    await act(() => form.getByRole('textbox', { name: 'Instructions', exact: true }).fill('Read the Customers table.'));
    await act(() => form.getByRole('button', { name: 'Create agent', exact: true }).click());
    await page.waitForURL(/\/agents\/[a-f0-9-]+(#run-agent-now)?$/);
    await page.locator('[data-slot="conversation-input"]').getByRole('textbox').waitFor();
    const waiting = performance.now() - started;
    assert.equal(interactions, 4, 'includes opening New agent from the Agents page');
    assert.ok(waiting <= 10000, `${waiting.toFixed(0)}ms waiting`);
    const setup = [...fixture.setups.values()][0].setup;
    assert.equal(setup.definition.name, 'Customer reader');
    assert.equal(setup.definition.instructions, 'Read the Customers table.');
    assert.deepEqual(setup.definition.tools, []);
    assert.equal([...fixture.publications.values()][0].receipt.status, 'active');
    assert.equal(
      fixture.requests.some(request => /\/commands$|\/authoring\//.test(request.path)),
      false,
      'no task or model call',
    );
    assert.deepEqual(errors, []);
  },
);

test('saving a draft with a schedule trigger persists both without activating', { timeout: 60000 }, async t => {
  const { form, fixture, errors } = await environment(t);
  await form.getByLabel('Agent name', { exact: true }).fill('Morning brief');
  await form.getByRole('textbox', { name: 'Instructions', exact: true }).fill('Summarize overnight updates.');
  await form.getByRole('button', { name: 'Shuffle avatar', exact: true }).click();
  await form.getByRole('button', { name: 'Add On a schedule trigger', exact: true }).click();
  await form.getByRole('button', { name: 'Save draft', exact: true }).click();
  await form.getByText('Draft saved. Triggers are not started yet.', { exact: true }).waitFor();
  assert.equal([...fixture.publications.values()][0].receipt.status, 'saved');
  const setup = [...fixture.setups.values()][0].setup;
  assert.equal(setup.definition.name, 'Morning brief');
  assert.equal(typeof setup.definition.avatarSeed, 'string');
  assert.ok(setup.definition.avatarSeed.length > 0);
  assert.equal(setup.triggers.length, 1);
  assert.equal(setup.triggers[0].trigger.kind, 'cron');
  assert.deepEqual(errors, []);
});

test('empty submit shows inline field errors without a duplicate footer banner', { timeout: 60000 }, async t => {
  const { form, fixture, errors } = await environment(t);
  await form.getByRole('button', { name: 'Create agent', exact: true }).click();
  await form.getByText('Enter a name for this agent.', { exact: true }).waitFor();
  await form.getByText('Write the instructions this agent follows.', { exact: true }).waitFor();
  assert.equal(await form.getByRole('alert').count(), 0);
  assert.equal(fixture.setups.size, 0);
  assert.deepEqual(errors, []);
});
