import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createBuiltAppServer as createServer } from './built-app.fixture.ts';
import { googleAppScopes, googleIdentityScopes } from '@tulipfarm/google-workspace/public-contracts';
import { createWorkspaceFixture, serveWorkspaceShellEvent, workspaceShellReads } from './workspace.fixture.ts';

test('the integrations directory lists every app with one action per row', { timeout: 180000 }, async t => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const server = await createServer({
    root,
    configFile: `${root}/vite.config.ts`,
    envDir: false,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  const browser = await chromium.launch({ headless: true }).catch(async error => {
    await server.close();
    throw error;
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  const { workspace, session } = createWorkspaceFixture({ slug: 'directory-proof', name: 'Directory' });
  const base = `/v1/workspaces/${workspace.id}`;
  const shell = new Map(workspaceShellReads(workspace.id));
  const catalogSearches = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const scopes = [...googleIdentityScopes, ...Object.values(googleAppScopes).flat()];
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin && !url.pathname.startsWith('/v1/')) return route.abort();
    if (!url.pathname.startsWith('/v1/')) return route.continue();
    if (await serveWorkspaceShellEvent(route, workspace)) return;
    const path = url.pathname;
    let json;
    if (path === '/v1/auth/get-session') json = session;
    else if (path === '/v1/user/visit') json = { firstSession: false };
    else if (path === '/v1/workspaces') json = [workspace];
    else if (path === `/v1/workspaces/${workspace.slug}`) json = workspace;
    else if (path.endsWith('/governance/me'))
      json = {
        membershipId: workspace.id,
        role: 'admin',
        teams: [],
        capabilities: { manageGovernance: true, canLeave: true },
      };
    else if (path === '/v1/google-workspace/availability') json = { configured: true };
    else if (path === `${base}/google-workspace`)
      json = {
        status: 'connected',
        integrationId: randomUUID(),
        generation: 1,
        accountId: 'google-ada',
        email: 'ada@example.test',
        scopes,
      };
    else if (path === `${base}/github/accounts`)
      json = {
        configured: true,
        accounts: [
          {
            id: randomUUID(),
            configured: true,
            state: 'reconnect-required',
            generation: 1,
            scopes: ['repo'],
            identity: { id: '42', login: 'ada' },
          },
        ],
      };
    else if (path === `${base}/slack/status`)
      json = { state: 'disconnected', teamId: null, canManage: false, linked: false, scopes: [] };
    else if (path === `${base}/atlassian/accounts`)
      json = { accounts: [], providers: ['atlassian-mcp', 'trello'].map(protocol => ({ protocol, configured: true })) };
    else if (path === `${base}/workspace-mcp/capabilities`)
      json = { enabled: true, canManageShared: true, integrationsEnabled: true, dispatchEnabled: false };
    else if (path === `${base}/chatgpt/connection`) json = { connections: [] };
    else if (path === `${base}/claude/connection`) json = { connections: [], deviceSignIn: false };
    else if (path === `${base}/workspace-mcp/integrations`) json = { integrations: [] };
    else if (path === `${base}/workspace-mcp/catalog`) {
      catalogSearches.push(url.searchParams.get('search'));
      json = {
        source: 'Official MCP Registry',
        snapshotVersion: '1',
        syncedAt: null,
        stale: false,
        entries: [
          {
            id: 'ledger',
            name: 'io.github.ada/ledger-tools',
            description: 'double-entry books for small teams',
            version: '1.0.0',
            endpoint: 'https://ledger.example.test/mcp',
            package: null,
            compatibility: 'eligible',
            reason: null,
            authentication: 'oauth',
          },
        ],
        nextCursor: null,
      };
    } else if (path.endsWith('/integrations')) json = { integrations: [] };
    else if (shell.has(path)) json = shell.get(path);
    else return route.fulfill({ status: 404, json: { error: 'not-found' } });
    return route.fulfill({ json });
  });

  const tab = name => page.getByRole('tab', { name });
  const row = name => page.getByRole('listitem').filter({ has: page.getByRole('link', { name, exact: true }) });
  const count = async view => Number((await tab(new RegExp(`^${view} \\d+$`)).innerText()).match(/\d+$/)[0]);
  const connected = page.getByRole('list', { name: 'Connected integrations', exact: true }).getByRole('listitem');
  const attention = page
    .getByRole('list', { name: 'Integrations needing attention', exact: true })
    .getByRole('listitem');
  const heading = name => page.getByRole('heading', { name, exact: true });
  const yours = tab(/^Your integrations \d+$/);
  const search = page.getByRole('searchbox', { name: 'Search integrations', exact: true });

  try {
    await page.goto(`${origin}/${workspace.slug}/integrations`);
    await heading('Connected 6').waitFor({ timeout: 90000 });

    await t.test(
      'Your integrations separates apps needing attention from connected apps; Connect integration opens Browse',
      async () => {
        assert.equal(await yours.getAttribute('aria-selected'), 'true');
        assert.equal(await count('Your integrations'), 7);
        await heading('Needs attention 1').waitFor();
        assert.equal(await row('GitHub').count(), 1);
        assert.equal(await attention.count(), 1);
        assert.equal(await attention.first().getByRole('link').first().innerText(), 'GitHub');
        assert.equal(await connected.count(), 6, 'every granted Google app');
        await connected.getByRole('link', { name: 'Gmail', exact: true }).waitFor();
        await row('GitHub').getByText('Needs attention', { exact: true }).waitFor();
        await row('Gmail').getByText('Connected', { exact: true }).waitFor();
        const browse = await count('Browse');
        await page.getByRole('button', { name: 'Add custom integration', exact: true }).waitFor();
        await page.getByRole('button', { name: 'Connect integration', exact: true }).click();
        await page.waitForURL(/\?view=browse$/);
        await page.getByRole('tab', { name: /^Browse /, selected: true }).waitFor();
        const connectable = page
          .getByRole('list', { name: 'Integrations you can connect', exact: true })
          .getByRole('listitem');
        await connectable.first().waitFor();
        assert.equal(await connectable.count(), browse);
        assert.equal(await row('Gmail').count(), 0);
        assert.equal(await row('GitHub').count(), 0);
        await yours.click();
        await page.waitForURL(/\?view=yours$/);
      },
    );

    await t.test('the view comes from the address, including older links', async () => {
      for (const [view, selected] of [
        ['attention', 'Your integrations'],
        ['connected', 'Your integrations'],
        ['available', 'Browse'],
        ['email-and-calendar', 'Your integrations'],
      ]) {
        await page.goto(`${origin}/${workspace.slug}/integrations?view=${view}`);
        await tab(/^Browse \d+$/).waitFor();
        const active = selected === 'Browse' ? tab(/^Browse /) : yours;
        assert.equal(await active.getAttribute('aria-selected'), 'true', view);
        if (selected !== 'Browse') {
          await heading('Needs attention 1').waitFor();
          await heading('Connected 6').waitFor();
        }
      }
    });

    await t.test('while searching, the counts are of the matching apps', async () => {
      await search.fill('google');
      await heading('Connected 5').waitFor();
      assert.equal(await connected.count(), 5);
      assert.equal(await attention.count(), 0);
      assert.equal(await row('GitHub').count(), 0);
      await search.fill('github');
      await heading('Needs attention 1').waitFor();
      assert.equal(await connected.count(), 0);
      assert.equal(await attention.count(), 1);
      await search.fill('');
      await heading('Connected 6').waitFor();
      await heading('Needs attention 1').waitFor();
    });

    await t.test('connected apps manage, apps needing attention reconnect, and none disconnect here', async () => {
      await row('Gmail').getByRole('link', { name: 'Manage Gmail', exact: true }).waitFor();
      await row('Gmail').getByText('ada@example.test', { exact: true }).waitFor();
      await row('GitHub').getByRole('button', { name: 'Reconnect GitHub', exact: true }).waitFor();
      await row('GitHub').getByText('New GitHub approval needed', { exact: true }).first().waitFor();
      await tab(/^Browse /).click();
      await row('Jira').getByRole('button', { name: 'Connect Jira', exact: true }).waitFor();
      await row('ChatGPT').getByRole('link', { name: 'Connect ChatGPT', exact: true }).waitFor();
      assert.equal(
        await page
          .getByRole('main')
          .getByRole('button', { name: /Disconnect/ })
          .count(),
        0,
      );
      assert.equal(
        await page
          .getByRole('main')
          .getByRole('link', { name: /Disconnect/ })
          .count(),
        0,
      );
      await yours.click();
    });

    await t.test('clicking a row opens the app’s page, and its action stays a separate control', async () => {
      const box = await row('Google Drive').boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height - 8);
      await page.waitForURL(`${origin}/${workspace.slug}/integrations/google-drive`);
      await page.goBack();
      await row('Gmail').getByRole('link', { name: 'Manage Gmail', exact: true }).click();
      await page.waitForURL(new RegExp(`${origin}/${workspace.slug}/integrations/gmail(\\?|$)`));
      await page.goBack();
      await heading('Connected 6').waitFor();
      await heading('Needs attention 1').waitFor();
    });

    await t.test('apps nobody here can connect show why instead of a button', async () => {
      await tab(/^Browse /).click();
      const unavailable = page.getByRole('region', { name: /^Not available to connect/ });
      assert.equal(await unavailable.getByRole('listitem').filter({ hasText: 'Discord' }).isVisible(), false);
      await unavailable.getByRole('button', { name: 'Show', exact: true }).click();
      const discord = unavailable.getByRole('listitem').filter({ hasText: 'Discord' });
      await discord.getByText('Coming soon', { exact: true }).waitFor();
      assert.equal(await discord.getByRole('button').count(), 0);
      assert.equal(await discord.getByRole('link').count(), 0);
      await unavailable.getByRole('link', { name: 'Slack', exact: true }).waitFor();
    });

    await t.test('an app that can’t be connected explains why on hover and on focus', async () => {
      const reason = 'Ask an integration manager to share Slack with you.';
      const label = row('Slack').getByText('Ask for access', { exact: true });
      await label.hover();
      await page.getByRole('tooltip').getByText(reason).waitFor();
      await page.mouse.move(0, 0);
      await page.getByRole('tooltip').waitFor({ state: 'detached' });
      await row('Slack').getByRole('link', { name: 'Slack', exact: true }).focus();
      await page.keyboard.press('Tab');
      assert.equal(await label.evaluate(element => element.closest('[tabindex]') === document.activeElement), true);
      await page.getByRole('tooltip').getByText(reason).waitFor();
      const description = await page.evaluate(() =>
        document.activeElement
          .getAttribute('aria-describedby')
          .split(' ')
          .map(id => document.getElementById(id)?.textContent.trim()),
      );
      assert.ok(description.includes(reason));
      await page.keyboard.press('Escape');
    });

    await t.test('community servers show only while searching', async () => {
      const community = page.getByRole('region', { name: 'Community' });
      assert.equal(await community.count(), 0);
      assert.deepEqual(catalogSearches, []);
      await search.fill('ledger');
      await community.waitFor();
      const ledger = community.getByRole('listitem').filter({ hasText: 'Ledger tools' });
      await ledger.getByText('Double-entry books for small teams', { exact: true }).waitFor();
      await ledger.getByRole('button', { name: 'Connect Ledger tools', exact: true }).waitFor();
      assert.equal(await ledger.getByText('Community', { exact: true }).count(), 0);
      assert.deepEqual(catalogSearches, ['ledger']);
      await search.fill('');
      await community.waitFor({ state: 'detached' });
    });

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});

