import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createBuiltAppServer } from './built-app.fixture.ts';
import { createWorkspaceFixture, serveWorkspaceShellEvent, workspaceShellReads } from './workspace.fixture.ts';

const shots = process.env.SLACK_DISCONNECT_SCREENSHOTS;
const active = {
  state: 'active',
  teamId: 'TAPPQA',
  canManage: true,
  linked: true,
  scopes: ['chat:write'],
};
const revoked = { state: 'revoked', execution: 'disabled', providerRevocation: 'manual-required' };

test('Slack can be disconnected by a manager and unlinked by each member', { timeout: 180000 }, async t => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const server = await createBuiltAppServer({ root });
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  const browser = await chromium.launch({ headless: true }).catch(async error => {
    await server.close();
    throw error;
  });
  t.after(async () => {
    await browser.close();
    await server.close();
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const { workspace, session } = createWorkspaceFixture({ slug: 'app-qa', name: 'App QA' });
  const base = `/v1/workspaces/${workspace.id}`;
  const shell = new Map(workspaceShellReads(workspace.id));
  let slack = active;
  let refuse = false;
  let role = 'admin';
  const writes = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (url.origin !== origin && !path.startsWith('/v1/')) return route.abort();
    if (!path.startsWith('/v1/')) return route.continue();
    if (await serveWorkspaceShellEvent(route, workspace)) return;
    let json;
    if (path === '/v1/auth/get-session') json = session;
    else if (path === '/v1/user/visit') json = { firstSession: false };
    else if (path === '/v1/workspaces') json = [workspace];
    else if (path === `/v1/workspaces/${workspace.slug}`) json = workspace;
    else if (path.endsWith('/governance/me'))
      json = {
        membershipId: workspace.id,
        role,
        teams: [],
        capabilities: { manageGovernance: role === 'admin', canLeave: true },
      };
    else if (path === `${base}/slack/status`) json = slack;
    else if (path === `${base}/slack/grants`)
      json = {
        use: { memberIds: [], teamIds: [] },
        managers: { memberIds: [], teamIds: [] },
        expectedVersion: '1',
        teams: [],
      };
    else if (path === `${base}/slack/disconnect` || path === `${base}/slack/unlink`) {
      writes.push(`${request.method()} ${path.slice(base.length)}`);
      if (refuse) return route.fulfill({ status: 503, json: { error: 'slack-unavailable' } });
      slack = path.endsWith('/unlink') ? { ...slack, linked: false } : { ...slack, state: 'revoked', linked: false };
      json = revoked;
    } else if (path.endsWith('/integrations/collaborators')) json = { members: [], teams: [] };
    else if (path.endsWith('/governance/directory')) json = { members: [] };
    else if (path.endsWith('/integrations')) json = { integrations: [] };
    else if (shell.has(path)) json = shell.get(path);
    else return route.fulfill({ status: 404, json: { error: 'not-found' } });
    return route.fulfill({ json });
  });
  const open = async tab => {
    await page.goto(`${origin}/${workspace.slug}/integrations/slack?tab=${tab}`);
    await page.getByRole('region', { name: 'Slack summary', exact: true }).waitFor();
  };
  const shot = async name => {
    if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
  };
  const button = name => page.getByRole('button', { name, exact: true });
  const dialog = name => page.getByRole('alertdialog', { name, exact: true });

  await t.test('a member unlinks only their own Slack account, after confirming', async () => {
    slack = { ...active, canManage: false };
    role = 'member';
    await open('accounts');
    await page.getByText('Your Slack account is linked', { exact: true }).waitFor();
    await shot('account-linked');
    await button('Unlink your Slack account').click();
    const confirm = dialog('Unlink your Slack account?');
    await confirm.getByText(/Nobody else is affected/).waitFor();
    await shot('unlink-confirm');
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
    await confirm.waitFor({ state: 'detached' });
    assert.deepEqual(writes, []);
    await button('Unlink your Slack account').click();
    await confirm.getByRole('button', { name: 'Unlink', exact: true }).click();
    await page.getByText('Message TulipFarm in Slack to link your account.', { exact: true }).waitFor();
    assert.deepEqual(writes, ['POST /slack/unlink']);
    assert.equal(slack.state, 'active');
    assert.equal(await button('Unlink your Slack account').count(), 0);
    await shot('account-unlinked');
  });

  await t.test('a person who cannot manage Slack is not offered Disconnect Slack', async () => {
    slack = { ...active, canManage: false };
    role = 'admin';
    await open('settings');
    await page.getByRole('region', { name: 'Slack integration', exact: true }).waitFor({ state: 'attached' });
    await page.waitForLoadState('networkidle');
    assert.equal(await button('Disconnect Slack').count(), 0);
  });

  await t.test('a manager sees what stops, disconnects, and can connect again', async () => {
    writes.length = 0;
    slack = active;
    await open('settings');
    await page.getByRole('region', { name: 'Slack integration', exact: true }).waitFor({ state: 'attached' });
    await page.waitForLoadState('networkidle');
    await shot('settings');
    await button('Disconnect Slack').click();
    const confirm = dialog('Disconnect Slack?');
    for (const stops of [
      'Agents in Slack channels',
      'Workflows that start from Slack',
      'Slack messages sent by agents and workflows',
    ])
      await confirm.getByText(stops, { exact: true }).waitFor();
    await shot('disconnect-confirm');
    assert.deepEqual(writes, []);
    refuse = true;
    await confirm.getByRole('button', { name: 'Disconnect Slack', exact: true }).click();
    await confirm.getByText('Could not confirm that Slack was disconnected. Try again.', { exact: true }).waitFor();
    refuse = false;
    await confirm.getByRole('button', { name: 'Disconnect Slack', exact: true }).click();
    await confirm.waitFor({ state: 'detached' });
    await page.getByText(/remove TulipFarm there too/).waitFor();
    await page
      .getByRole('region', { name: 'Slack integration', exact: true })
      .getByRole('button', { name: 'Connect Slack', exact: true })
      .waitFor();
    assert.equal(await button('Disconnect Slack').count(), 0);
    assert.deepEqual(writes, ['POST /slack/disconnect', 'POST /slack/disconnect']);
    await shot('disconnected');
  });

  await t.test('an appointed manager who is not a workspace admin can disconnect it too', async () => {
    slack = active;
    role = 'member';
    await open('settings');
    await button('Disconnect Slack').click();
    await dialog('Disconnect Slack?').getByRole('button', { name: 'Disconnect Slack', exact: true }).click();
    await page.getByText(/remove TulipFarm there too/).waitFor();
  });

  await t.test('a connection that needs repair can also be disconnected', async () => {
    slack = { ...active, state: 'reconnect-required' };
    await open('settings');
    await button('Disconnect Slack').waitFor();
  });

  assert.deepEqual(errors, []);
});
