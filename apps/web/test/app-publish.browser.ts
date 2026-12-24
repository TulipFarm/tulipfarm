import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startBuiltApp } from './built-app.fixture.ts';
import { chatCatalog } from './chat-catalog.fixture.ts';
import { governance, membership } from './chat-query.fixture.ts';
import { createWorkspaceFixture, serveWorkspaceShellEvent, workspaceShellReads } from './workspace.fixture.ts';

const shots = process.env.APP_PUBLISH_SCREENSHOTS;
const { workspace, session } = createWorkspaceFixture({ slug: 'app-qa', name: 'App QA' });
const chatId = '11111111-1111-4111-8111-111111111112';
const appId = '99999999-9999-4999-8999-999999999999';
const operationId = attempt => `99999999-9999-4999-8999-${String(attempt).padStart(12, '0')}`;
const releaseId = '99999999-9999-4999-8999-999999999992';
const commit = 'c'.repeat(40);
const built = { revision: 3, headCommit: commit, previewBuildId: 'build-1', buildId: 'build-1', commit };
// oxlint-disable-next-line tulipfarm/product-copy -- An identifier from the API, not user-facing copy.
const ready = { ...built, state: 'preview-ready' };
const building = { revision: 3, headCommit: null, previewBuildId: null, state: 'building', buildId: 'build-1' };
const saved = { revision: 3, headCommit: commit, previewBuildId: null, state: 'saved', commit };
const app = {
  id: appId,
  title: 'Team planner',
  slug: 'team-planner',
  kind: 'private',
  publicName: null,
  webAddress: null,
  role: 'edit',
  approval: { state: 'not-requested' },
  liveReleaseId: null,
  edgeStatus: null,
  stops: { disabledAt: null, editorPausedAt: null, budgetPausedAt: null },
  sitesDomain: null,
  liveRelease: null,
  draft: ready,
};
const messages = {
  messages: [
    {
      id: chatId,
      sequence: 1,
      author: 'assistant',
      createdAt: workspace.createdAt,
      parts: [{ kind: 'text', text: 'Your planner is built.' }],
      turn: { id: chatId, status: 'completed', generation: 0 },
      tools: [
        {
          id: chatId,
          // oxlint-disable-next-line tulipfarm/product-copy -- An identifier from the API, not user-facing copy.
          tool: 'apps.preview.build',
          status: 'completed',
          apps: [{ appId, slug: app.slug, title: app.title, kind: 'private', buildStatus: 'succeeded' }],
        },
      ],
    },
  ],
  nextBefore: null,
  hasGitHubProposals: false,
};

