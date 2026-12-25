import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { taskFields } from '@tulipfarm/tables/tasks-table';
import { controlCommandSchema } from '@tulipfarm/workspaces/operation-controls';
import { chromium } from 'playwright';
import { agentBuilderFixture } from './agent-builder.fixture.ts';
import { startBuiltApp } from './built-app.fixture.ts';
import { chatCatalog } from './chat-catalog.fixture.ts';
import { credits, governance, membership } from './chat-query.fixture.ts';
import { createWorkspaceFixture, serveWorkspaceShellEvent, workspaceShellReads } from './workspace.fixture.ts';
import { shellRead } from './shell-reads.ts';
import { base, keyOf, rowId, tableId, tasksApi, teammate, until, workspace } from './tasks.fixture.ts';

const server = await startBuiltApp();
const browser = await chromium.launch();
after(async () => {
  await browser.close();
  await server.close();
});

const settings = mode => ({ mode, revision: 1, rule: null, interpretation: null, actions: [], canManage: true });

async function open(mode, routes) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await routes(page);
  await page.route('**/settings/action-review', route => route.fulfill({ json: settings(mode) }));
  return { page, errors, close: () => context.close() };
}

const capture = async (page, name) => {
  if (process.env.AUTO_MODE_SCREENSHOTS)
    await page.screenshot({ path: `${process.env.AUTO_MODE_SCREENSHOTS}/${name}.png` });
};

