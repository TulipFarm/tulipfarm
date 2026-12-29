import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { planListItemSchema, planViewSchema } from '../../../packages/agents/src/plan-contracts.ts';
import { chatCatalog } from './chat-catalog.fixture.ts';
import { createWorkspaceFixture } from './workspace.fixture.ts';

const port = Number(process.env.PLAN_BROWSER_PORT ?? 5244);
const origin = `http://127.0.0.1:${port}`;
const shots = process.env.PLAN_SCREENSHOTS;
const chatId = '11111111-1111-4111-8111-111111111111';
const { workspace, session } = createWorkspaceFixture({ slug: 'plan-qa', name: 'Plan QA' });
const chat = {
  id: chatId,
  title: 'Waitlist launch',
  titleRevision: 1,
  archived: false,
  activityAt: workspace.createdAt,
  createdAt: workspace.createdAt,
};
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const states = [
  'pending',
  'ready',
  'running',
  'waiting-input',
  'waiting-approval',
  'blocked',
  'completed',
  'failed',
  'cancelled',
];
const counts = tasks => {
  const result = Object.fromEntries([...states, 'total'].map(key => [key, 0]));
  for (const task of tasks.filter(task => task.kind === 'work')) {
    result[task.state] += 1;
    if (task.state !== 'cancelled') result.total += 1;
  }
  return result;
};
const agentId = uuid(900);
const messages = {
  messages: [
    {
      id: chatId,
      sequence: 1,
      author: 'human',
      createdAt: workspace.createdAt,
      parts: [{ kind: 'text', text: 'Build me a waitlist page for the launch.' }],
      turn: { id: chatId, status: 'completed', generation: 0 },
      tools: [],
    },
  ],
  nextBefore: null,
  hasGitHubProposals: false,
};
let next = 1;
const task = (key, title, extra = {}) => ({
  id: uuid(next++),
  key,
  parent: null,
  position: 0,
  kind: 'work',
  order: 'parallel',
  title,
  brief: '',
  criteria: [],
  dependsOn: [],
  state: 'pending',
  reason: null,
  assignee: null,
  summary: null,
  waitingTaskId: null,
  ...extra,
});
const group = (key, title, children, extra = {}) => {
  const summary = {
    counts: counts(children),
    outcome: children.some(child => child.state === 'failed') ? 'failed' : 'active',
  };
  return task(key, title, { kind: 'group', summary, ...extra });
};

function waitlistTasks() {
  next = 1;
  const frontend = [
    task('page', 'Write the waitlist page copy and layout', {
      parent: 'frontend',
      state: 'completed',
      assignee: { kind: 'specialist', specialist: 'frontend', name: 'Frontend specialist' },
    }),
    task(
      'form',
      'Build the signup form with email validation and a thank-you state that explains what happens next for people who join late',
      {
        parent: 'frontend',
        position: 1,
        dependsOn: ['page'],
        state: 'running',
        brief: 'Use the approved page copy. Keep the form to a single email field.',
        criteria: ['Invalid email addresses show a clear message', 'The thank-you state names the launch month'],
        assignee: { kind: 'specialist', specialist: 'frontend', name: 'Frontend specialist' },
      },
    ),
  ];
  const backend = [
    task('shape', 'Define the waitlist table', {
      parent: 'backend',
      state: 'completed',
      assignee: { kind: 'agent', agentId, name: 'Operations analyst' },
    }),
    task('reads', 'Read the signups back for the weekly report', {
      parent: 'backend',
      position: 1,
      dependsOn: ['shape'],
      state: 'waiting-input',
      waitingTaskId: uuid(800),
      reason: 'Which timezone should the weekly report use?',
      assignee: { kind: 'agent', agentId, name: 'Operations analyst' },
    }),
    task('import', 'Import the old spreadsheet', {
      parent: 'backend',
      position: 2,
      state: 'cancelled',
      reason: 'The spreadsheet is already in the table.',
    }),
  ];
  return [
    group('frontend', 'Frontend', frontend),
    ...frontend,
    group('backend', 'Backend', backend, { position: 1, order: 'serial' }),
    ...backend,
    task('connect', 'Hook the form up to the waitlist table', {
      position: 2,
      dependsOn: ['frontend', 'backend'],
      assignee: { kind: 'specialist', specialist: 'integrator', name: 'Integration specialist' },
    }),
    task('qa', 'Check the whole flow end to end', {
      position: 3,
      dependsOn: ['connect'],
      criteria: ['A test signup appears in the weekly report'],
      assignee: { kind: 'specialist', specialist: 'qa', name: 'QA specialist' },
    }),
  ];
}