async function scenario(run) {
  const server = await startBuiltApp({ devMode: true });
  const browser = await chromium.launch({ headless: true });
  const state = {
    app: structuredClone(app),
    member: {
      membershipId: chatId,
      role: 'member',
      teams: [],
      capabilities: { manageGovernance: false, canLeave: true },
    },
    checks: 0,
    checksUntilSettled: 1,
    failure: null,
    onRead: null,
  };
  const publishes = [];
  const tickets = [];
  const errors = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.on('pageerror', error => errors.push(String(error)));
    const shell = new Map(workspaceShellReads(workspace.id));
    const operation = status => ({
      operation: { id: operationId(publishes.length), status, failure: status === 'failed' ? state.failure : null },
    });
    await context.route('**/v1/**', async route => {
      if (await serveWorkspaceShellEvent(route, workspace)) return;
      const request = route.request();
      const path = new URL(request.url()).pathname;
      let json;
      if (path === '/v1/user/visit') json = { firstSession: false };
      else if (path === '/v1/auth/get-session') json = session;
      else if (path === '/v1/workspaces') json = [workspace];
      else if (path === `/v1/workspaces/${workspace.slug}`) json = workspace;
      else if (path.endsWith('/governance/me')) json = state.member;
      else if (path.endsWith('/governance'))
        json = {
          ...governance,
          directory: governance.members.map(member => ({ ...member, image: null })),
          adminTeamId: releaseId,
        };
      else if (path.endsWith(`/apps/${appId}/grants`)) {
        if (state.app.role !== 'edit') return route.fulfill({ status: 403, json: { error: 'forbidden' } });
        json = {
          grants: [
            {
              grantee: { kind: 'member', membershipId: membership.membershipId },
              role: 'edit',
              grantedBy: membership.membershipId,
            },
          ],
        };
      } else if (path.endsWith('/model-catalog')) json = chatCatalog;
      else if (path.endsWith(`/apps/${appId}/publish`)) {
        const body = request.postDataJSON();
        publishes.push(body);
        if (typeof body.buildId !== 'string' || 'revision' in body)
          return route.fulfill({ status: 400, json: { error: 'invalid-request' } });
        state.checks = 0;
        return route.fulfill({ status: 202, json: operation('admitted') });
      } else if (path.endsWith(`/apps/${appId}/operations/${operationId(publishes.length)}`)) {
        state.checks += 1;
        if (state.checks <= state.checksUntilSettled) json = operation('staging');
        else if (state.failure) json = operation('failed');
        else {
          state.app.draft = { ...built, state: 'live' };
          state.app.liveReleaseId = releaseId;
          state.app.liveRelease = { id: releaseId, number: 1, commit };
          json = operation('switched');
        }
        // oxlint-disable-next-line tulipfarm/product-copy -- An identifier from the API, not user-facing copy.
      } else if (path.endsWith(`/apps/${appId}/preview-tickets`)) {
        tickets.push(request.postDataJSON().mode);
        json = { ticket: 'ticket', entryUrl: `${server.origin}/app-entry` };
      } else if (path.endsWith(`/apps/${appId}`)) {
        json = state.app;
        state.onRead?.();
      } else if (path.endsWith('/apps')) json = { apps: [state.app] };
      else if (path.endsWith(`/conversations/${chatId}/plans`)) json = { plans: [] };
      else if (path.endsWith('/messages')) json = messages;
      else if (path.endsWith(`/conversations/${chatId}`))
        json = {
          id: chatId,
          title: 'Planner',
          titleRevision: 1,
          archived: false,
          activityAt: workspace.createdAt,
          createdAt: workspace.createdAt,
        };
      else if (shell.has(path)) json = shell.get(path);
      else return route.fulfill({ status: 404, json: { error: 'not-found' } });
      await route.fulfill({ json });
    });
    await context.route('**/app-entry', route =>
      route.fulfill({ contentType: 'text/html', body: '<h1>Planner page</h1>' }),
    );
    const shot = async name => {
      if (!shots) return;
      mkdirSync(shots, { recursive: true });
      await page.screenshot({ path: `${shots}/${name}.png` });
    };
    await run({ page, origin: server.origin, state, publishes, tickets, shot });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
}

test('the app page publishes the finished build and waits until it is live', { timeout: 90_000 }, () =>
  scenario(async ({ page, origin, publishes, tickets, shot }) => {
    await page.goto(`${origin}/${workspace.slug}/apps/${app.slug}`);
    await page.getByText('Not published yet', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByRole('button', { name: 'Publishing…', exact: true }).waitFor();
    await shot('page-publishing');
    await page.getByText('Version 1', { exact: true }).waitFor();
    await page.getByRole('tab', { name: 'Live', exact: true, selected: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: /^Publish/ }).count(), 0);
    await page.frameLocator('iframe').getByRole('heading', { name: 'Planner page' }).waitFor();
    assert.deepEqual(
      publishes.map(body => body.buildId),
      ['build-1'],
    );
    assert.equal(tickets.at(-1), 'live');
    await shot('page-live');
  }),
);

test('the app page says why publishing failed and lets the person try again', { timeout: 90_000 }, () =>
  scenario(async ({ page, origin, state, publishes, shot }) => {
    state.failure = { code: 'superseded', message: 'superseded' };
    await page.goto(`${origin}/${workspace.slug}/apps/${app.slug}`);
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByText('A newer change finished first, so this one wasn’t applied.').waitFor();
    await shot('page-failed');
    state.failure = null;
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await page.getByText('Version 1', { exact: true }).waitFor();
    assert.equal(publishes.length, 2);
    assert.equal(await page.getByText('A newer change finished first').count(), 0);
  }),
);

