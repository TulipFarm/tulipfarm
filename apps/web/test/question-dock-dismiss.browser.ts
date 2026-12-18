import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { layoutFromReply, replyRenderInputSchema } from '@tulipfarm/conversations/layout-contracts';
import { chatCatalog } from './chat-catalog.fixture.ts';
import { createWorkspaceFixture } from './workspace.fixture.ts';

const port = Number(process.env.QUESTION_DOCK_DISMISS_BROWSER_PORT ?? 5246);
const origin = `http://127.0.0.1:${port}`;
const chatId = '44444444-4444-4444-8444-444444444444';
const formId = '00000000-0000-4000-8000-000000000002';
const { workspace, session } = createWorkspaceFixture({ slug: 'dock-dismiss', name: 'Dock dismiss' });
const checked = layoutFromReply(
  replyRenderInputSchema.parse({
    placement: 'chat',
    title: 'Report a GitHub bug',
    summary: 'Fill in the bug details.',
    messages: [
      { version: '1.0', createSurface: { surfaceId: 'form', catalogId: 'other/catalog' } },
      {
        version: '1.0',
        updateComponents: {
          surfaceId: 'form',
          components: [
            { id: 'root', component: 'Column', children: ['summary', 'send'] },
            { id: 'summary', component: 'TextField', label: 'Bug summary', value: { '@path': '/summary' } },
            {
              id: 'send',
              component: 'Button',
              label: 'Create issue',
              action: {
                event: { name: 'create_issue', context: { summary: { '@path': '/summary' } }, userMessage: 'Create' },
              },
            },
          ],
        },
      },
    ],
  }),
  formId,
);
assert.ok(checked.ok);
const messages = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    sequence: 1,
    author: 'human',
    createdAt: workspace.createdAt,
    parts: [{ kind: 'text', text: 'Can we raise this bug in GitHub from here?' }],
    turn: { id: '00000000-0000-4000-8000-000000000001', status: 'completed', generation: 0 },
    tools: [],
  },
  {
    id: formId,
    sequence: 2,
    author: 'assistant',
    createdAt: workspace.createdAt,
    parts: [{ kind: 'layout', text: 'Fill in the bug details.', layout: checked.layout }],
    turn: null,
    tools: [],
  },
];

test(
  'a docked layout form can be dismissed while open or minimized and stays dismissed',
  { timeout: 120000 },
  async () => {
    const server = spawn(
      process.execPath,
      ['test/serve-built-app.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
      { cwd: new URL('..', import.meta.url), stdio: 'ignore', detached: true },
    );
    let browser;
    try {
      for (let attempt = 0; ; attempt++) {
        if (
          await fetch(origin).then(
            response => response.ok,
            () => false,
          )
        )
          break;
        assert.ok(attempt < 300 && server.exitCode === null, 'Vite starts');
        await delay(100);
      }
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      page.setDefaultNavigationTimeout(60000);
      const errors = [];
      page.on('pageerror', error => errors.push(String(error)));
      await context.route('**/v1/**', route => {
        const path = new URL(route.request().url()).pathname;
        let json;
        if (path === '/v1/user/visit') json = { firstSession: false };
        else if (path === '/v1/auth/get-session') json = session;
        else if (path === '/v1/workspaces') json = [workspace];
        else if (path === `/v1/workspaces/${workspace.slug}`) json = workspace;
        else if (path.endsWith('/governance/me'))
          json = {
            membershipId: chatId,
            role: 'member',
            teams: [],
            capabilities: { manageGovernance: false, canLeave: true },
          };
        else if (path.endsWith('/model-catalog')) json = chatCatalog;
        else if (path.endsWith('/messages')) json = { messages, nextBefore: null, hasGitHubProposals: false };
        else if (path.endsWith(`/conversations/${chatId}`))
          json = {
            id: chatId,
            title: 'Raise a bug',
            titleRevision: 1,
            archived: false,
            activityAt: workspace.createdAt,
            createdAt: workspace.createdAt,
          };
        else return route.fulfill({ status: 404, json: { error: 'not-found' } });
        return route.fulfill({ json });
      });
      await page.goto(`${origin}/${workspace.slug}/chat/${chatId}`);
      const questionDock = page.locator('[data-slot="question-dock"]');
      const conversation = page.getByRole('region', { name: 'Conversation', exact: true });
      const field = page.getByRole('textbox', { name: 'Bug summary' });

      await questionDock.getByRole('textbox', { name: 'Bug summary' }).waitFor();
      await questionDock.getByRole('button', { name: 'Minimize question', exact: true }).click();
      await questionDock.getByRole('button', { name: 'Expand question', exact: true }).waitFor();
      await questionDock.getByRole('button', { name: 'Dismiss question', exact: true }).click();
      await questionDock.waitFor({ state: 'hidden' });
      await conversation.getByRole('textbox', { name: 'Bug summary' }).waitFor();
      assert.equal(await field.count(), 1, 'the dismissed form remains in the transcript only');

      await page.reload();
      await conversation.getByRole('textbox', { name: 'Bug summary' }).waitFor();
      assert.equal(await questionDock.isHidden(), true, 'dismissal survives a reload');

      await page.evaluate(() => sessionStorage.clear());
      await page.reload();
      await questionDock.getByRole('textbox', { name: 'Bug summary' }).waitFor();
      await questionDock.getByRole('button', { name: 'Dismiss question', exact: true }).click();
      await questionDock.waitFor({ state: 'hidden' });
      await conversation.getByRole('textbox', { name: 'Bug summary' }).waitFor();
      assert.equal(await field.count(), 1);
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      try {
        process.kill(-server.pid);
      } catch {}
    }
  },
);
