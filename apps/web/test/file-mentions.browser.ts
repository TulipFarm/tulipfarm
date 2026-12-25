import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBuiltAppServer as createServer } from './built-app.fixture.ts';
import { chromium } from 'playwright';
import { openChatList } from './browser-controls.ts';
import { createWorkspaceFixture } from './workspace.fixture.ts';
import { chatCatalog } from './chat-catalog.fixture.ts';
import { membership, credits, governance } from './chat-query.fixture.ts';

const file = (id, name, mediaType, size) => ({
  id,
  kind: 'file',
  name,
  parentId: null,
  creatorMembershipId: membership.membershipId,
  mediaType,
  size,
  trashed: false,
  role: 'manager',
});
const revenue = file('44444444-4444-4444-8444-444444444444', 'Q3 revenue summary.pdf', 'application/pdf', 428_000);

const integration = {
  integrationId: '55555555-5555-4555-8555-555555555555',
  accountId: 'google-account',
  generation: 1,
};
const forecast = {
  id: 'drive-forecast',
  name: 'Budget forecast',
  mimeType: 'application/vnd.google-apps.spreadsheet',
  viewedByMeTime: '2026-12-24T10:00:00.000Z',
};
const colleague = {
  id: '66666666-6666-4666-8666-666666666666',
  name: 'Priya Raman',
  email: 'priya@example.test',
  image: null,
};
const driveFolder = { id: 'drive-folder', name: 'Budget folder', mimeType: 'application/vnd.google-apps.folder' };