test('the app page offers no Publish when there is no finished build', { timeout: 90_000 }, () =>
  scenario(async ({ page, origin, state }) => {
    state.app.draft = saved;
    await page.goto(`${origin}/${workspace.slug}/apps/${app.slug}`);
    await page.getByText('Not published yet', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Publish', exact: true }).count(), 0);
  }),
);

test('the chat canvas publishes the build once it finishes', { timeout: 90_000 }, () =>
  scenario(async ({ page, origin, state, publishes, shot }) => {
    state.app.draft = building;
    let reads = 0;
    state.onRead = () => {
      if (++reads === 1) state.app = { ...state.app, draft: ready };
    };
    await page.goto(`${origin}/${workspace.slug}/chat/${chatId}`);
    const canvas = page.getByRole('region', { name: 'Canvas', exact: true });
    if (!(await canvas.isVisible().catch(() => false)))
      await page.getByRole('button', { name: 'Open app', exact: true }).first().click();
    await canvas.waitFor();
    await canvas.locator('button:enabled', { hasText: /^Publish$/ }).click();
    await canvas.getByRole('button', { name: 'Publishing…', exact: true }).waitFor();
    await shot('canvas-publishing');
    await canvas.getByRole('button', { name: /^Publish/ }).waitFor({ state: 'detached' });
    assert.deepEqual(
      publishes.map(body => body.buildId),
      ['build-1'],
    );
    assert.equal(await canvas.getByText('Publish failed').count(), 0);
    await shot('canvas-live');
  }),
);

const adminWithoutAccess = state => {
  state.app.role = null;
  state.member = membership;
};

test('the app page tells an admin without access how to get it instead of offering edits', { timeout: 90_000 }, () =>
  scenario(async ({ page, origin, state, shot }) => {
    adminWithoutAccess(state);
    await page.goto(`${origin}/${workspace.slug}/apps/${app.slug}`);
    await page.getByText('Not published yet', { exact: true }).waitFor();
    await page.getByText('About this app', { exact: true }).evaluate(node => node.scrollIntoView());
    await shot('admin-page');
    assert.equal(await page.getByRole('button', { name: 'Publish', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Edit in chat', exact: true }).count(), 0);
    await page
      .getByText('You can open this app. To change or publish it, ask an editor to give you “Can edit”.')
      .waitFor();
  }),
);

test('the chat canvas offers no Publish to an admin without access', { timeout: 90_000 }, () =>
  scenario(async ({ page, origin, state, shot }) => {
    adminWithoutAccess(state);
    await page.goto(`${origin}/${workspace.slug}/chat/${chatId}`);
    const canvas = page.getByRole('region', { name: 'Canvas', exact: true });
    if (!(await canvas.isVisible().catch(() => false)))
      await page.getByRole('button', { name: 'Open app', exact: true }).first().click();
    await canvas.frameLocator('iframe').getByRole('heading', { name: 'Planner page' }).waitFor();
    await shot('admin-canvas');
    assert.equal(await canvas.getByRole('button', { name: 'Publish', exact: true }).count(), 0);
  }),
);

test('app sharing says what workspace admins can do without access', { timeout: 90_000 }, () =>
  scenario(async ({ page, origin, state, shot }) => {
    state.member = membership;
    await page.goto(`${origin}/${workspace.slug}/settings/sharing`);
    const share = page.getByRole('button', { name: 'Share', exact: true });
    await share.click();
    const dialog = page.getByRole('dialog', { name: `Share “${app.title}”` });
    await dialog.getByText('Workspace admins', { exact: true }).waitFor();
    await shot('sharing-editor');
    assert.equal(await dialog.getByText('Can edit all workspace apps').count(), 0);
    await dialog.getByText('Can open every app. They need “Can edit” to change one.').waitFor();
  }),
);

test('app sharing offers no Share to an admin the API would refuse', { timeout: 90_000 }, () =>
  scenario(async ({ page, origin, state, shot }) => {
    adminWithoutAccess(state);
    await page.goto(`${origin}/${workspace.slug}/settings/sharing`);
    const more = page.getByRole('button', { name: `More actions for ${app.title}`, exact: true });
    await more.waitFor();
    await shot('sharing-admin');
    assert.equal(await page.getByRole('button', { name: 'Share', exact: true }).count(), 0);
    await more.click();
    await page.getByRole('menuitem', { name: 'Open', exact: true }).waitFor();
    assert.equal(await page.getByRole('menuitem', { name: 'Manage access', exact: true }).count(), 0);
  }),
);