const budget = { toolCalls: 300, activeMilliseconds: 1800000, credits: 300 };
function view(id, title, tasks, extra = {}) {
  const work = counts(tasks);
  return planViewSchema.parse({
    id,
    chatId,
    title,
    brief: '',
    lifecycle: 'active',
    version: 3,
    canControl: true,
    createdAt: workspace.createdAt,
    updatedAt: workspace.createdAt,
    counts: work,
    outcome: 'active',
    pause: null,
    budget,
    specialists: [],
    tasks,
    ...extra,
  });
}

const approval = {
  revision: 1,
  approvedByMembershipId: uuid(801),
  approvedBy: null,
  approvedAt: workspace.createdAt,
  timeZone: 'UTC',
};

function fixtures() {
  return {
    waitlist: view(uuid(101), 'Build a waitlist', waitlistTasks(), {
      brief: 'A single page where people join the launch waitlist, stored in a table we can report on.',
      approval,
    }),
    budget: view(
      uuid(102),
      'Research competitor pricing',
      [task('collect', 'Collect public pricing pages', { state: 'ready' })],
      { lifecycle: 'paused', pause: 'budget', contentRevision: 2 },
    ),
    later: view(uuid(103), 'Draft the launch email', [task('draft', 'Draft the email', { state: 'running' })], {
      approval,
    }),
  };
}

async function vite() {
  const server = spawn(
    process.execPath,
    ['test/serve-built-app.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: new URL('..', import.meta.url),
      stdio: 'ignore',
      detached: true,
    },
  );
  for (let attempt = 0; ; attempt++) {
    if (
      await fetch(origin).then(
        response => response.ok,
        () => false,
      )
    )
      return server;
    if (attempt >= 150 || server.exitCode !== null) {
      try {
        process.kill(-server.pid, 'SIGTERM');
      } catch {}
      assert.fail('Vite starts');
    }
    await delay(100);
  }
}

