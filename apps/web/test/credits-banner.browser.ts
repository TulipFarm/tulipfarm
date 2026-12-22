import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { shellRead } from './shell-reads.ts';
import { builderBrowserOptions, captureBrowserFailure, startBuiltApp } from './built-app.fixture.ts';
import { createWorkspaceFixture, serveWorkspaceShellEvent, workspaceShellReads } from './workspace.fixture.ts';

const { workspace, session } = createWorkspaceFixture({ slug: 'acme', name: 'Acme' });
const membershipId = '22222222-2222-4222-8222-222222222222';
const report = balance => ({
  viewer: { membershipId: membershipId, admin: true },
  balance,
  rows: [],
  series: [],
  options: {},
  labels: { models: {}, agents: {}, connections: {} },
  detailSince: null,
  truncated: false,
});

async function open(browser, origin, { role, balance }) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  const reads = new Map(workspaceShellReads(workspace.id));
  const summary = { ...balance, used: 0, held: 0, days: [], breakdown: [], series: [] };
  await page.route('**/v1/**', async route => {
    if (await serveWorkspaceShellEvent(route, workspace)) return;
    const path = new URL(route.request().url()).pathname;
    let json = reads.get(path);
    if (path === '/v1/auth/get-session') json = session;
    else if (path === '/v1/user/visit') json = { firstSession: false };
    else if (path === '/v1/workspaces') json = [workspace];
    else if (path === `/v1/workspaces/${workspace.slug}`) json = workspace;
    else if (path.endsWith('/governance/me'))
      json = {
        membershipId: membershipId,
        role,
        teams: [],
        capabilities: { manageGovernance: role === 'admin', canLeave: true },
      };
    else if (path.endsWith('/credits')) json = summary;
    else if (path.endsWith('/usage')) {
      json = report(balance);
      json.viewer.admin = role === 'admin';
    } else if (path.endsWith('/assignment-limits') || path.endsWith('/settings/execution-budgets'))
      json = shellRead('GET', path, workspace)?.json;
    if (json === undefined) await route.fulfill({ status: 404, json: { error: 'not-found' } });
    else await route.fulfill({ json });
  });
  await page.goto(`${origin}/${workspace.slug}/settings/usage`);
  return page;
}

test('Usage limits preserve the latest daily cap while editing task limits', async () => {
  const app = await startBuiltApp();
  const browser = await chromium.launch(builderBrowserOptions());
  try {
    const balance = { available: 5000, granted: 5000, grace: 1000 };
    const page = await open(browser, app.origin, { role: 'admin', balance });
    await page
      .getByRole('region', { name: 'Spend overview' })
      .getByText(/5,000 credits left of 5,000/)
      .waitFor();
    const limits = page.getByRole('button', { name: 'Limits', exact: true });
    const restricted = {
      agentId: membershipId,
      teamId: membershipId,
      sponsorId: membershipId,
      projectId: membershipId,
    };
    const policy = {
      enabled: true,
      workspace: 10,
      agent: 2,
      project: 3,
      team: 4,
      sponsor: 5,
      run: 1,
      action: 1,
      bindings: [restricted],
    };
    await page.route('**/credits/governance', route =>
      route.fulfill({
        json: {
          policy: route.request().method() === 'PUT' ? route.request().postDataJSON() : policy,
          directory: [],
          balances: [{ scope: 'workspace', held: '600000000000', settled: '200000000000' }],
          queue: [],
          refusals: [],
          changes: [],
          usage: [],
        },
      }),
    );
    assert.equal(await limits.getAttribute('aria-expanded'), 'false');
    await limits.click();
    await page.getByText('Restricted assignment', { exact: true }).waitFor();
    await page.getByText('9.2 remaining', { exact: false }).waitFor();
    await page.getByLabel('Workspace credits', { exact: true }).fill('15');
    const update = page.waitForRequest(req => req.url().endsWith('/credits/governance') && req.method() === 'PUT');
    await page.getByRole('button', { name: 'Save credit limits' }).click();
    const configured = (await update).postDataJSON();
    assert.deepEqual(configured.bindings, [restricted]);
    assert.equal(configured.workspace, 15);
    await page.getByText('Credit limits saved.', { exact: true }).waitFor();
    const spend = page.getByLabel('Spend limit per run ($)', { exact: true });
    assert.equal(await spend.inputValue(), '200');
    const advanced = page.getByRole('button', { name: 'Advanced', exact: true });
    assert.equal(await advanced.getAttribute('aria-expanded'), 'false');
    await advanced.click();
    for (const label of ['Default tool calls per run', 'Active time per run (minutes)', 'Tool calls per plan slice']) {
      const field = page.getByLabel(label, { exact: true });
      await field.waitFor();
      assert.ok(await field.isEditable(), label);
    }
    await advanced.click();
    await spend.fill('2000.01');
    const save = page.getByRole('button', { name: 'Save budgets' });
    assert.ok(await save.isDisabled());
    await spend.fill('12.50');
    await page.route('**/settings/execution-budgets', route =>
      route.fulfill({ json: { ...route.request().postDataJSON(), revision: 1, canManage: true } }),
    );
    const budgetRequest = page.waitForRequest('**/settings/execution-budgets');
    await save.click();
    assert.equal((await budgetRequest).postDataJSON().taskCredits, 1250);
    await page.getByText('Execution budgets saved.').waitFor();
    await page.getByLabel('Agents working at once').fill('7');
    await limits.click();
    await page.route('**/assignment-limits', route => route.fulfill({ json: route.request().postDataJSON() }));
    await page.getByRole('button', { name: 'Set daily cap' }).click();
    await page.getByLabel('Daily spend cap in dollars').fill('25');
    await page.getByRole('button', { name: 'Save cap' }).click();
    await page.getByRole('button', { name: 'Edit cap' }).waitFor();
    await limits.click();
    const request = page.waitForRequest('**/assignment-limits');
    await page.getByRole('button', { name: 'Save limits' }).click();
    const payload = (await request).postDataJSON();
    assert.equal(payload.workspace, 7);
    assert.equal(payload.dailyCredits, 2500);
    await page.getByText('Limits saved.', { exact: true }).waitFor();
    const member = await open(browser, app.origin, { role: 'member', balance });
    await member.getByText('Daily spend cap', { exact: true }).waitFor();
    assert.equal(await member.getByRole('button', { name: 'Limits', exact: true }).count(), 0);
    assert.equal(await member.getByText('Agent credit limits').count(), 0);
  } finally {
    await browser.close();
    await app.close();
  }
});