for (const mode of ['auto', 'ask']) {
  test(`assigning a private task in ${mode} mode`, { timeout: 60000 }, async () => {
    const api = tasksApi();
    const grants = [];
    const sharing = {
      visibility: 'restricted',
      workspaceRole: 'write',
      ownerMembershipId: membership.membershipId,
      isOwner: true,
      grants: [],
    };
    const { page, errors, close } = await open(mode, async page => {
      await api.route(page);
      await page.route(`**${base}/tasks/${keyOf(1)}`, async route => {
        const row = api.rows.get(rowId(1));
        await route.fulfill({
          json: {
            key: keyOf(1),
            number: 1,
            tableId,
            rowId: row.id,
            record: {
              id: row.id,
              token: '88888888-8888-4888-8888-888888888888',
              values: { [taskFields.title]: { kind: 'text', value: row.title }, ...row.values },
            },
            runState: null,
            canEdit: true,
            thread: api.thread,
            attachments: [],
            reminders: { reminders: [], targets: [membership.membershipId], canEdit: true },
            sharing,
          },
        });
      });
      await page.route('**/agents/sharing-candidates', route =>
        route.fulfill({
          json: {
            membershipId: membership.membershipId,
            people: [{ membershipId: teammate.id, userId: 'grace', name: teammate.name, email: 'grace@example.com' }],
            teams: [],
          },
        }),
      );
      await page.route('**/sharing/grant', async route => {
        grants.push(route.request().postDataJSON());
        await route.fulfill({ json: sharing });
      });
    });
    await page.goto(`${server.origin}/${workspace.slug}/tasks/${keyOf(1)}`);
    await page.getByRole('button', { name: /^Assignee/ }).click();
    await page
      .getByRole('option', { name: new RegExp(teammate.name) })
      .or(page.getByRole('menuitemradio', { name: new RegExp(teammate.name) }))
      .first()
      .click();
    const share = page.getByRole('button', { name: /Share & assign/ });
    if (mode === 'ask') {
      await share.waitFor();
      await capture(page, 'assign-ask');
      assert.deepEqual(grants, []);
      await share.click();
    } else {
      await page.getByText(`Shared with ${teammate.name}`, { exact: true }).first().waitFor();
      assert.equal(await share.count(), 0);
      await capture(page, 'assign-auto');
    }
    await until(() => api.writes.some(([kind]) => kind === 'row'), 'the task is assigned');
    assert.deepEqual(grants, [{ membershipId: teammate.id, role: 'write' }]);
    assert.deepEqual(errors, []);
    await close();
  });

  test(`replacing a Slack channel agent from the builder in ${mode} mode`, { timeout: 60000 }, async () => {
    const fixture = agentBuilderFixture();
    const agentId = randomUUID();
    const { page, errors, close } = await open(mode, page =>
      page.route('**/v1/**', route =>
        route.fulfill(fixture.respond(route.request().method(), route.request().url(), route.request().postDataJSON())),
      ),
    );
    await page.goto(`${server.origin}/${fixture.workspace.slug}/agents/new?setupAgentId=${agentId}`);
    fixture.setups.set(agentId, savedSetup(fixture, agentId));
    await page.reload();
    const form = page.getByRole('form').filter({ has: page.getByLabel('Agent name', { exact: true }) });
    await form.getByLabel('Agent name', { exact: true }).waitFor();
    const consent = form.getByRole('checkbox', { name: /Replace the existing agent in Slack channel CPEOPLE/ });
    const create = form.getByRole('button', { name: 'Create agent', exact: true });
    if (mode === 'ask') {
      await consent.waitFor();
      await create.click();
      await form.getByText(/Confirm each existing Slack agent replacement/).waitFor();
      await capture(page, 'slack-ask');
      assert.equal(fixture.publications.size, 0);
      await consent.click();
    } else {
      await consent.waitFor({ state: 'detached' });
      await capture(page, 'slack-auto');
    }
    await create.click();
    await until(() => fixture.publications.size === 1, 'the agent is published');
    const { body } = [...fixture.publications.values()][0];
    assert.equal(body.decision, 'activate');
    assert.deepEqual(body.consent.replaceChannels, ['CPEOPLE']);
    assert.deepEqual(errors, []);
    await close();
  });

  test(`moving a chat to a project in ${mode} mode`, { timeout: 60000 }, async () => {
    const chatId = '11111111-1111-4111-8111-111111111112';
    const project = {
      id: '99999999-9999-4999-8999-999999999992',
      name: 'Spring launch',
      instructions: '',
      revision: 1,
      archived: false,
      manager: true,
    };
    const chat = {
      id: chatId,
      title: 'Label order',
      titleRevision: 1,
      titleManual: false,
      archived: false,
      activityAt: '2026-10-06T10:00:00.000000Z',
      createdAt: '2026-10-06T10:00:00.000000Z',
      projectId: null,
    };
    const moves = [];
    const { page, errors, close } = await open(mode, page =>
      page.route('**/v1/**', async route => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        const method = request.method();
        const json = (value, status = 200) => route.fulfill({ status, json: value });
        if (method !== 'GET' && path.endsWith(`/conversations/${chatId}/move`)) {
          moves.push(request.postDataJSON());
          chat.projectId = project.id;
          return json({ projectId: project.id });
        }
        if (path === '/v1/auth/get-session')
          return json({
            session: { id: 'fixture-session', userId: 'ada' },
            user: { id: 'ada', name: 'Ada', email: 'ada@example.com' },
          });
        if (path === '/v1/workspaces') return json([workspace]);
        if (path === `/v1/workspaces/${workspace.slug}`) return json(workspace);
        if (path.endsWith('/governance/me')) return json(membership);
        if (path.endsWith('/governance')) return json(governance);
        if (path.endsWith('/credits')) return json(credits);
        if (path.endsWith('/model-catalog')) return json(chatCatalog);
        if (path === `${base}/projects`) return json([project]);
        if (path.endsWith('/conversations')) return json({ chats: [chat], nextCursor: null });
        if (path.endsWith(`/conversations/${chatId}/messages`))
          return json({
            messages: [
              {
                id: '22222222-2222-4222-8222-222222222222',
                sequence: 1,
                author: 'human',
                createdAt: '2026-10-06T10:00:00.000Z',
                parts: [{ kind: 'text', text: 'Order new labels' }],
                turn: null,
                tools: [],
                calendarResults: [],
              },
            ],
            nextBefore: null,
            hasGitHubProposals: false,
          });
        if (path.endsWith(`/conversations/${chatId}`)) return json(chat);
        const shell = shellRead(method, path, workspace);
        return shell ? route.fulfill(shell) : json({ error: 'not-found' }, 404);
      }),
    );
    await page.goto(`${server.origin}/${workspace.slug}/chat/${chatId}`);
    await page.getByRole('list', { name: 'Messages' }).getByText('Order new labels').waitFor();
    await page.getByRole('button', { name: 'Chat actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Move to project', exact: true }).click();
    const dialog = page.getByRole('dialog');
    const move = dialog.getByRole('button', { name: 'Move chat', exact: true });
    await dialog.getByRole('combobox').click();
    await page.getByRole('option', { name: project.name }).click();
    const checkbox = dialog.getByRole('checkbox');
    if (mode === 'ask') {
      assert.equal(await move.isDisabled(), true);
      await capture(page, 'move-ask');
      await checkbox.click();
    } else {
      await dialog.getByText(/^Every project member can read the full history of this chat/).waitFor();
      assert.equal(await checkbox.count(), 0);
      await capture(page, 'move-auto');
    }
    await move.click();
    await until(() => moves.length === 1, 'the chat is moved');
    assert.equal(moves[0].projectId, project.id);
    assert.deepEqual(errors, []);
    await close();
  });

  test(`improving agent instructions in ${mode} mode`, { timeout: 60000 }, async () => {
    const fixture = agentBuilderFixture();
    const agentId = randomUUID();
    fixture.setups.set(agentId, savedSetup(fixture, agentId));
    const { page, errors, close } = await open(mode, page =>
      page.route('**/v1/**', route =>
        route.fulfill(fixture.respond(route.request().method(), route.request().url(), route.request().postDataJSON())),
      ),
    );
    await page.goto(`${server.origin}/${fixture.workspace.slug}/agents/new?setupAgentId=${agentId}`);
    const instructions = page.getByRole('textbox', { name: 'Instructions', exact: true });
    const improved = 'Help teammates find handbook policies. Cite the source and ask when information is missing.';
    await until(async () => (await instructions.inputValue()) === 'Answer people questions.', 'the draft is loaded');
    await page.getByRole('button', { name: 'Improve instructions', exact: true }).click();
    const apply = page.getByRole('button', { name: 'Apply suggestion', exact: true });
    if (mode === 'ask') {
      await apply.waitFor();
      await capture(page, 'improve-ask');
      assert.equal(await instructions.inputValue(), 'Answer people questions.');
      await apply.click();
      await until(async () => (await instructions.inputValue()) === improved, 'the suggestion is applied');
    } else {
      await page.getByText('Instructions improved.', { exact: true }).waitFor();
      assert.equal(await instructions.inputValue(), improved);
      assert.equal(await apply.count(), 0);
      await capture(page, 'improve-auto');
      await page.getByRole('button', { name: 'Undo', exact: true }).click();
      await until(
        async () => (await instructions.inputValue()) === 'Answer people questions.',
        'the earlier instructions are back',
      );
      let release;
      const held = new Promise(resolve => (release = resolve));
      const hold = async route => {
        await held;
        await route.fallback();
      };
      await page.route('**/v1/**/improve*', hold);
      await page.getByRole('button', { name: 'Improve instructions', exact: true }).click();
      await page.getByRole('button', { name: 'Cancel request', exact: true }).waitFor();
      await instructions.fill('Answer people questions in Spanish.');
      release();
      await apply.waitFor();
      assert.equal(await instructions.inputValue(), 'Answer people questions in Spanish.', 'Newer typing is kept');
      await capture(page, 'improve-auto-typed');
    }
    assert.deepEqual(errors, []);
    await close();
  });

  for (const overlap of [false, true])
    test(
      `activating an operation ${overlap ? 'that replaces rules ' : ''}in ${mode} mode`,
      { timeout: 60000 },
      async () => {
        const { workspace, session } = createWorkspaceFixture({ slug: 'acme' });
        const id = randomUUID();
        const fields = [
          { id: 'name', name: 'Name', kind: 'text' },
          { id: 'size', name: 'Team size', kind: 'numeric' },
        ];
        const definition = {
          kind: 'leads',
          title: 'Qualify new leads',
          metric: 'Team size',
          threshold: 20,
          action: 'Draft a reply',
        };
        const sample = { record: 'Harbor Bakery', outcome: 'Draft a reply', explanation: 'Team size is 24.' };
        const controls = {
          generation: 1,
          published: 0,
          state: 'draft',
          projectId: null,
          shared: false,
          policy: null,
          projects: [],
          sources: [{ id: 'leads', name: 'Leads', packageName: null, fields }],
          destinations: [{ id: workspace.id, name: 'Ada', kind: 'member' }],
        };
        const commands = [];
        const reads = new Map([
          ...workspaceShellReads(workspace.id),
          ['/v1/auth/get-session', session],
          ['/v1/workspaces', [workspace]],
          ['/v1/workspaces/acme', workspace],
          [`/v1/workspaces/${workspace.id}/governance/me`, membership],
          [
            '/v1/workspaces/acme/operation-drafts',
            {
              drafts: [
                {
                  id,
                  revision: 1,
                  definition,
                  preview: { definition, cases: [sample, sample] },
                  previousPreview: null,
                },
              ],
              remaining: 2,
              approvalRequired: false,
            },
          ],
        ]);
        const { page, errors, close } = await open(mode, page =>
          page.route('**/v1/**', async route => {
            if (await serveWorkspaceShellEvent(route, workspace)) return;
            const url = new URL(route.request().url());
            if (url.pathname === '/v1/workspaces/acme/operation-controls') {
              if (route.request().method() === 'GET')
                return route.fulfill({
                  json: url.searchParams.has('id') ? controls : { work: [], shared: [], requests: [] },
                });
              const body = controlCommandSchema.parse(route.request().postDataJSON());
              commands.push(body);
              if (body.action === 'inspect')
                return route.fulfill({
                  json: {
                    review: 'checked-1',
                    proposals: [{ record: 'Harbor Bakery', outcome: 'Draft a reply', reason: 'Team size is 24.' }],
                    conflicts: overlap ? ['Lead follow-up'] : [],
                    external: [],
                    needsPermission: false,
                    requested: false,
                  },
                });
              Object.assign(controls, {
                generation: 2,
                published: 1,
                state: 'active',
                policy: { definition, mapping: body.mapping },
              });
              return route.fulfill({ json: {} });
            }
            return reads.has(url.pathname)
              ? route.fulfill({ json: reads.get(url.pathname) })
              : route.fulfill({ status: 404 });
          }),
        );
        await page.goto(`${server.origin}/acme/operations/${id}`);
        await page.getByRole('button', { name: 'Choose a table and destination' }).click();
        await page.getByRole('combobox', { name: 'Route work to' }).click();
        await page.getByRole('option', { name: 'Ada · member' }).click();
        const start = page.getByRole('button', {
          name: mode === 'auto' ? 'Activate operation' : 'Try with real data',
          exact: true,
        });
        await start.click();
        if (mode === 'ask' || overlap) {
          await page.getByRole('heading', { name: '1 proposed actions · Read only' }).waitFor();
          await capture(page, `operation-${overlap ? 'overlap-' : ''}${mode}`);
          assert.deepEqual(
            commands.map(command => command.action),
            ['inspect'],
          );
          await page
            .getByRole('button', { name: overlap ? 'Replace rules and publish' : 'Activate operation', exact: true })
            .last()
            .click();
        }
        await page.getByRole('button', { name: 'Edit live rules' }).waitFor();
        if (mode === 'auto') await capture(page, `operation-${overlap ? 'overlap-' : ''}active-auto`);
        assert.deepEqual(
          commands.map(command => [command.action, command.replace]),
          [
            ['inspect', undefined],
            ['publish', overlap],
          ],
        );
        assert.deepEqual(errors, []);
        await close();
      },
    );
}

function savedSetup(fixture, agentId) {
  return {
    agentId,
    version: 1,
    digest: 'd'.repeat(64),
    expectedSoulRevision: 'a'.repeat(40),
    expectedSavedRevision: null,
    expectedPolicyVersion: 0,
    expectedActivationIds: [],
    setup: {
      definition: { name: 'People helper', instructions: 'Answer people questions.', tools: [], responseRule: 'tag' },
      owningTeamId: fixture.team.id,
      policy: { grants: [], personGrants: [] },
      enrollment: [],
      scope: [],
      limits: [],
      taskLimits: { toolCalls: 25, activeMilliseconds: 60000, credits: 20 },
      slackSender: 'user',
      slackChannels: [{ channel: 'CPEOPLE', expectedVersion: 1, replaceAgentId: randomUUID() }],
      triggers: [],
    },
  };
}