test(
  'plans always show a task tree with read-only details; starters control them in chat and viewers only read',
  { timeout: 180000 },
  async () => {
    const server = await vite();
    let browser;
    try {
      if (shots) mkdirSync(shots, { recursive: true });
      const plans = fixtures();
      let listed = [plans.waitlist, plans.budget];
      let failRead = null;
      let staleDetail = null;
      const freshDetail = Promise.withResolvers<void>();
      const controls = [];
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      page.setDefaultNavigationTimeout(60000);
      const errors = [];
      page.on('pageerror', error => errors.push(String(error)));
      await context.route('**/v1/**', route => {
        const path = new URL(route.request().url()).pathname;
        const plan = Object.values(plans).find(
          candidate =>
            path.endsWith(`/agent-plans/${candidate.id}`) || path.endsWith(`/agent-plans/${candidate.id}/control`),
        );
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
        else if (path.endsWith(`/conversations/${chatId}/plans`))
          json = { plans: listed.map(item => planListItemSchema.parse(item)) };
        else if (plan && path.endsWith('/control')) {
          const body = route.request().postDataJSON();
          if (plan === plans.waitlist && body.action === 'pause') staleDetail = structuredClone(plan);
          controls.push({ plan: plan.title, ...body });
          if (body.action === 'pause') Object.assign(plan, { lifecycle: 'paused', pause: 'starter' });
          if (body.action === 'resume' || body.action === 'approve')
            Object.assign(plan, { lifecycle: 'active', pause: null, budget: body.budget ?? plan.budget });
          if (body.action === 'stop') Object.assign(plan, { lifecycle: 'stopped', pause: null });
          plan.version += 1;
          if (body.action === 'pause') listed = [plans.waitlist, plans.budget, plans.later];
          json = { id: plan.id, version: plan.version, added: [], yielded: false };
        } else if (plan) {
          if (plan === plans.waitlist && staleDetail) {
            const json = staleDetail;
            staleDetail = null;
            return route.fulfill({ json });
          }
          if (plan === plans.waitlist && plan.lifecycle === 'paused')
            return freshDetail.promise.then(() => route.fulfill({ json: plan }));
          if (failRead?.id === plan.id) {
            return route.fulfill({
              status: failRead.status,
              json: {
                error:
                  failRead.status === 404
                    ? 'plan-not-found'
                    : failRead.status === 503
                      ? 'plan-source-unavailable'
                      : 'unavailable',
              },
            });
          }
          json = plan;
        } else if (path.endsWith('/messages')) json = messages;
        else if (/\/conversations\/[\w-]+$/.test(path)) json = chat;
        else return route.fulfill({ status: 404, json: { error: 'not-found' } });
        return route.fulfill({ json });
      });

      await page.goto(`${origin}/${workspace.slug}/chat/${chatId}`);
      const reference = page.getByRole('region', { name: 'Plan: Build a waitlist' });
      await reference.waitFor();
      const panel = page.getByRole('region', { name: 'Canvas', exact: true });
      const canvas = panel.locator('.sprout-canvas-body');
      assert.equal(await panel.count(), 0, 'saved plans remain in chat until opened');
      await reference.getByText('2 of 6 done · 1 working · 1 waiting for input').waitFor();
      await reference.locator('.sprout-task-tree-flow[data-drawn]').waitFor();
      await page.emulateMedia({ colorScheme: 'dark' });
      assert.equal(
        await reference.locator('.sprout-task-tree-canvas').evaluate(el => getComputedStyle(el).backgroundColor),
        'rgba(0, 0, 0, 0)',
        'TaskTree canvas stays transparent in dark mode',
      );
      await page.emulateMedia({ colorScheme: null });

      await reference.getByRole('button', { name: 'Open plan' }).click();
      await canvas.getByRole('heading', { name: 'Build a waitlist' }).waitFor();
      await canvas.getByText('A task needs your input').waitFor();
      const outline = canvas.locator('[data-slot="plan-outline"]');
      await outline.waitFor();
      assert.equal(
        await canvas.locator('[data-slot="task-tree"]').count(),
        0,
        'the plan canvas renders PlanOutline directly without duplicating TaskTree',
      );
      assert.equal(
        await canvas
          .locator('input, textarea, select, [role=checkbox], [contenteditable=true], [draggable=true]')
          .count(),
        0,
        'the outline has nothing to edit',
      );

      const form = outline.getByRole('button', { name: /Build the signup form/ });
      assert.equal(await form.getAttribute('aria-expanded'), 'false');
      await form.click();
      assert.equal(await form.getAttribute('aria-expanded'), 'true');
      await outline.getByText('Invalid email addresses show a clear message').waitFor();
      await outline.getByRole('link', { name: /Write the waitlist page copy/ }).waitFor();
      await outline.getByRole('button', { name: /Read the signups back/ }).click();
      assert.match(
        await outline.locator('a', { hasText: 'Answer in task' }).getAttribute('href'),
        new RegExp(`/${workspace.slug}/agent-tasks/${uuid(800)}$`),
      );
      await outline.getByRole('button', { name: /Hook the form up/ }).click();
      await outline.getByRole('link', { name: 'Frontend' }).waitFor();
      const frontend = outline.getByRole('button', { name: /^Frontend/ });
      await frontend.click();
      assert.equal(await frontend.getAttribute('aria-expanded'), 'false');
      await canvas.locator('[data-slot="plan-outline-panel"][data-ending-style]').waitFor({ state: 'detached' });
      assert.equal(
        await outline
          .getByText('Write the waitlist page copy and layout')
          .evaluateAll(elements => elements.some(element => element.checkVisibility())),
        false,
      );
      await frontend.click();
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
        true,
      );
      if (shots) await page.screenshot({ path: `${shots}/plan-desktop.png` });

      const pricing = page.getByRole('region', { name: 'Plan: Research competitor pricing' });
      await pricing.getByRole('button', { name: 'Approve with added budget' }).waitFor();
      failRead = { id: plans.budget.id, status: 503 };
      await canvas.getByRole('button', { name: 'Pause plan' }).click();
      await canvas.getByText('Paused', { exact: true }).first().waitFor({ timeout: 5000 });
      if (shots) await page.screenshot({ path: `${shots}/plan-sync.png` });
      assert.equal(await canvas.getByRole('button', { name: 'Pause plan' }).count(), 0);
      assert.equal(await canvas.getByText('Write the waitlist page copy and layout').count(), 0);
      assert.equal(await canvas.getByText('No tasks have been added yet.').count(), 0);
      freshDetail.resolve();
      await canvas.getByRole('button', { name: 'Resume plan' }).waitFor({ timeout: 5000 });
      await pricing.getByText('Couldn’t refresh this plan’s details.').waitFor();
      if (shots) await pricing.screenshot({ path: `${shots}/cached-error.png` });
      assert.equal(await pricing.getByRole('button', { name: /resume|approve/i }).count(), 0);
      await pricing.getByRole('button', { name: 'Stop plan' }).waitFor();
      failRead = null;
      await pricing.getByRole('button', { name: 'Load details again' }).click();
      await pricing.getByRole('button', { name: 'Approve with added budget' }).waitFor();
      await page.getByRole('region', { name: 'Plan: Draft the launch email' }).waitFor();
      assert.equal(
        await panel.getByRole('tab', { name: 'Draft the launch email' }).count(),
        0,
        'a new plan does not replace an explicit selection',
      );
      assert.equal(await panel.getByRole('tab', { name: 'Build a waitlist' }).getAttribute('aria-selected'), 'true');
      await canvas.getByText('Paused', { exact: true }).first().waitFor();

      await canvas.getByRole('button', { name: 'Stop plan' }).click();
      const confirm = page.getByRole('alertdialog');
      await confirm.getByRole('button', { name: 'Keep running' }).click();
      await confirm.waitFor({ state: 'detached' });
      await canvas.getByRole('button', { name: 'Stop plan' }).click();
      await confirm.getByRole('button', { name: 'Stop plan' }).click();
      await canvas.getByText('Unfinished tasks were cancelled. Finished work is kept.').waitFor();
      assert.equal(
        await canvas.getByRole('button', { name: /Pause plan|Stop plan|Resume plan/ }).count(),
        0,
        'a stopped plan has no controls',
      );

      await pricing.getByRole('button', { name: 'Approve with added budget' }).click();
      await pricing.getByRole('button', { name: 'Pause plan' }).waitFor();
      assert.deepEqual(
        controls.map(({ plan, action, budget }) => [plan, action, budget]),
        [
          ['Build a waitlist', 'pause', undefined],
          ['Build a waitlist', 'stop', undefined],
          ['Research competitor pricing', 'approve', { toolCalls: 600, activeMilliseconds: 3600000 }],
        ],
      );
      assert.equal(new Set(controls.map(control => control.requestId)).size, 3);

      failRead = { id: plans.later.id, status: 500 };
      await page.addInitScript(() => void indexedDB.deleteDatabase('tulipfarm-query-cache'));
      await page.reload();
      await page
        .getByRole('region', { name: 'Plan: Draft the launch email' })
        .getByRole('button', { name: 'Open plan' })
        .click();
      await canvas.getByText('Couldn’t load this plan').waitFor();
      failRead = null;
      await canvas.getByRole('button', { name: 'Load plan again' }).click();
      await canvas.getByRole('heading', { name: 'Draft the launch email' }).waitFor();
      await panel.getByRole('button', { name: 'Close canvas' }).click();
      await panel.waitFor({ state: 'detached' });

      const later = page.getByRole('region', { name: 'Plan: Draft the launch email' });
      const laterVersion = plans.later.version;
      failRead = { id: plans.later.id, status: 503 };
      await later.getByRole('button', { name: 'Pause plan' }).click();
      await later.getByText('Couldn’t refresh this plan’s details.').waitFor();
      if (shots) await later.screenshot({ path: `${shots}/paused-refresh.png` });
      await later.getByRole('button', { name: 'Stop plan' }).waitFor();
      assert.equal(await later.getByRole('button', { name: 'Resume plan' }).count(), 0);
      assert.equal(
        await later.getByRole('button', { name: 'Pause plan' }).count(),
        0,
        'controls follow the newer listed plan, not details that failed to refresh',
      );
      failRead = { id: plans.later.id, status: 404 };
      await later.getByRole('button', { name: 'Load details again' }).click();
      await later.getByText(/Resume isn’t available/).waitFor();
      if (shots) await later.screenshot({ path: `${shots}/paused-unavailable.png` });
      await later.getByRole('button', { name: 'Stop plan' }).waitFor();
      assert.equal(await later.getByRole('button', { name: 'Resume plan' }).count(), 0);
      failRead = null;
      await later.getByRole('button', { name: 'Load details again' }).click();
      await later.getByRole('button', { name: 'Resume plan' }).waitFor();
      failRead = { id: plans.budget.id, status: 404 };
      await later.getByRole('button', { name: 'Resume plan' }).click();
      await later.getByRole('button', { name: 'Pause plan' }).waitFor();
      await later.getByText('Couldn’t refresh this plan’s details.').waitFor({ state: 'detached' });
      assert.deepEqual(
        controls.slice(-2).map(({ plan, action, expectedVersion }) => [plan, action, expectedVersion]),
        [
          ['Draft the launch email', 'pause', laterVersion],
          ['Draft the launch email', 'resume', laterVersion + 1],
        ],
        'a control after a failed refresh uses the listed version',
      );

      await page
        .getByRole('region', { name: 'Plan: Research competitor pricing' })
        .getByRole('button', { name: 'Open plan' })
        .click();
      await canvas.getByText('Plan unavailable').waitFor();
      assert.equal(
        await canvas.getByText('Collect public pricing pages').count(),
        0,
        'nothing from an unavailable plan is shown',
      );

      failRead = null;
      await canvas.getByRole('button', { name: 'Load plan again' }).click();
      await canvas.getByRole('heading', { name: 'Research competitor pricing' }).waitFor();

      failRead = { id: plans.budget.id, status: 503 };
      await page.reload();
      const blocked = page.getByRole('region', { name: 'Plan: Research competitor pricing' });
      await blocked.getByText('Couldn’t load this plan’s details.').waitFor();
      await blocked.getByRole('button', { name: 'Open plan' }).click();
      await canvas.getByText('Couldn’t load this plan', { exact: true }).waitFor();
      assert.equal(
        await canvas.getByText('Plan unavailable').count(),
        0,
        'a source that can’t be checked is not removal',
      );
      const listedVersion = plans.budget.version;
      await blocked.getByRole('button', { name: 'Stop plan' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Stop plan' }).click();
      await blocked.getByText('Stopped', { exact: true }).waitFor();
      await blocked.getByRole('button', { name: 'Stop plan' }).waitFor({ state: 'detached' });
      assert.deepEqual(
        [controls.at(-1).plan, controls.at(-1).action, controls.at(-1).expectedVersion],
        ['Research competitor pricing', 'stop', listedVersion],
        'the starter stops a plan from its summary when its details fail to load',
      );
      failRead = null;

      for (const plan of Object.values(plans)) plan.canControl = false;
      Object.assign(plans.waitlist, { lifecycle: 'active', pause: null });
      await page.reload();
      await reference.getByRole('button', { name: 'Open plan' }).waitFor();
      assert.equal(
        await page.getByRole('button', { name: /Pause plan|Stop plan|Resume plan|Add budget/ }).count(),
        0,
        'viewers see no controls',
      );

      await page.setViewportSize({ width: 375, height: 812 });
      await reference.getByRole('button', { name: 'Open plan' }).click();
      const sheet = page.getByRole('dialog', { name: 'Canvas' });
      await canvas.getByRole('heading', { name: 'Build a waitlist' }).waitFor();
      await sheet.getByRole('button', { name: /Build the signup form/ }).click();
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
        true,
      );
      if (shots) await page.screenshot({ path: `${shots}/plan-mobile.png` });
      await sheet.getByRole('button', { name: 'Back to chat', exact: true }).click();
      await sheet.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      try {
        process.kill(-server.pid, 'SIGTERM');
      } catch {}
    }
  },
);

