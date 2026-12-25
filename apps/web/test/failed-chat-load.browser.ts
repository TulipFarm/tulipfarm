import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createBuiltAppServer as createServer } from './built-app.fixture.ts';
import { chatCatalog } from './chat-catalog.fixture.ts';
import { credits, governance, membership } from './chat-query.fixture.ts';
import { createWorkspaceFixture, serveWorkspaceShellEvent, workspaceShellReads } from './workspace.fixture.ts';

test('opening a new chat by its link shows the load error, not an empty new chat', { timeout: 120000 }, async () => {
  const { workspace, session } = createWorkspaceFixture();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString();
  const createdAt = new Date().toISOString();
  const base = `/v1/workspaces/${workspace.id}`;
  const server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { host: '127.0.0.1', port: 0, hmr: false },
  });
  await server.listen();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(20000);
    const reads = new Map([
      ...workspaceShellReads(workspace.id),
      ['/v1/auth/get-session', { ...session, session: { ...session.session, expiresAt } }],
      ['/v1/user/visit', { firstSession: false }],
      ['/v1/workspaces', [workspace]],
      [`/v1/workspaces/${workspace.slug}`, workspace],
      [`${base}/governance`, governance],
      [`${base}/governance/me`, membership],
      [`${base}/credits`, credits],
      [`${base}/model-catalog`, chatCatalog],
      [`${base}/projects`, []],
      [`${base}/google-workspace`, { status: 'disconnected' }],
      ['/v1/google-workspace/availability', { configured: false }],
      [`${base}/google-workspace/accounts`, { accounts: [] }],
      [`${base}/google-workspace/operations/proposals`, { proposals: [], nextCursor: null }],
      [`${base}/conversations`, { chats: [], nextCursor: null }],
    ]);
    let historyReads = 0;
    await page.route('**/v1/**', async route => {
      if (await serveWorkspaceShellEvent(route, workspace)) return;
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const conversation = path.startsWith(`${base}/conversations/`) ? path.split('/').slice(5) : [];
      if (request.method() === 'PUT' && conversation.length === 1)
        return route.fulfill({ json: { id: conversation[0] } });
      if (request.method() === 'GET' && conversation.length === 1)
        return route.fulfill({
          json: {
            id: conversation[0],
            title: 'Plan the launch',
            titleRevision: 1,
            titleManual: false,
            archived: false,
            pinned: false,
            isClosed: false,
            activityAt: createdAt,
            createdAt,
            projectId: null,
            agentId: null,
          },
        });
      if (request.method() === 'PUT' && conversation[1] === 'messages')
        return route.fulfill({ json: { messageId: conversation[2], turnId: crypto.randomUUID(), sequence: 1 } });
      if (request.method() === 'GET' && conversation[1] === 'messages') {
        historyReads++;
        return route.fulfill({ status: 500, json: { error: 'conversation-operation-failed' } });
      }
      const json = reads.get(path);
      return json === undefined
        ? route.fulfill({ status: 404, json: { error: 'not-found' } })
        : route.fulfill({ json });
    });
    await page.goto(`${server.resolvedUrls.local[0]}${workspace.slug}`);
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.click();
    await message.pressSequentially('Plan the launch');
    await page.getByRole('button', { name: 'Send message' }).click();
    await page.waitForURL(/\/chat\/[\w-]{36}$/);
    await page.waitForTimeout(4000);
    assert.ok(historyReads > 0, 'the sent chat is read back');

    await page.reload();
    await page.getByText('Could not load chats').waitFor();
    await page.getByRole('button', { name: 'Retry loading chats' }).waitFor();
  } finally {
    await browser.close();
    await server.close();
  }
});
