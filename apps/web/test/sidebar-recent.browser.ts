import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { taskSummarySchema } from '@tulipfarm/agents/task-contracts';
import { savedAgentSchema } from '@tulipfarm/agents/saved-contracts';
import { workflowSchema } from '@tulipfarm/workflows/contracts';

test(
  'live sidebar reads lazily, links real items and recovers without leaking old access',
  { timeout: 120000 },
  async () => {
    const origin = 'http://127.0.0.1:5776';
    const server = spawn(
      process.execPath,
      ['test/serve-built-app.ts', '--host', '127.0.0.1', '--port', '5776', '--strictPort'],
      {
        cwd: new URL('..', import.meta.url),
        stdio: 'ignore',
      },
    );
    let browser;
    try {
      for (
        let attempt = 0;
        !(await fetch(origin).then(
          response => response.ok,
          () => false,
        ));
        attempt++
      ) {
        assert.ok(attempt < 150 && server.exitCode === null, 'server starts');
        await delay(100);
      }
      browser = await chromium.launch();
      const page = await browser.newPage({ viewport: { width: 1440, height: 1200 }, reducedMotion: 'reduce' });
      const id = randomUUID(),
        slug = 'recent-sidebar',
        now = '2026-10-11T00:00:00Z';
      const workspace = {
        id,
        slug,
        name: 'Recent sidebar',
        status: 'ready',
        createdAt: now,
        soulCommit: 'a'.repeat(40),
      };
      const projectId = randomUUID();
      const agentId = randomUUID();
      const taskId = randomUUID();
      const workflowId = randomUUID();
      const projects = [
        {
          id: projectId,
          name: 'Operations',
          instructions: '',
          archived: false,
          revision: 1,
          manager: true,
        },
      ];
      const chats = [
        { id: randomUUID(), name: 'Launch checklist', projectId, agentId: null },
        { id: randomUUID(), name: 'Weekly digest', projectId: null, agentId: null },
        { id: randomUUID(), name: 'Order triage', projectId: null, agentId },
      ];
      const agents = [
        savedAgentSchema.parse({
          id: agentId,
          name: 'Order assistant',
          owningTeamId: id,
          savedRevision: 'a'.repeat(40),
          definitionRevision: 'b'.repeat(64),
        }),
      ];
      const tasks = [
        taskSummarySchema.parse({
          id: taskId,
          agentId,
          agentLifecycle: 'active',
          activationId: randomUUID(),
          definitionRevision: 'b'.repeat(64),
          parentTaskId: null,
          delegationDepth: 0,
          generation: 0,
          status: 'pending',
          skills: [],
          scope: [],
          limits: { toolCalls: 100, activeMilliseconds: 300000, credits: 100 },
          flowId: randomUUID(),
          activeMilliseconds: '1000',
          toolCalls: 0,
          createdAt: now,
          cost: { chargedCreditUnits: '0', heldCreditUnits: '0' },
        }),
      ];
      const workflows = [
        workflowSchema.parse({
          id: workflowId,
          revision: randomUUID(),
          activeRevision: null,
          enabled: true,
          generation: 1,
          nextRunAt: now,
          activeTriggers: null,
          definition: {
            version: 1,
            name: 'Nightly sync',
            triggers: [],
            steps: [{ id: 'review', kind: 'human', prompt: 'Approve?', timeoutSeconds: 86400 }],
          },
          archivedAt: null,
          updatedAt: now,
          createdAt: now,
        }),
      ];
      const pinned = new Set();
      const counts = {},
        status = {},
        errors = [];
      page.on('pageerror', error => errors.push(String(error)));
      await page.route('**/v1/**', async route => {
        const request = route.request(),
          url = new URL(request.url()),
          path = url.pathname;
        const send = (body, code = 200) =>
          route.fulfill({ status: code, contentType: 'application/json', body: JSON.stringify(body) });
        if (path === '/v1/auth/get-session')
          return send({
            session: { id: 'recent-test', userId: 'recent-test' },
            user: { id: 'recent-test', name: 'Local test', email: 'test@example.test' },
          });
        if (path === '/v1/user/visit') return send({ firstSession: false });
        if (path === '/v1/workspaces') return send([workspace]);
        if (path === `/v1/workspaces/${slug}`) return send(workspace);
        if (path.endsWith('/governance/me'))
          return send({
            membershipId: id,
            role: 'admin',
            teams: [],
            capabilities: { manageGovernance: true, canLeave: false },
          });
        if (path.endsWith('/credits'))
          return send({ available: 555, granted: 600, used: 45, held: 0, days: [], breakdown: [], series: [] });
        const base = `/v1/workspaces/${id}/`;
        const chat = item => ({
          id: item.id,
          title: item.name,
          titleRevision: 1,
          archived: false,
          pinned: pinned.has(item.id),
          projectId: item.projectId,
          agentId: item.agentId,
          activityAt: now,
          createdAt: now,
        });
        if (request.method() === 'PATCH' && path.startsWith(`${base}conversations/`)) {
          const body = request.postDataJSON();
          pinned[body.pinned ? 'add' : 'delete'](path.split('/').at(-1));
          return send({ pinned: body.pinned });
        }
        if (path === `${base}projects`) {
          counts.projects = (counts.projects ?? 0) + 1;
          if (status.projects) return send({ error: 'unavailable' }, status.projects);
          return send(projects);
        }
        if (path === `${base}conversations`) {
          counts.conversations = (counts.conversations ?? 0) + 1;
          if (status.conversations) return send({ error: 'unavailable' }, status.conversations);
          return send({ chats: chats.map(chat), nextCursor: null });
        }
        if (path === `${base}agents`) {
          counts.agents = (counts.agents ?? 0) + 1;
          return send({ agents, nextCursor: null });
        }
        if (path === `${base}agent-tasks`) {
          counts.tasks = (counts.tasks ?? 0) + 1;
          return send({ tasks, nextCursor: null });
        }
        if (path === `${base}workflows`) {
          counts.workflows = (counts.workflows ?? 0) + 1;
          return send(workflows);
        }
        if (path.startsWith(`${base}conversations/`)) {
          const chatId = path.slice(`${base}conversations/`.length).split('/')[0];
          const found = chats.find(item => item.id === chatId);
          if (found && path.endsWith('/messages')) return send({ messages: [], nextBefore: null });
          if (found && path === `${base}conversations/${chatId}`) return send(chat(found));
        }
        return send({ error: 'not-found' }, 404);
      });

      await page.goto(`${origin}/${slug}/integrations`);
      const nav = page.locator('[data-sprout-sidebar]');
      await nav.getByRole('link', { name: 'Launch checklist' }).waitFor();
      await nav.getByRole('link', { name: 'Weekly digest' }).waitFor();
      await nav.getByRole('link', { name: 'Order triage' }).waitFor();

      assert.equal(counts.tasks ?? 0, 0, 'Agent runs are not fetched while toggled off');
      assert.equal(counts.workflows ?? 0, 0, 'Workflow runs are not fetched while toggled off');

      await nav.getByRole('button', { name: 'View and filter options', exact: true }).click();
      await page.getByRole('menuitemcheckbox', { name: 'Agent runs' }).click();
      await nav.getByRole('link', { name: /Order assistant/ }).waitFor();
      assert.equal(counts.tasks, 1, 'toggling Agent runs on fetches tasks lazily');

      await page.getByRole('menuitemcheckbox', { name: 'Workflow runs' }).click();
      await nav.getByRole('link', { name: /Nightly sync/ }).waitFor();
      assert.equal(counts.workflows, 1, 'toggling Workflow runs on fetches workflows lazily');
      await page.keyboard.press('Escape');

      const targetChat = chats[1];
      const targetLink = nav.getByRole('link', { name: targetChat.name });
      await targetLink.hover();
      await nav.getByRole('button', { name: `Pin ${targetChat.name}`, exact: true }).click();
      await targetLink.hover();
      await nav.getByRole('button', { name: `Unpin ${targetChat.name}`, exact: true }).waitFor();
      await targetLink.click();
      await page.waitForURL(`${origin}/${slug}/chat/${targetChat.id}`);
      assert.equal(await targetLink.getAttribute('aria-current'), 'page');

      status.conversations = 503;
      await page.reload();
      await nav.getByRole('alert').waitFor();
      delete status.conversations;
      await nav.getByRole('button', { name: 'Retry', exact: true }).click();
      await nav.getByRole('link', { name: 'Launch checklist' }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      server.kill('SIGTERM');
    }
  },
);
