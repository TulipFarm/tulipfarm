import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createBuiltAppServer as createServer } from './built-app.fixture.ts';
import { createWorkspaceFixture } from './workspace.fixture.ts';
import { ownMembership } from './workspace-query.fixture.ts';
import { shellRead } from './shell-reads.ts';

const { workspace, session } = createWorkspaceFixture({
  slug: 'acme',
  name: 'Acme',
  userId: 'ada',
  sessionId: 'session',
});
const governance = `/v1/workspaces/${workspace.id}/governance`;
const snapshot = {
  actorMembershipId: ownMembership.membershipId,
  members: [{ id: ownMembership.membershipId, userId: 'ada', name: 'Ada', email: 'ada@example.test', role: 'admin' }],
  directory: [{ id: ownMembership.membershipId, name: 'Ada', email: 'ada@example.test', image: null }],
  tableTeamIds: [],
  teams: [],
  tables: [],
  grants: [],
};
const membership = {
  admin: { ...ownMembership, capabilities: { manageGovernance: true, canLeave: false } },
  member: { ...ownMembership, role: 'member', capabilities: { manageGovernance: false, canLeave: true } },
};

test('focus applies same-membership authority changes to loaded administration', { timeout: 120_000 }, async t => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const server = await createServer({
    root,
    configFile: `${root}/vite.config.ts`,
    envDir: false,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  const browser = await chromium.launch();

  async function fixture(run) {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    page.setDefaultNavigationTimeout(60_000);
    await page.clock.install();
    const state = { role: 'admin', held: null, inflight: 0, adminReads: [], errors: [], unexpected: [] };
    page.on('pageerror', error => state.errors.push(error.message));
    await page.route('**/v1/**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      let status = 200,
        json;
      state.inflight++;
      if (path === '/v1/auth/get-session') json = session;
      else if (path === '/v1/user/visit') json = { firstSession: false };
      else if (path === '/v1/workspaces') json = [workspace];
      else if (path === '/v1/workspaces/acme') json = workspace;
      else if (path === `${governance}/me`) json = membership[state.role];
      else if (path === governance || path === `${governance}/invitations`) {
        if (path === `${governance}/invitations` && state.role !== 'admin') {
          status = 404;
          json = { error: 'governance-not-found' };
        } else json = path === governance ? snapshot : { items: [], nextCursor: null };
        state.adminReads.push({ path: path.slice(governance.length) || '/', role: state.role, status });
        if (state.held && path === governance) {
          state.held.started.resolve();
          await state.held.release.promise;
        }
      } else if (path === `/v1/workspaces/${workspace.id}/credits`)
        json = { available: 1000, granted: 1000, used: 0, held: 0, days: [], breakdown: [], series: [] };
      else if (path === `/v1/workspaces/${workspace.id}/model-catalog`) json = { families: [] };
      else if (path === `/v1/workspaces/${workspace.id}/model-policy/availability`) json = { items: [] };
      else if (path === `/v1/workspaces/${workspace.id}/model-policy/rules`) json = { items: [] };
      else if (path === `/v1/workspaces/${workspace.id}/compaction-policy`)
        json = {
          automatic: true,
          triggerPercent: 70,
          targetPercent: 30,
          modelFamilyId: 'primary',
          fallbackFamilyId: null,
          outputPrompt: null,
          revision: 0,
          editorMembershipId: null,
          updatedAt: null,
          budgetFamilies: [],
        };
      else if (path === `/v1/workspaces/${workspace.id}/settings/action-review`)
        json = { mode: 'ask', revision: 1, rule: null, interpretation: null, actions: [], canManage: true };
      else if (path === `/v1/workspaces/${workspace.id}/secrets/capabilities`) json = { enabled: false };
      else if (path === `/v1/workspaces/${workspace.id}/governance/directory`) json = { members: [] };
      else if (path === `/v1/workspaces/${workspace.id}/subscriptions`) json = { subscriptions: [] };
      else if (path === `/v1/workspaces/${workspace.id}/chatgpt/connection`)
        json = { state: 'not-connected', email: null, planUsage: false, welcomePending: false, models: [] };
      else if (/\/(claude|copilot)\/connection$/.test(path) && path.startsWith(`/v1/workspaces/${workspace.id}/`)) {
        const provider = path.split('/').at(-2);
        status = 404;
        json = { error: `${provider}-plan-disabled` };
      } else if (shellRead(request.method(), path, workspace))
        ({ status = 200, json } = shellRead(request.method(), path, workspace));
      else {
        state.unexpected.push(`${request.method()} ${path}`);
        status = 503;
        json = { error: 'unavailable' };
      }
      await route.fulfill({
        status,
        json,
        headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' },
      });
      state.inflight--;
    });
    const focusCheck = async () => {
      const read = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/governance/me'));
      await page.clock.setSystemTime((await page.evaluate(() => Date.now())) + 61_000);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      return (await read).json();
    };
    const settled = async () => {
      for (let quiet = 0, attempt = 0; quiet < 3; attempt++) {
        assert.ok(attempt < 100, 'requests settle');
        quiet = state.inflight === 0 ? quiet + 1 : 0;
        await delay(100);
      }
    };
    try {
      await run({ page, state, focusCheck, settled });
      assert.deepEqual(state.errors, []);
      assert.deepEqual(state.unexpected, []);
    } finally {
      await page.close();
    }
  }

  try {
    await t.test('Members conceals administration on demotion and keeps it when authority is unchanged', () =>
      fixture(async ({ page, state, focusCheck, settled }) => {
        const search = page.getByRole('searchbox', { name: 'Search by name, email, or handle', exact: true });
        const invite = page.getByRole('link', { name: 'Invite members', exact: true });
        await page.goto(`${origin}/acme/members`);
        await search.waitFor({ timeout: 60_000 });
        await search.fill('Ada');
        await invite.waitFor();
        await settled();
        const readsBeforeUnchanged = state.adminReads.length;
        assert.deepEqual(await focusCheck(), membership.admin);
        await settled();
        assert.equal(
          state.adminReads.length,
          readsBeforeUnchanged,
          'an unchanged authority keeps loaded administration',
        );
        assert.equal(await search.inputValue(), 'Ada', 'an unchanged authority keeps editor state');

        state.role = 'member';
        const demoted = (state.held = { started: Promise.withResolvers(), release: Promise.withResolvers() });
        assert.deepEqual(await focusCheck(), membership.member);
        await search.waitFor({ state: 'detached' });
        await Promise.race([
          demoted.started.promise,
          delay(5000).then(() => {
            throw new Error('the demotion re-reads the governance snapshot');
          }),
        ]);
        await page.getByText('Loading workspace access…', { exact: true }).waitFor();
        assert.equal(await invite.count(), 0, 'the demotion conceals administration before its re-read returns');
        state.held = null;
        demoted.release.resolve();
        await search.waitFor();
        await settled();
        assert.equal(await invite.count(), 0);
        assert.equal(await search.inputValue(), '', 'the demotion discards the administrator’s editor state');
        const demotedReads = state.adminReads.slice(readsBeforeUnchanged);
        assert.ok(
          demotedReads.some(read => read.path === '/' && read.status === 200),
          JSON.stringify(demotedReads),
        );
        assert.deepEqual(
          demotedReads.filter(read => read.path === '/invitations' && read.status !== 404),
          [],
          'the backend refuses administration reads after demotion',
        );

        state.role = 'admin';
        assert.deepEqual(await focusCheck(), membership.admin);
        await invite.waitFor();
      }),
    );

    await t.test('Models revalidates admin controls without a loaded governance view', () =>
      fixture(async ({ page, state, focusCheck, settled }) => {
        const readOnly = page.getByText(
          'Only workspace admins can change TulipFarm model access and workspace settings. You can still connect and share your own plans.',
          { exact: true },
        );
        await page.goto(`${origin}/acme/settings/models`);
        await page.getByText('No models configured yet', { exact: false }).first().waitFor({ timeout: 60_000 });
        await settled();
        assert.equal(await readOnly.count(), 0);
        state.role = 'member';
        assert.deepEqual(await focusCheck(), membership.member);
        await readOnly.waitFor();
        assert.deepEqual(
          state.adminReads.filter(read => read.path !== '/' || read.role !== 'admin'),
          [],
          'Models never loads governance administration',
        );
      }),
    );
  } finally {
    await browser.close();
    await server.close();
  }
});