test(
  'TipTap formats a message, inserts an inline workspace file, persists both, and opens the sent file in the canvas',
  { timeout: 120000 },
  async () => {
    const { workspace, session } = createWorkspaceFixture();
    const server = await createServer({
      root: fileURLToPath(new URL('..', import.meta.url)),
      server: { host: '127.0.0.1', port: 0 },
    });
    await server.listen();
    const browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    let chat = null;
    let history = [];
    const driveLists = [];
    const fileSearches = [];
    const drive = { hold: null, fail: 0 };
    const sends = [];
    try {
      await page.route('**/v1/**', async route => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        const method = request.method();
        if (path === '/v1/auth/get-session') return route.fulfill({ json: session });
        if (path === '/v1/user/visit') return route.fulfill({ json: { firstSession: false } });
        if (path === '/v1/workspaces') return route.fulfill({ json: [workspace] });
        if (path === `/v1/workspaces/${workspace.slug}`) return route.fulfill({ json: workspace });
        if (path.endsWith('/governance/me')) return route.fulfill({ json: membership });
        if (path.endsWith('/credits')) return route.fulfill({ json: credits });
        if (path.endsWith('/recommendations'))
          return route.fulfill({ status: 503, json: { error: 'recommendations-unavailable' } });
        if (path.endsWith('/model-catalog')) return route.fulfill({ json: chatCatalog });
        if (path.endsWith('/google-workspace/availability')) return route.fulfill({ json: { configured: true } });
        if (path.endsWith('/google-workspace'))
          return route.fulfill({
            json: {
              status: 'connected',
              ...integration,
              email: 'owner@example.test',
              scopes: ['drive.readonly', 'drive'].map(name => `https://www.googleapis.com/auth/${name}`),
            },
          });
        if (path.endsWith('/google-workspace/operations/files/list')) {
          const body = request.postDataJSON();
          driveLists.push(body);
          if (drive.hold) await drive.hold;
          if (drive.fail > 0 && body.name === 'q3') {
            drive.fail--;
            return route.fulfill({ status: 503, json: { error: 'unavailable' } });
          }
          const files = [driveFolder, forecast].filter(
            item => !body.name || item.name.toLowerCase().includes(body.name.toLowerCase()),
          );
          return route.fulfill({ json: { files, incompleteSearch: false } });
        }
        if (path.endsWith('/projects')) return route.fulfill({ json: [] });
        if (path.endsWith('/google-workspace/operations/proposals'))
          return route.fulfill({ json: { proposals: [], nextCursor: null } });
        if (path.endsWith('/workspace-mcp/capabilities'))
          return route.fulfill({ status: 404, json: { error: 'not-found' } });
        if (path.endsWith('/secrets/capabilities')) return route.fulfill({ json: { enabled: false } });
        if (path.endsWith('/candidates')) return route.fulfill({ json: [] });
        if (path === `/v1/workspaces/${workspace.id}/files/suggestions`) {
          const query = url.searchParams.get('query') ?? '';
          fileSearches.push(query);
          if (query === '') assert.equal(url.searchParams.get('recent'), 'activity');
          return route.fulfill({
            json: {
              items:
                query === '' || revenue.name.toLowerCase().includes(query.toLowerCase())
                  ? [{ ...revenue, activeAt: '2026-12-23T10:00:00.000Z' }]
                  : [],
              next: null,
            },
          });
        }
        if (path === `/v1/workspaces/${workspace.id}/files/${revenue.id}`) return route.fulfill({ json: revenue });
        if (path === `/v1/workspaces/${workspace.id}/files/${revenue.id}/recent-use`)
          return route.fulfill({ json: { id: revenue.id } });
        if (path === `/v1/workspaces/${workspace.id}/files/${revenue.id}/content`)
          return route.fulfill({ status: 404, json: { error: 'file-unavailable' } });
        if (path.endsWith('/conversations') && method === 'GET')
          return route.fulfill({ json: { chats: chat ? [chat] : [], nextCursor: null } });
        const conversation = /\/conversations\/([\w-]+)(\/.*)?$/.exec(path);
        if (conversation) {
          const [, id, rest = ''] = conversation;
          if (method === 'PUT' && !rest) {
            chat = {
              id,
              title: 'New chat',
              titleRevision: 0,
              titleManual: false,
              archived: false,
              activityAt: '2026-10-06T10:00:00.000000Z',
              createdAt: '2026-10-06T10:00:00.000000Z',
              projectId: null,
            };
            return route.fulfill({ json: { id } });
          }
          if (method === 'PUT' && rest.startsWith('/messages/')) {
            const body = request.postDataJSON();
            sends.push(body);
            const messageId = rest.split('/').at(-1);
            history = [
              {
                id: messageId,
                sequence: 1,
                author: 'human',
                createdAt: '2026-10-06T10:00:01.000Z',
                parts: body.parts,
                turn: { id: '88888888-8888-4888-8888-888888888888', status: 'completed', generation: 0 },
                tools: [],
                calendarResults: [],
              },
            ];
            chat = { ...chat, title: 'Important review', titleRevision: 1 };
            return route.fulfill({ json: { messageId, turnId: '88888888-8888-4888-8888-888888888888', sequence: 1 } });
          }
          if (method === 'GET' && rest === '/messages')
            return route.fulfill({ json: { messages: history, nextBefore: null, hasGitHubProposals: false } });
          if (method === 'GET' && !rest) return route.fulfill({ json: chat });
          if (method === 'GET') return route.fulfill({ json: [] });
        }
        if (path === '/v1/feature-flags') return route.fulfill({ json: {} });
        if (path.endsWith('/inbox')) return route.fulfill({ json: { items: [], open: 0 } });
        if (path.endsWith('/last-used')) return route.fulfill({ status: 204 });
        if (path.endsWith('/bud'))
          return route.fulfill({
            json: {
              conversationId: null,
              onboarding: 'skipped',
              bubblesEnabled: false,
              snoozedUntil: null,
              nudge: null,
              preferences: [],
            },
          });
        if (path.endsWith('/coach'))
          return route.fulfill({
            json: {
              mode: 'quiet',
              progress: { completed: 0, total: 0 },
              starter: [],
              card: null,
              signals: { signedInWithGoogle: false, emailDomainKind: 'business' },
            },
          });
        if (path.endsWith('/recommendations') || path.endsWith('/recommendations/events'))
          return route.fulfill({ status: 503, json: { error: 'recommendations-unavailable' } });
        if (path.endsWith('/workspace-mcp/capabilities'))
          return route.fulfill({ status: 404, json: { error: 'not-found' } });
        if (path.endsWith('/secrets/capabilities')) return route.fulfill({ json: { enabled: false } });
        if (method === 'GET' && path.endsWith('/github/accounts'))
          return route.fulfill({ json: { configured: false, accounts: [] } });
        if (method === 'GET' && path.endsWith('/atlassian/accounts'))
          return route.fulfill({ json: { accounts: [], providers: [] } });
        if (method === 'GET' && path.endsWith('/integrations')) return route.fulfill({ json: { integrations: [] } });
        if (method === 'GET' && path.endsWith('/slack/status'))
          return route.fulfill({
            json: { state: 'disconnected', teamId: null, canManage: false, linked: false, scopes: [] },
          });
        if (method === 'GET' && path.endsWith('/agents/recent')) return route.fulfill({ json: [] });
        if (method === 'GET' && path.endsWith('/agents'))
          return route.fulfill({ json: { agents: [], nextCursor: null } });
        if (method === 'GET' && path.endsWith('/workflows/operations-overview'))
          return route.fulfill({
            json: {
              windowHours: 24,
              hasOperations: false,
              summary: { totalRuns: 0, withinPolicy: 0, needsDecision: 0, blocked: 0, running: 0, activeOperations: 0 },
              attention: [],
              operations: [],
            },
          });
        if (method === 'GET' && path.endsWith('/workflows')) return route.fulfill({ json: [] });
        if (method === 'GET' && path.endsWith('/governance/directory'))
          return route.fulfill({ json: { members: [colleague], teams: [] } });
        if (method === 'GET' && path.endsWith('/governance')) return route.fulfill({ json: governance });
        if (method === 'GET' && /\/github\/chats\/[\w-]+\/selection$/.test(path))
          return route.fulfill({ json: { accountId: null, generation: null, version: 0 } });
        if (method === 'GET' && path.endsWith('/system-package-installations'))
          return route.fulfill({ json: { installations: [], nextCursor: null } });
        if (method === 'GET' && path.endsWith('/settings/action-review'))
          return route.fulfill({
            json: { mode: 'ask', revision: 1, rule: null, interpretation: null, actions: [], canManage: true },
          });
        throw new Error(`Unexpected API request ${method} ${path}`);
      });

      await page.goto(`${server.resolvedUrls.local[0]}${workspace.slug}`);
      const editor = page.getByRole('textbox', { name: 'Message' });
      await editor.click();
      assert.equal(await editor.getAttribute('aria-controls'), null);
      const list = page.getByRole('listbox', { name: 'Files', exact: true });
      const people = page.getByRole('listbox', { name: 'Agents and members' });
      const option = name => list.getByRole('option').filter({ hasText: name });

      let release;
      drive.hold = new Promise(resolve => (release = resolve));
      await editor.press('#');
      await option(revenue.name).waitFor();
      assert.equal(await list.locator('..').getByText('Searching').count(), 0, 'a slow Drive adds no loading row');
      assert.equal(await option(forecast.name).count(), 0, 'local files do not wait for a slow Drive');
      release();
      drive.hold = null;
      await option(forecast.name).waitFor();
      assert.equal(await option(driveFolder.name).count(), 0);
      assert.deepEqual(
        (await list.getByRole('option').allTextContents()).map(text =>
          text.includes(forecast.name) ? 'drive' : 'local',
        ),
        ['drive', 'local'],
        'one list puts the most recently used file first',
      );
      assert.equal(await list.getByText('Google Drive', { exact: true }).count(), 1, 'Drive has no section heading');
      await option(revenue.name).getByText('TulipFarm Files', { exact: true }).waitFor();
      await option(forecast.name).getByText('Google Drive', { exact: true }).waitFor();
      assert.deepEqual(driveLists.at(-1), { pageSize: 20, orderBy: 'recency desc', expectedIntegration: integration });

      const fileSearchCount = fileSearches.length;
      const driveSearchCount = driveLists.length;
      const driveSearched = page.waitForRequest(
        request => request.url().endsWith('/files/list') && request.postDataJSON().name === 'budget',
      );
      await editor.pressSequentially('budget');
      await driveSearched;
      await option(forecast.name).waitFor();
      await option(revenue.name).waitFor({ state: 'detached' });
      assert.deepEqual(fileSearches.slice(fileSearchCount), ['budget'], 'typing sends one debounced file search');
      assert.deepEqual(
        driveLists.slice(driveSearchCount).map(item => item.name),
        ['budget'],
        'typing sends one debounced Drive search',
      );
      await editor.press('Enter');
      await list.waitFor({ state: 'detached' });
      assert.equal((await editor.textContent()).replace(/\s+/g, ' ').trim().endsWith(forecast.name), true);

      drive.fail = 1;
      await editor.pressSequentially('#q3');
      await option(revenue.name).waitFor();
      await page.getByText('Couldn’t search Google Drive. Google didn’t respond.').waitFor();
      await page.getByRole('button', { name: 'Retry Drive search' }).click();
      await page.getByText('Couldn’t search Google Drive. Google didn’t respond.').waitFor({ state: 'detached' });
      await option(revenue.name).waitFor();
      await editor.pressSequentially(' @');
      await people.getByRole('option').filter({ hasText: colleague.name }).waitFor();
      assert.equal(await list.count(), 0, 'the later @ trigger owns the suggestions');
      assert.equal(await people.getByRole('option').filter({ hasText: revenue.name }).count(), 0);
      await editor.press('ControlOrMeta+a');
      await editor.press('Backspace');
      await people.waitFor({ state: 'detached' });
      await editor.pressSequentially('# ');
      await list.waitFor({ state: 'detached' });
      await editor.press('ControlOrMeta+a');
      await editor.press('Backspace');
      await editor.press('Backspace');

      await editor.pressSequentially('**Important**');
      await editor.locator('strong').waitFor();
      const filesSearched = page.waitForRequest(request => request.url().endsWith('/files/suggestions?query=q'));
      await editor.pressSequentially(' review #q');
      await list.waitFor();
      await list.getByRole('option').filter({ hasText: revenue.name }).waitFor();
      assert.equal(await editor.getAttribute('aria-controls'), await list.getAttribute('id'));
      await filesSearched;
      await editor.press('Enter');
      await list.waitFor({ state: 'detached' });
      assert.match(await editor.textContent(), /Q3 revenue summary\.pdf/);
      const sent = page.waitForResponse(
        response =>
          response.request().method() === 'PUT' && /\/messages\/[\w-]+$/.test(new URL(response.url()).pathname),
      );
      await editor.press('Enter');
      await page.getByRole('list', { name: 'Messages' }).waitFor();
      await sent;

      assert.equal(sends.length, 1);
      const [textPart, filePart] = sends[0].parts;
      assert.equal(textPart.kind, 'text');
      assert.equal(textPart.content.version, 1);
      assert.ok(JSON.stringify(textPart.content).includes('"type":"bold"'));
      assert.ok(JSON.stringify(textPart.content).includes(`"id":"${revenue.id}"`));
      assert.deepEqual(filePart, { kind: 'file', fileId: revenue.id });
      const messages = page.getByRole('list', { name: 'Messages' });
      await messages.locator('strong').filter({ hasText: 'Important' }).first().waitFor();
      const fileButton = messages.getByRole('button', { name: `Inspect ${revenue.name}` });
      await fileButton.first().waitFor();
      await page.waitForURL(/\/chat\//);
      const chatUrl = page.url();
      await fileButton.first().click();
      await page.getByRole('region', { name: 'Canvas', exact: true }).waitFor();
      await page.getByRole('tab', { name: revenue.name, exact: true }).waitFor();
      assert.equal(page.url(), chatUrl, 'the chat remains open');

      await page.goto(`${server.resolvedUrls.local[0]}${workspace.slug}`);
      await editor.click();
      await editor.pressSequentially('#q');
      await list.waitFor();
      await list.getByRole('option').filter({ hasText: revenue.name }).waitFor();
      await editor.press('Enter');
      await list.waitFor({ state: 'detached' });
      assert.match(await editor.textContent(), /Q3 revenue summary\.pdf/);
      await openChatList(page);
      await page.getByRole('button', { name: 'Discard changes', exact: true }).click();
      await page.waitForURL(new RegExp(`/${workspace.slug}/chat$`));
      await page.getByRole('link', { name: 'New chat', exact: true }).click();
      await page.waitForURL(new RegExp(`/${workspace.slug}$`));
      await editor.waitFor();
      assert.equal(await editor.textContent(), '');
      assert.equal(await page.getByText(/The assistant reads this file from Files/).count(), 0);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      await browser.close();
      await server.close();
    }
  },
);
