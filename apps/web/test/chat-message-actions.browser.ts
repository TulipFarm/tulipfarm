import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBuiltAppServer as createServer } from './built-app.fixture.ts';
import { chromium } from 'playwright';
import { createWorkspaceFixture } from './workspace.fixture.ts';
import { chatCatalog } from './chat-catalog.fixture.ts';
import { membership, credits, governance } from './chat-query.fixture.ts';

test(
  'messages sit close together in the agent color, and a hover menu beside each one copies or rates it',
  { timeout: 120000 },
  async () => {
    const { workspace, session } = createWorkspaceFixture();
    const server = await createServer({
      root: fileURLToPath(new URL('..', import.meta.url)),
      server: { host: '127.0.0.1', port: 0 },
    });
    await server.listen();
    const browser = await chromium.launch();
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      reducedMotion: 'reduce',
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.setDefaultNavigationTimeout(60000);
    const shots = process.env.MESSAGE_ACTIONS_SCREENSHOTS;
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const chatId = '11111111-1111-4111-8111-111111111111';
    const chat = {
      id: chatId,
      title: 'Docs link',
      titleRevision: 1,
      titleManual: false,
      archived: false,
      activityAt: '2026-10-06T10:00:00.000000Z',
      createdAt: '2026-10-06T10:00:00.000000Z',
      projectId: null,
      agentId: null,
    };
    const turn = (status, digit = '8') => ({
      id: `${digit.repeat(8)}-8888-4888-8888-888888888888`,
      status,
      generation: 0,
    });
    const history = [
      {
        id: '22222222-2222-4222-8222-222222222222',
        sequence: 1,
        author: 'human',
        createdAt: '2026-10-06T10:00:00.000Z',
        parts: [{ kind: 'text', text: 'Where is the guide?' }],
        turn: turn('completed'),
        tools: [],
        calendarResults: [],
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        sequence: 2,
        author: 'assistant',
        createdAt: '2026-10-06T10:00:05.000Z',
        parts: [
          {
            kind: 'text',
            text: 'Read **the guide**: [https://example.com/guide](https://example.com/guide) and [the API](https://example.com/api).',
          },
        ],
        turn: null,
        tools: [],
        calendarResults: [],
      },
      {
        id: '44444444-4444-4444-8444-444444444444',
        sequence: 3,
        author: 'human',
        createdAt: '2026-10-07T10:00:00.000Z',
        parts: [{ kind: 'text', text: 'First follow-up' }],
        turn: turn('completed', '7'),
        tools: [],
        calendarResults: [],
      },
      {
        id: '55555555-5555-4555-8555-555555555555',
        sequence: 4,
        author: 'human',
        createdAt: '2026-10-07T10:01:00.000Z',
        parts: [{ kind: 'text', text: 'Second follow-up' }],
        turn: turn('completed', '6'),
        tools: [],
        calendarResults: [],
      },
    ];
    let ratings = [];
    let ratingFails = false;
    let lesson = null;
    let undoStatus = 503;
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
        if (path === `/v1/workspaces/${workspace.slug}/last-used` && method === 'PUT')
          return route.fulfill({ status: 204 });
        if (path.endsWith('/governance/me')) return route.fulfill({ json: membership });
        if (path.endsWith('/governance')) return route.fulfill({ json: governance });
        if (path.endsWith('/integrations')) return route.fulfill({ json: { integrations: [] } });
        if (path.endsWith('/credits')) return route.fulfill({ json: credits });
        if (path.endsWith('/model-catalog')) return route.fulfill({ json: chatCatalog });
        if (path.endsWith('/google-workspace/availability')) return route.fulfill({ json: { configured: false } });
        if (path.endsWith('/google-workspace')) return route.fulfill({ json: { status: 'disconnected' } });
        if (path.endsWith('/slack/status'))
          return route.fulfill({
            json: { state: 'disconnected', teamId: null, canManage: false, linked: false, scopes: [] },
          });
        if (path.endsWith('/github/accounts')) return route.fulfill({ json: { configured: true, accounts: [] } });
        if (path.endsWith('/atlassian/accounts'))
          return route.fulfill({
            json: {
              accounts: [],
              providers: [
                { protocol: 'atlassian-rest', configured: true },
                { protocol: 'trello', configured: true },
              ],
            },
          });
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
        if (path.endsWith('/recommendations/events'))
          return route.fulfill({ status: 503, json: { error: 'recommendations-unavailable' } });
        if (path.endsWith('/projects')) return route.fulfill({ json: [] });
        if (path.endsWith('/google-workspace/operations/proposals'))
          return route.fulfill({ json: { proposals: [], nextCursor: null } });
        if (path.endsWith('/workspace-mcp/capabilities'))
          return route.fulfill({ status: 404, json: { error: 'not-found' } });
        if (path.endsWith('/secrets/capabilities')) return route.fulfill({ json: { enabled: false } });
        if (path.endsWith('/candidates')) return route.fulfill({ json: [] });
        if (path === `/v1/workspaces/${workspace.id}/skills`)
          return route.fulfill({ json: { workspace: [], nextCursor: null } });
        if (path.endsWith('/conversations') && method === 'GET')
          return route.fulfill({ json: { chats: [chat], nextCursor: null } });
        if (path.endsWith('/agents/recent')) return route.fulfill({ json: [] });
        if (path.endsWith('/agents')) return route.fulfill({ json: { agents: [], nextCursor: null } });
        if (path.endsWith('/workflows')) return route.fulfill({ json: [] });
        if (path.endsWith('/conversations/pinned')) return route.fulfill({ json: { chats: [] } });
        if (path.endsWith('/selection'))
          return route.fulfill({ json: { accountId: null, generation: null, version: 0 } });
        if (path.endsWith('/system-package-installations'))
          return route.fulfill({ json: { installations: [], nextCursor: null } });
        const conversation = /\/conversations\/([\w-]+)(\/.*)?$/.exec(path);
        if (conversation) {
          const [, , rest = ''] = conversation;
          if (method === 'GET' && rest === '/messages')
            return route.fulfill({ json: { messages: history, nextBefore: null, hasGitHubProposals: false } });
          if (method === 'GET' && rest === '/ratings') return route.fulfill({ json: { ratings } });
          if (method === 'PUT' && rest === `/messages/${history[1].id}/rating`) {
            if (ratingFails) return route.fulfill({ status: 503, json: { error: 'workspace-unavailable' } });
            const { rating } = request.postDataJSON();
            ratings = rating ? [{ messageId: history[1].id, rating, lesson }] : [];
            return route.fulfill({ json: { rating } });
          }
          if (method === 'DELETE' && rest === `/messages/${history[1].id}/lesson`) {
            if (undoStatus !== 200)
              return route.fulfill({
                status: undoStatus,
                json: { error: undoStatus === 409 ? 'lesson-changed' : 'memory-unavailable' },
              });
            ratings = [{ ...ratings[0], lesson: { status: 'undone', summary: null } }];
            return route.fulfill({ json: { undone: true } });
          }
          if (method === 'GET' && !rest) return route.fulfill({ json: chat });
          if (method === 'GET') return route.fulfill({ json: [] });
        }
        if (path === '/v1/feature-flags') return route.fulfill({ json: {} });
        if (path.endsWith('/inbox')) return route.fulfill({ json: { items: [], open: 0 } });
        throw new Error(`Unexpected API request ${method} ${path}`);
      });

      await page.goto(`${server.resolvedUrls.local[0]}${workspace.slug}/chat/${chatId}`);
      const messages = page.getByRole('list', { name: 'Messages' });
      await messages.getByText('Where is the guide?').waitFor({ timeout: 60000 });
      const bubble = text => messages.locator('[data-slot=message-bubble]').filter({ hasText: text });
      await bubble('Read').locator('strong').waitFor();
      const userMenu = page.getByRole('button', { name: 'Message options' }).first();
      const replyMenu = page.getByRole('button', { name: 'Response options' });
      const opacity = locator =>
        locator.evaluate(element => Number(getComputedStyle(element.closest('.chat-message-menu')).opacity));
      const gap = async (above, below) => {
        const [top, bottom] = [await bubble(above).boundingBox(), await bubble(below).boundingBox()];
        return Math.round(bottom.y - top.y - top.height);
      };
      const fill = () =>
        bubble('Where is the guide?').evaluate(element => {
          const style = getComputedStyle(element);
          return { background: style.backgroundColor, color: style.color };
        });
      assert.equal(await opacity(userMenu), 0, 'the user menu is hidden before hover');
      assert.equal(await opacity(replyMenu), 0, 'the reply menu is hidden before hover');
      assert.equal(await gap('Where is the guide?', 'Read'), 12, 'a reply sits close under its question');
      assert.equal(await gap('First follow-up', 'Second follow-up'), 4, 'messages from one sender sit together');
      assert.deepEqual(await fill(), { background: 'rgb(196, 58, 116)', color: 'rgb(255, 255, 255)' });
      const times = messages.locator('time');
      assert.equal(await times.count(), 2, 'a time appears once for each run of messages');
      assert.equal(await times.first().getAttribute('datetime'), history[0].createdAt);
      if (shots) await page.screenshot({ path: `${shots}/message-actions-idle.png` });

      await bubble('Where is the guide?').hover();
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.chat-message-menu')).opacity === '1');
      const [trigger, own] = [await userMenu.boundingBox(), await bubble('Where is the guide?').boundingBox()];
      assert.ok(trigger.x + trigger.width <= own.x && own.x - trigger.x < 40, 'the menu sits beside the message');
      assert.ok(trigger.y >= own.y && trigger.y + trigger.height <= own.y + own.height, 'the menu adds no height');
      await userMenu.click();
      const fullDate = await page.evaluate(
        createdAt => new Date(createdAt).toLocaleString([], { dateStyle: 'full', timeStyle: 'short' }),
        history[0].createdAt,
      );
      await page.getByRole('menu').getByText(fullDate, { exact: true }).waitFor();
      assert.deepEqual(
        await page
          .getByRole('menu')
          .innerText()
          .then(text => text.split('\n').filter(Boolean)),
        [fullDate, 'Copy'],
      );
      if (shots) await page.screenshot({ path: `${shots}/message-actions-user-menu.png` });
      await page.getByRole('menuitem', { name: 'Copy', exact: true }).click();
      await page.getByRole('status').filter({ hasText: 'Message copied.' }).waitFor({ state: 'attached' });
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'Where is the guide?');

      await bubble('Read').hover();
      await replyMenu.click();
      await page.getByRole('menuitem', { name: 'Copy', exact: true }).click();
      await page.getByRole('status').filter({ hasText: 'Response copied.' }).waitFor({ state: 'attached' });
      if (shots) await page.screenshot({ path: `${shots}/message-actions-assistant-hover.png` });
      assert.equal(
        await page.evaluate(() => navigator.clipboard.readText()),
        'Read **the guide**: https://example.com/guide and the API (https://example.com/api).',
      );
      const html = await page.evaluate(async () => {
        const [item] = await navigator.clipboard.read();
        return (await item.getType('text/html')).text();
      });
      assert.match(html, /<strong>the guide<\/strong>/);
      assert.match(html, /href="https:\/\/example\.com\/api"/);

      const choice = name => page.getByRole('menuitemcheckbox', { name, exact: true });
      const choose = async name => {
        await bubble('Read').hover();
        await replyMenu.click();
        await choice(name).and(page.locator(':not([data-disabled])')).click();
        await page.getByRole('menu').waitFor({ state: 'hidden' });
      };
      const checked = async () => {
        await bubble('Read').hover();
        await replyMenu.click();
        await choice('Good response').and(page.locator(':not([data-disabled])')).waitFor();
        const found = [];
        for (const name of ['Good response', 'Bad response'])
          if ((await choice(name).getAttribute('aria-checked')) === 'true') found.push(name);
        if (shots) await page.screenshot({ path: `${shots}/message-actions-rating-${found.length}.png` });
        await page.keyboard.press('Escape');
        await page.getByRole('menu').waitFor({ state: 'hidden' });
        return found;
      };
      await choose('Good response');
      assert.deepEqual(await checked(), ['Good response']);
      await page.reload();
      await bubble('Read').waitFor({ timeout: 60000 });
      assert.deepEqual(await checked(), ['Good response'], 'a rating stays after a reload');
      await choose('Bad response');
      assert.deepEqual(await checked(), ['Bad response']);
      await choose('Bad response');
      assert.deepEqual(await checked(), [], 'choosing the same rating again removes it');

      lesson = { status: 'pending', summary: null };
      await choose('Bad response');
      await messages.getByText('Learning…').waitFor();
      ratings = [{ ...ratings[0], lesson: { status: 'failed', summary: null } }];
      await messages.getByText("Couldn't learn from this rating.").waitFor();
      lesson = { status: 'learned', summary: 'no political poems' };
      await messages.getByRole('button', { name: 'Try again' }).click();
      const learned = messages.getByText('Learned: no political poems');
      await learned.waitFor();
      if (shots) await page.screenshot({ path: `${shots}/message-actions-learned.png` });
      const undo = messages.getByRole('button', { name: 'Undo' });
      await undo.click();
      await page.getByRole('alert').filter({ hasText: "Couldn't undo that." }).waitFor();
      await learned.waitFor();
      undoStatus = 409;
      await undo.click();
      await page.getByRole('alert').filter({ hasText: 'That memory has changed since.' }).waitFor();
      undoStatus = 200;
      await undo.click();
      await learned.waitFor({ state: 'detached' });
      assert.deepEqual(await checked(), ['Bad response'], 'undo keeps the rating');
      await choose('Bad response');

      ratingFails = true;
      await choose('Good response');
      await page.getByRole('alert').filter({ hasText: "Couldn't save your rating." }).waitFor();
      assert.deepEqual(await checked(), [], 'a failed save is not shown as saved');

      await page.mouse.move(0, 0);
      await replyMenu.focus();
      assert.equal(await opacity(replyMenu), 1, 'keyboard focus reveals the menu');
      await page.evaluate(() => {
        navigator.clipboard.write = () => Promise.reject(new Error('blocked'));
      });
      await replyMenu.press('Enter');
      await page.getByRole('menuitem', { name: 'Copy', exact: true }).press('Enter');
      await page.getByRole('alert').filter({ hasText: "Couldn't copy." }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
      await browser.close();
      await server.close();
    }
  },
);