test(
  'grouped connect dialog lets you toggle unconnected Google apps and pairs Jira with Confluence',
  { timeout: 180000 },
  async () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const server = await createServer({
      root,
      configFile: `${root}/vite.config.ts`,
      envDir: false,
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, hmr: false },
    });
    await server.listen();
    const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
    const browser = await chromium.launch({ headless: true }).catch(async error => {
      await server.close();
      throw error;
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    const { workspace, session } = createWorkspaceFixture({ slug: 'grouped-connect', name: 'Grouped' });
    const base = `/v1/workspaces/${workspace.id}`;
    const shell = new Map(workspaceShellReads(workspace.id));
    const errors = [];
    const googleBegins = [];
    const atlassianBegins = [];
    page.on('pageerror', error => errors.push(error.message));
    const gmailOnlyScopes = [...googleIdentityScopes, ...googleAppScopes.gmail];
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin && !url.pathname.startsWith('/v1/')) return route.abort();
      if (!url.pathname.startsWith('/v1/')) return route.continue();
      if (await serveWorkspaceShellEvent(route, workspace)) return;
      const path = url.pathname;
      if (path === `${base}/google-workspace/begin` && request.method() === 'POST') {
        googleBegins.push(request.postDataJSON());
        return route.fulfill({
          status: 500,
          json: { error: 'provider-unavailable' },
        });
      }
      if (path === `${base}/atlassian/accounts/begin` && request.method() === 'POST') {
        atlassianBegins.push(request.postDataJSON());
        return route.fulfill({
          status: 500,
          json: { error: 'provider-unavailable' },
        });
      }
      let json;
      if (path === '/v1/auth/get-session') json = session;
      else if (path === '/v1/user/visit') json = { firstSession: false };
      else if (path === '/v1/workspaces') json = [workspace];
      else if (path === `/v1/workspaces/${workspace.slug}`) json = workspace;
      else if (path.endsWith('/governance/me'))
        json = {
          membershipId: workspace.id,
          role: 'admin',
          teams: [],
          capabilities: { manageGovernance: true, canLeave: true },
        };
      else if (path === '/v1/google-workspace/availability') json = { configured: true };
      else if (path === `${base}/google-workspace`)
        json = {
          status: 'connected',
          integrationId: randomUUID(),
          generation: 1,
          accountId: 'google-ada',
          email: 'ada@example.test',
          scopes: gmailOnlyScopes,
        };
      else if (path === `${base}/github/accounts`) json = { configured: false, accounts: [] };
      else if (path === `${base}/slack/status`)
        json = { state: 'disconnected', teamId: null, canManage: false, linked: false, scopes: [] };
      else if (path === `${base}/atlassian/accounts`)
        json = { accounts: [], providers: [{ protocol: 'atlassian-mcp', configured: true }] };
      else if (path === `${base}/workspace-mcp/capabilities`)
        json = { enabled: false, canManageShared: false, integrationsEnabled: false, dispatchEnabled: false };
      else if (path === `${base}/chatgpt/connection`) json = { connections: [] };
      else if (path === `${base}/claude/connection`) json = { connections: [], deviceSignIn: false };
      else if (path === `${base}/workspace-mcp/integrations`) json = { integrations: [] };
      else if (path.endsWith('/integrations')) json = { integrations: [] };
      else if (shell.has(path)) json = shell.get(path);
      else return route.fulfill({ status: 404, json: { error: 'not-found' } });
      return route.fulfill({ json });
    });

    try {
      await page.goto(`${origin}/${workspace.slug}/integrations?view=browse`);
      await page.getByRole('button', { name: 'Connect Google Calendar', exact: true }).click();
      const googleDialog = page.getByRole('dialog', { name: 'Connect Google apps', exact: true });
      await googleDialog.waitFor();
      const gmailCheckbox = googleDialog.getByRole('checkbox', { name: 'Gmail', exact: true });
      assert.equal(await gmailCheckbox.isChecked(), true);
      assert.equal(await gmailCheckbox.isDisabled(), true);
      const slidesCheckbox = googleDialog.getByRole('checkbox', { name: 'Google Slides', exact: true });
      await slidesCheckbox.click();
      await googleDialog.getByRole('button', { name: 'Connect 4 apps', exact: true }).click();
      await googleDialog.getByText('Couldn’t start sign-in. Try again.', { exact: true }).waitFor();
      assert.deepEqual(googleBegins, [{ apps: ['calendar', 'drive', 'sheets', 'docs'] }]);
      await googleDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await googleDialog.waitFor({ state: 'detached' });

      await page.getByRole('button', { name: 'Connect Jira', exact: true }).click();
      const atlassianDialog = page.getByRole('dialog', { name: 'Connect Atlassian apps', exact: true });
      await atlassianDialog.waitFor();
      for (const name of ['Jira', 'Confluence']) {
        const box = atlassianDialog.getByRole('checkbox', { name, exact: true });
        assert.equal(await box.isChecked(), true);
        assert.equal(await box.isDisabled(), true);
      }
      await atlassianDialog.getByRole('button', { name: 'Connect Jira & Confluence', exact: true }).click();
      await atlassianDialog.getByText('Couldn’t start sign-in. Try again.', { exact: true }).waitFor();
      assert.deepEqual(atlassianBegins, [{ protocol: 'atlassian-mcp', ownership: { kind: 'personal' } }]);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await server.close();
    }
  },
);
