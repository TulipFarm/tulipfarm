import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { chromium } from 'playwright';
import { chatCatalog } from './chat-catalog.fixture.ts';
import { credits, membership } from './chat-query.fixture.ts';
import { conversationPages } from '../../api/src/conversation-pages.ts';
import { createWorkspaceFixture } from './workspace.fixture.ts';

type StoredChat = {
  id: string;
  title: string;
  titleRevision: number;
  archived: boolean;
  activityAt: string;
  createdAt: string;
  agentId: string | null;
};

type StoredMessage = {
  id: string;
  sequence: number;
  author: 'human';
  createdAt: string;
  parts: Array<{ type: string; text?: string }>;
  turn: { id: string; generation: number; status: 'queued' };
};

test('starting a new chat from an agent page creates and stays on the chat', { timeout: 90000 }, async () => {
  const port = Number(process.env.AGENT_CHAT_BROWSER_PORT ?? 5789);
  const origin = `http://127.0.0.1:${port}`;
  const server = spawn(
    process.execPath,
    ['test/serve-built-app.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: new URL('..', import.meta.url),
      stdio: 'ignore',
    },
  );
  let browser;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        if ((await fetch(origin)).ok) break;
      } catch {}
      assert.ok(attempt < 200 && server.exitCode === null);
      await setTimeout(100);
    }
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    page.setDefaultNavigationTimeout(60000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));

    const { workspace, session } = createWorkspaceFixture({ slug: 'acme', name: 'Acme' });
    const agentId = randomUUID();
    const activationId = randomUUID();
    const chats: StoredChat[] = [];
    const messages = new Map<string, StoredMessage[]>();
    const sentModes: (string | undefined)[] = [];
    const createdBodies: Array<{ id: string; agentId?: string | null }> = [];

    const agentDetail = {
      id: agentId,
      name: 'Growth helper',
      owningTeamId: null,
      savedRevision: 'a'.repeat(40),
      definitionRevision: 'b'.repeat(64),
      definition: {
        name: 'Growth helper',
        instructions: 'Help with growth tasks.',
        tools: ['schema.inspect'],
      },
      capabilities: ['read', 'edit', 'invoke', 'delete', 'manage'],
      admin: true,
      activations: [{ id: activationId, revision: 'b'.repeat(64), scope: [] }],
    };

    const policy = {
      version: 1,
      owningTeamId: null,
      grants: [],
      personGrants: [{ membershipId: membership.membershipId, permissions: ['manage', 'invoke', 'read'] }],
      enrollment: [],
      enabled: true,
      limits: [],
    };

    await page.route('**/v1/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      const method = request.method();

      if (path === '/v1/auth/get-session') return route.fulfill({ json: session });
      if (path === '/v1/workspaces') return route.fulfill({ json: [workspace] });
      if (path === `/v1/workspaces/${workspace.slug}`) return route.fulfill({ json: workspace });
      if (path.endsWith('/governance/me')) return route.fulfill({ json: membership });
      if (path.endsWith('/credits')) return route.fulfill({ json: credits });
      if (path.endsWith('/model-catalog')) return route.fulfill({ json: chatCatalog });
      if (path.endsWith('/system-package-installations'))
        return route.fulfill({ json: { installations: [], nextCursor: null } });
      if (path.endsWith('/projects')) return route.fulfill({ json: { projects: [] } });
      if (path.endsWith('/skills')) return route.fulfill({ json: { workspace: [], nextCursor: null } });
      if (path.endsWith('/agents/recent')) return route.fulfill({ json: [] });
      if (path.endsWith('/agents/authoring-context'))
        return route.fulfill({ json: { currentSoulRevision: 'a'.repeat(40), teams: [], admin: true } });
      if (path.endsWith(`/agents/${agentId}/policy`)) return route.fulfill({ json: policy });
      if (path.endsWith(`/agents/${agentId}`)) return route.fulfill({ json: agentDetail });
      if (path.endsWith('/events')) return route.fulfill({ status: 503, json: { error: 'unavailable' } });

      if (path.includes('/conversations')) {
        const suffix = path.split('/conversations')[1] ?? '';
        const id = suffix.split('/')[1] ?? '';
        const chat = chats.find(item => item.id === id);

        const listPage = (archived: boolean, query: string, cursor?: string | null) => {
          const filtered = chats.filter(
            item => item.archived === archived && item.title.toLowerCase().includes(query.toLowerCase()),
          );
          const start = Number(cursor ?? 0);
          return {
            chats: filtered.slice(start, start + 50),
            nextCursor: filtered.length > start + 50 ? String(start + 50) : null,
          };
        };

        const historyPage = (before: number | null) => {
          const older = (messages.get(id) ?? []).filter(message => message.sequence < (before ?? Infinity));
          return {
            messages: older.slice(-50),
            nextBefore: older.length > 50 ? older.at(-50)!.sequence : null,
            hasGitHubProposals: false,
          };
        };

        if (method === 'POST' && suffix === '/pages') {
          const body = request.postDataJSON();
          const result = await conversationPages(
            body.count,
            body.cursor,
            body.known,
            async cursor => listPage(body.archived, body.query, cursor),
            item => item.nextCursor,
          );
          return route.fulfill({ json: result });
        }
        if (method === 'GET' && !suffix) {
          return route.fulfill({
            json: listPage(
              url.searchParams.get('archived') === 'true',
              url.searchParams.get('query') ?? '',
              url.searchParams.get('cursor'),
            ),
          });
        }
        if (method === 'POST' && suffix === `/${id}/messages/pages`) {
          if (!chat) return route.fulfill({ status: 404, json: { error: 'conversation-not-found' } });
          const body = request.postDataJSON();
          return route.fulfill({
            json: {
              chat,
              ...(await conversationPages(
                body.count,
                body.before,
                body.known,
                async before => historyPage(before),
                item => item.nextBefore,
              )),
            },
          });
        }
        if (method === 'GET') {
          if (!chat) return route.fulfill({ status: 404, json: { error: 'conversation-not-found' } });
          if (suffix.endsWith('/messages')) {
            return route.fulfill({
              json: historyPage(url.searchParams.has('before') ? Number(url.searchParams.get('before')) : null),
            });
          }
          return route.fulfill({ json: chat });
        }
        if (method === 'PUT' && !suffix.includes('/messages/')) {
          const body = request.postDataJSON();
          await setTimeout(150);
          createdBodies.push({ id, agentId: body.agentId ?? null });
          if (!chat) {
            chats.unshift({
              id,
              title: 'New chat',
              titleRevision: 0,
              archived: false,
              activityAt: new Date().toISOString(),
              createdAt: new Date().toISOString(),
              agentId: body.agentId ?? null,
            });
            messages.set(id, []);
          }
          return route.fulfill({ json: { id } });
        }
        if (method === 'PUT' && suffix.includes('/messages/')) {
          if (!chat) return route.fulfill({ status: 404, json: { error: 'conversation-not-found' } });
          const body = request.postDataJSON();
          sentModes.push(body.mode);
          const history = messages.get(id)!;
          const messageId = suffix.split('/').at(-1)!;
          const message: StoredMessage = {
            id: messageId,
            sequence: history.length + 1,
            author: 'human',
            createdAt: new Date().toISOString(),
            parts: body.parts,
            turn: { id: randomUUID(), generation: 0, status: 'queued' },
          };
          history.push(message);
          if (history.length === 1) {
            chat.title = body.parts[0].text ?? 'New chat';
            chat.titleRevision++;
          }
          return route.fulfill({
            json: { messageId: message.id, turnId: message.turn.id, sequence: message.sequence },
          });
        }
      }

      return route.fulfill({ status: 404, json: { error: 'not-found' } });
    });

    await page.goto(`${origin}/${workspace.slug}/agents/${agentId}`);
    const composer = page.getByLabel('Message', { exact: true });
    await composer.waitFor();
    await composer.pressSequentially('/plan');
    await page.getByRole('option', { name: /^Plan/ }).click();
    await page.locator('[data-mode="plan"]').waitFor();
    await composer.fill('Draft a weekly star growth update');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();

    await page.waitForURL(new RegExp(`/${workspace.slug}/agents/${agentId}/chats/[0-9a-f-]+$`));
    await page.getByRole('button', { name: 'Stop reply' }).waitFor();
    await page
      .getByRole('list', { name: 'Messages' })
      .getByText('Draft a weekly star growth update', { exact: true })
      .waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Personal chats unavailable' }).count(), 0);
    assert.equal(createdBodies.length, 1);
    assert.equal(createdBodies[0]?.agentId, agentId);
    assert.deepEqual(sentModes, ['plan']);
    const firstChatId = createdBodies[0]!.id;
    const thinkingAgent = page.locator(`[data-slot="reply-progress"] [data-agent-id="${agentId}"]`);
    await thinkingAgent.waitFor();
    if (process.env.AGENT_CHAT_SCREENSHOTS)
      await page.screenshot({ path: `${process.env.AGENT_CHAT_SCREENSHOTS}/agent-thinking.png` });

    await page.goto(`${origin}/${workspace.slug}/chat/${firstChatId}`);
    await thinkingAgent.waitFor();

    await page.goto(`${origin}/${workspace.slug}/agents/${agentId}`);
    await page
      .getByRole('list', { name: 'Messages' })
      .getByText('Draft a weekly star growth update', { exact: true })
      .waitFor();
    assert.equal(createdBodies.length, 1);
    assert.equal(createdBodies[0]?.id, firstChatId);
    await page.getByRole('button', { name: 'Recent chats', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Draft a weekly star growth update', exact: true }).click();
    await page.waitForURL(`${origin}/${workspace.slug}/agents/${agentId}/chats/${firstChatId}`);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server.kill('SIGTERM');
  }
});