test(
  'the credits banner tells every member when credits run low, run on grace or run out',
  { timeout: 120000 },
  async () => {
    const app = await startBuiltApp();
    const browser = await chromium.launch(builderBrowserOptions());
    let page;
    try {
      const banner = () => page.getByRole('region', { name: 'Workspace credits' });
      const addCredits = () => banner().getByRole('link', { name: 'Add credits' });

      page = await open(browser, app.origin, {
        role: 'admin',
        balance: { available: 420, granted: 5000, grace: 1000 },
      });
      await banner().getByText('420 credits left. Add credits to keep work running.').waitFor();
      assert.equal(await addCredits().getAttribute('href'), `/${workspace.slug}/settings/usage`);
      await banner().getByRole('button', { name: 'Dismiss credits notice', exact: true }).click();
      await banner().waitFor({ state: 'hidden' });
      await page.close();

      page = await open(browser, app.origin, {
        role: 'member',
        balance: { available: -180, granted: 5000, grace: 1000 },
      });
      await banner()
        .getByText('Out of credits. Work continues on grace credits, 820 left. Ask a workspace admin to add credits.')
        .waitFor();
      assert.equal(await addCredits().count(), 0, 'only admins get the link');
      await page.close();

      page = await open(browser, app.origin, {
        role: 'admin',
        balance: { available: -180, granted: 5000, grace: 1000 },
      });
      await page
        .getByRole('region', { name: 'Spend overview' })
        .getByText(/820 grace credits left/)
        .waitFor();
      await page.close();

      page = await open(browser, app.origin, {
        role: 'admin',
        balance: { available: -1000, granted: 5000, grace: 1000 },
      });
      await banner()
        .getByText(
          'Work is paused: out of credits. Model calls, agent runs and sandboxes are paused until credits are added.',
        )
        .waitFor();
      await page
        .getByRole('region', { name: 'Spend overview' })
        .getByText(/0 credits left/)
        .waitFor();
      await page.close();

      page = await open(browser, app.origin, {
        role: 'admin',
        balance: { available: null, granted: null, grace: null },
      });
      await page.getByRole('heading', { name: 'Usage' }).first().waitFor();
      await page
        .getByRole('region', { name: 'Spend overview' })
        .getByText(/Unlimited credits/)
        .waitFor();
      assert.equal(await banner().count(), 0, 'unlimited credits show no banner');
    } catch (error) {
      await captureBrowserFailure(page, 'credits-banner');
      throw error;
    } finally {
      await browser.close();
      await app.close();
    }
  },
);