test(
  'the document view keeps the newest page through renders and failures, saves a PDF only when asked, and Share starts a chat message',
  { timeout: 180000 },
  async () => {
    const server = await vite();
    let browser;
    try {
      const fileId = uuid(700);
      const plan = view(uuid(104), 'Document the launch', [task('copy', 'Write the launch copy')], {
        contentRevision: 3,
        document: { summary: 'Launch the waitlist.', risks: [], diagrams: [] },
      });
      const render = extra => {
        plan.documentRender = {
          revision: 3,
          status: 'ready',
          error: null,
          pageRevision: 3,
          fileId,
          fileVersion: 2,
          fileCurrent: true,
          fileDetached: false,
          pdfStatus: 'idle',
          pdfError: null,
          ...extra,
        };
      };
      const pages = [];
      const actions = [];
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      page.setDefaultNavigationTimeout(60000);
      const errors = [];
      page.on('pageerror', error => errors.push(String(error)));
      await context.route('**/v1/**', route => {
        const path = new URL(route.request().url()).pathname;
        const documentPage = path.match(new RegExp(`/agent-plans/${plan.id}/document/(\\d+)$`));
        const documentAction = path.match(new RegExp(`/agent-plans/${plan.id}/document/(retry|pdf)$`));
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
        else if (path.endsWith(`/conversations/${chatId}/plans`)) json = { plans: [planListItemSchema.parse(plan)] };
        else if (documentPage) {
          pages.push(Number(documentPage[1]));
          return route.fulfill({
            contentType: 'text/html',
            body: `<!doctype html><html><head><title>Page</title></head><body><h1 id="page">Revision ${documentPage[1]}</h1><a href="https://example.test/">Source</a></body></html>`,
          });
        } else if (documentAction && route.request().method() === 'POST') {
          actions.push(documentAction[1]);
          if (documentAction[1] === 'pdf') render({ ...plan.documentRender, pdfStatus: 'saving', pdfError: null });
          return route.fulfill({ status: 202, json: { status: 'pending' } });
        } else if (path.endsWith(`/agent-plans/${plan.id}`)) json = planViewSchema.parse(plan);
        else if (path.endsWith('/messages')) json = messages;
        else if (/\/conversations\/[\w-]+$/.test(path)) json = chat;
        else return route.fulfill({ status: 404, json: { error: 'not-found' } });
        return route.fulfill({ json });
      });

      const panel = page.getByRole('region', { name: 'Canvas', exact: true });
      const canvas = panel.locator('.sprout-canvas-body');
      const frame = canvas.locator('iframe');
      const pdf = canvas.locator(`a[href$="/files/${fileId}"]`);
      const share = canvas.getByRole('button', { name: /share/i });
      const save = canvas.getByRole('button', { name: /^(Save|Update) PDF$|^Saving…$/ });
      const open = async () => {
        await page.goto(`${origin}/${workspace.slug}/chat/${chatId}`);
        await page
          .getByRole('region', { name: 'Plan: Document the launch' })
          .getByRole('button', { name: 'Open plan' })
          .click();
        await canvas.getByRole('tab', { name: 'Document' }).click();
      };
      const shownRevision = () => frame.contentFrame().locator('#page').textContent();

      plan.documentRender = null;
      await open();
      await canvas.locator('[data-slot="state-panel"][data-kind="empty"]').waitFor();
      assert.equal(await frame.count(), 0, 'nothing to show before the first page');

      render({ status: 'rendering', pageRevision: null, fileId: null, fileVersion: null });
      await open();
      await canvas.getByRole('status').first().waitFor();
      assert.deepEqual([await frame.count(), await share.count(), await pdf.count()], [0, 0, 0]);

      render();
      await open();
      assert.equal(await shownRevision(), 'Revision 3');
      assert.equal(await frame.getAttribute('sandbox'), 'allow-popups allow-popups-to-escape-sandbox');
      const framed = await frame.getAttribute('srcdoc');
      assert.match(
        framed,
        /http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'"/,
      );
      assert.match(framed, /<base target="_blank">/, 'links leave the sandboxed frame in a new tab');
      assert.equal(await pdf.getAttribute('target'), '_blank');
      assert.equal(await canvas.getByRole('alert').count(), 0);
      assert.equal(await save.count(), 0, 'a PDF that matches the plan needs no save');

      render({ revision: 4, status: 'rendering' });
      plan.contentRevision = 4;
      await open();
      await canvas.getByRole('status').first().waitFor();
      assert.equal(await shownRevision(), 'Revision 3', 'the newest ready page stays while the next one renders');

      render({ revision: 4, status: 'failed', error: 'render' });
      await open();
      assert.equal(await shownRevision(), 'Revision 3', 'a failed revision leaves the newest ready page');
      await canvas.getByRole('alert').getByRole('button').click();
      while (actions.length < 1) await delay(50);
      assert.deepEqual(actions, ['retry']);
      assert.deepEqual([...new Set(pages)], [3], 'only the newest ready page is ever requested');

      plan.contentRevision = 3;
      render({ fileId: null, fileVersion: null });
      await open();
      assert.equal(await shownRevision(), 'Revision 3', 'the page needs no PDF');
      assert.equal(await pdf.count(), 0);
      await share.waitFor();
      assert.equal(await save.textContent(), 'Save PDF');
      await save.click();
      await canvas.getByRole('button', { name: 'Saving…' }).waitFor();
      assert.equal(await save.isDisabled(), true);
      assert.deepEqual(actions, ['retry', 'pdf']);
      assert.equal(await shownRevision(), 'Revision 3', 'the page stays while its PDF is saved');
      render();
      await pdf.waitFor({ timeout: 8000 });
      assert.equal(await save.count(), 0, 'a finished save shows up without reloading');

      render({ fileCurrent: false });
      await open();
      await pdf.waitFor();
      assert.equal(await save.textContent(), 'Update PDF');

      render({ fileId: null, fileVersion: null, pdfStatus: 'failed', pdfError: 'too-large' });
      await open();
      await canvas.getByRole('alert').getByText('It’s larger than 10 MB. Shorten the plan, then try again.').waitFor();
      assert.equal(await canvas.getByText('This document is out of date').count(), 0);
      await save.click();
      while (actions.length < 3) await delay(50);
      assert.deepEqual(actions, ['retry', 'pdf', 'pdf']);

      render({ fileId: null, fileVersion: null, fileDetached: true });
      await open();
      await save.waitFor();
      assert.equal(await pdf.count(), 0, 'a removed PDF is not linked');
      assert.equal(await save.textContent(), 'Save PDF');

      plan.canControl = false;
      render({ fileId: null, fileVersion: null });
      await open();
      assert.equal(await shownRevision(), 'Revision 3', 'people who can read the plan need no PDF');
      assert.deepEqual([await save.count(), await share.count()], [0, 0]);

      render({ fileCurrent: false });
      await open();
      await pdf.waitFor();
      assert.equal(await save.count(), 0, 'only the starter updates the PDF');

      render();
      plan.canControl = false;
      await open();
      assert.equal(await shownRevision(), 'Revision 3');
      await pdf.waitFor();
      assert.deepEqual([await share.count(), await canvas.getByRole('alert').count()], [0, 0], 'readers only read');

      render({ revision: 4, status: 'failed', error: 'render' });
      await open();
      await canvas.getByRole('alert').waitFor();
      assert.equal(await canvas.getByRole('alert').getByRole('button').count(), 0, 'only the starter retries');

      plan.canControl = true;
      plan.approval = {
        revision: 3,
        approvedByMembershipId: chatId,
        approvedBy: 'Priya Shah',
        approvedAt: '2026-11-04T05:17:00Z',
        timeZone: 'Asia/Kolkata',
      };
      render();
      await open();
      await canvas
        .getByText('Revision 3 approved by Priya Shah, 4 Nov 2026, 10:47 GMT+5:30', { exact: true })
        .waitFor();
      await share.click();
      const composer = await page.waitForFunction(() => {
        const editor = document.activeElement;
        const selection = getSelection();
        const first = editor?.isContentEditable ? editor.querySelector('p') : null;
        if (!first?.textContent || !selection?.isCollapsed || !first.contains(selection.anchorNode)) return null;
        const before = document.createRange();
        before.selectNodeContents(first);
        before.setEnd(selection.anchorNode, selection.anchorOffset);
        return {
          paragraphs: editor.querySelectorAll('p').length,
          caret: before.toString().length,
          length: first.textContent.length,
        };
      });
      const { paragraphs, caret, length } = await composer.jsonValue();
      assert.equal(caret, length, 'the caret waits right after the prompt');
      assert.equal(paragraphs, 1, 'an empty draft is replaced rather than kept below the prompt');
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      try {
        process.kill(-server.pid, 'SIGTERM');
      } catch {}
    }
  },
);
