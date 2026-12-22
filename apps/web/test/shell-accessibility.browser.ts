import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBuiltAppServer as createServer } from './built-app.fixture.ts';
import { chromium } from 'playwright';
import { quoteRule, suggestedRule } from '@tulipfarm/workspaces/operation-contracts';
import { createWorkspaceFixture, workspaceShellReads, serveWorkspaceShellEvent } from './workspace.fixture.ts';

const require = createRequire(import.meta.url);
const chatId = '22222222-2222-4222-8222-222222222222';
const image =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZkAAAAASUVORK5CYII=';
let server, browser, origin;

before(async () => {
  server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { host: '127.0.0.1', port: 0 },
    optimizeDeps: {
      include: [
        '@tulipfarm/sprout/accordion',
        '@tulipfarm/sprout/brand-icon',
        '@tulipfarm/sprout/calendar',
        '@tulipfarm/sprout/chart',
        '@tulipfarm/sprout/combobox',
        '@tulipfarm/sprout/file-viewer',
        '@tulipfarm/sprout/hover-card',
        '@tulipfarm/sprout/tabs',
        '@tulipfarm/sprout/tooltip',
      ],
    },
    logLevel: 'error',
  });
  await server.listen();
  origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch({
    args: process.env.SHELL_ACCESSIBILITY_CDP_PORT
      ? [`--remote-debugging-port=${process.env.SHELL_ACCESSIBILITY_CDP_PORT}`]
      : [],
  });
});

after(async () => {
  await browser?.close();
  await server?.close();
});

async function injectAxe(page, pathname, landmark) {
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.waitForURL(`${origin}${pathname}`);
    await page.waitForLoadState('load');
    await landmark.waitFor();
    try {
      await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
      return;
    } catch (error) {
      if (
        attempt === 1 ||
        !(error instanceof Error) ||
        !error.message.includes('Execution context was destroyed, most likely because of a navigation')
      )
        throw error;
    }
  }
}

async function accessible(page, { shellOnly = false } = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let violations;
    try {
      violations = await page.evaluate(
        async shellOnly =>
          window.axe
            ? (await window.axe.run(document, { runOnly: ['label-content-name-mismatch'] })).violations
                .map(item => ({
                  id: item.id,
                  nodes: item.nodes
                    .filter(
                      node => !shellOnly || document.querySelector(node.target[0])?.closest('[data-sprout-sidebar]'),
                    )
                    .map(node => ({ target: node.target, summary: node.failureSummary })),
                }))
                .filter(item => item.nodes.length)
            : null,
        shellOnly,
      );
    } catch (error) {
      if (
        attempt === 1 ||
        !(error instanceof Error) ||
        !error.message.includes('Execution context was destroyed, most likely because of a navigation')
      )
        throw error;
    }
    if (violations) {
      assert.deepEqual(violations, []);
      return;
    }
    assert.equal(attempt, 0, 'axe is unavailable after one re-injection');
    await page.waitForLoadState('load');
    await page.locator('[data-sprout-sidebar]').waitFor();
    await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
  }
}

async function accessibilityFixture(run) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.route(`${origin}/accessibility-fixture`, route =>
      route.fulfill({
        contentType: 'text/html',
        body: '<aside data-sprout-sidebar=""><button>Save</button></aside>',
      }),
    );
    await page.goto(`${origin}/accessibility-fixture`);
    await run(page);
  } finally {
    await context.close();
  }
}

test('accessibility checks restore axe after a document reload interrupts a scan', async () => {
  await accessibilityFixture(async page => {
    await page.addScriptTag({ path: require.resolve('axe-core/axe.min.js') });
    await page.evaluate(() => {
      window.axe.run = () =>
        new Promise(() => {
          setTimeout(() => location.reload(), 0);
        });
    });
    await accessible(page);
    assert.equal(await page.evaluate(() => typeof window.axe?.run), 'function');
  });
});

test('accessibility checks still reject real label mismatches after restoring missing axe', async () => {
  await accessibilityFixture(async page => {
    await page.getByRole('button', { name: 'Save', exact: true }).evaluate(button => {
      button.setAttribute('aria-label', 'Delete');
    });
    await assert.rejects(() => accessible(page), { name: 'AssertionError' });
    assert.equal(await page.evaluate(() => typeof window.axe?.run), 'function');
  });
});

test('accessibility checks stop after one failed axe restoration', async () => {
  await accessibilityFixture(async page => {
    let injections = 0;
    const addScriptTag = page.addScriptTag.bind(page);
    page.addScriptTag = async options => {
      injections++;
      const script = await addScriptTag(options);
      await page.evaluate(() => delete window.axe);
      return script;
    };
    await assert.rejects(() => accessible(page), /axe is unavailable after one re-injection/);
    assert.equal(injections, 1);
  });
});

async function operationsPage(t) {
  const { workspace, session } = createWorkspaceFixture({ slug: 'acme' });
  const reads = new Map([
    ...workspaceShellReads(workspace.id),
    ['/v1/auth/get-session', session],
    ['/v1/workspaces', [workspace]],
    ['/v1/workspaces/acme', workspace],
    [
      `/v1/workspaces/${workspace.id}/governance/me`,
      {
        membershipId: workspace.id,
        role: 'member',
        teams: [],
        capabilities: { manageGovernance: false, canLeave: true },
      },
    ],
    ['/v1/workspaces/acme/operation-drafts', { drafts: [], remaining: 3, approvalRequired: false }],
    ['/v1/workspaces/acme/operation-controls', { work: [], shared: [], requests: [] }],
  ]);
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  t.after(() => page.close());
  await page.route('**/v1/**', async route => {
    if (await serveWorkspaceShellEvent(route, workspace)) return;
    const path = new URL(route.request().url()).pathname;
    return reads.has(path) ? route.fulfill({ json: reads.get(path) }) : route.fulfill({ status: 404 });
  });
  return { page, reads, workspace };
}

test('Operations has one main, readable tab counts and a required quote percentage', async t => {
  const { page } = await operationsPage(t);
  await page.goto(`${origin}/acme/operations`);
  const prompt = page.getByRole('textbox', { name: 'Describe your operation' });
  await injectAxe(page, '/acme/operations', prompt);
  await prompt.fill('Review supplier quotes');
  const run = page.getByRole('button', { name: 'Run with sample data' });
  assert.ok(await run.isDisabled());
  const field = page.getByRole('spinbutton');
  await field.focus();
  await field.blur();
  assert.equal(await field.getAttribute('aria-invalid'), 'true');
  assert.ok(await field.getAttribute('aria-describedby'));
  await field.fill('0');
  assert.ok(await run.isEnabled());
  assert.equal(await page.getByRole('main').count(), 1);
  await page.locator('.ongoing-agents-tab-count').first().waitFor();
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    const failures = await page.evaluate(async () => {
      const result = await window.axe.run('.ongoing-agents-tabs', { runOnly: ['color-contrast'] });
      return result.violations.flatMap(item => item.nodes.map(node => node.failureSummary));
    });
    assert.deepEqual(failures, [], colorScheme);
  }
});

test('Operations lets owners correct an incomplete supplier rule without accepting the previous price', async t => {
  const { page, reads, workspace } = await operationsPage(t);
  const definition = { kind: 'custom', title: 'Review supplier quotes', ...suggestedRule };
  const draft = { id: chatId, revision: 1, definition, preview: null, previousPreview: null };
  const sample = {
    id: workspace.id,
    status: 'quoted',
    quote: { estimate: '1', maximum: '2', expires: Date.now() + 60000 },
  };
  const path = '/v1/workspaces/acme/operation-drafts';
  reads.set(path, { drafts: [{ ...draft, sample }], remaining: 0, approvalRequired: true });
  await page.goto(`${origin}/acme/operations/${chatId}`);
  const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
  await cancel.waitFor();
  assert.equal(await page.getByRole('button', { name: 'Confirm paid run' }).count(), 0);
  reads.set(path, { drafts: [{ ...draft, revision: 2 }], remaining: 0, approvalRequired: false });
  await cancel.click();
  const field = page.getByRole('spinbutton');
  assert.equal(await field.inputValue(), '');
  assert.ok(await page.getByRole('button', { name: 'Run with sample data' }).isDisabled());
  await field.fill('0');
  const saving = page.waitForRequest(request => request.url().endsWith(path) && request.method() === 'POST');
  await page.getByRole('button', { name: 'Save rule' }).click();
  assert.deepEqual((await saving).postDataJSON(), {
    id: chatId,
    revision: 2,
    preview: false,
    definition: { ...definition, ...quoteRule, threshold: 0 },
  });
});

test('Operations shows singular and fractional credit amounts for estimates and receipts', async t => {
  const { page, reads, workspace } = await operationsPage(t);
  const definition = {
    kind: 'custom',
    title: 'Review supplier quotes',
    ...quoteRule,
    threshold: 5,
  };
  const cases = [4, 6].map(value => ({ record: `Quote ${value}`, value, outcome: 'Review', explanation: 'Sample' }));
  reads.set('/v1/workspaces/acme/operation-drafts', {
    drafts: [
      {
        id: chatId,
        revision: 2,
        definition,
        previousPreview: null,
        preview: { definition, cases, charged: '1000000000000' },
        sample: {
          id: workspace.id,
          status: 'quoted',
          quote: { estimate: '1000000000000', maximum: '1500000000000', expires: Date.now() + 60000 },
        },
      },
    ],
    remaining: 0,
    approvalRequired: true,
  });
  await page.goto(`${origin}/acme/operations/${chatId}`);
  await page.getByRole('region', { name: 'Paid sample run' }).waitFor();
  for (const text of ['Estimated charge: 1 credit', 'Maximum charge: 1.5 credits', 'Actual charge: 1 credit']) {
    assert.equal(await page.getByText(text, { exact: true }).count(), 1, text);
  }
});

for (const mobile of [false, true])
  for (const avatar of ['initial', 'image', 'failed-image'])
    test(`${mobile ? 'mobile' : 'desktop'} shell names match visible labels with ${avatar} avatars`, async () => {
      const { workspace, session } = createWorkspaceFixture({ slug: 'acme', name: 'Acme' });
      if (avatar === 'image') {
        workspace.icon = image;
        session.user.image = image;
      } else if (avatar === 'failed-image') {
        workspace.icon = 'data:image/png;base64,YnJva2Vu';
        session.user.image = workspace.icon;
      }
      const name = session.user.name || session.user.email;
      const reads = new Map([
        ...workspaceShellReads(workspace.id),
        ['/v1/auth/get-session', session],
        ['/v1/workspaces', [workspace]],
        ['/v1/workspaces/acme', workspace],
        [
          `/v1/workspaces/${workspace.id}/governance/me`,
          {
            membershipId: workspace.id,
            role: 'member',
            teams: [],
            capabilities: { manageGovernance: false, canLeave: true },
          },
        ],
        [
          `/v1/workspaces/${workspace.id}/bud`,
          {
            conversationId: chatId,
            onboarding: 'skipped',
            bubblesEnabled: false,
            snoozedUntil: null,
            nudge: null,
            preferences: [],
          },
        ],
        [
          `/v1/workspaces/${workspace.id}/conversations/${chatId}`,
          {
            id: chatId,
            title: 'Bud',
            titleRevision: 0,
            archived: false,
            activityAt: workspace.createdAt,
            createdAt: workspace.createdAt,
          },
        ],
        [`/v1/workspaces/${workspace.id}/conversations/${chatId}/messages`, { messages: [], nextBefore: null }],
      ]);
      const context = await browser.newContext({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 },
        isMobile: mobile,
        hasTouch: mobile,
        reducedMotion: 'reduce',
      });
      try {
        const page = await context.newPage();
        await page.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (!url.pathname.startsWith('/v1/')) return url.origin === origin ? route.continue() : route.abort();
          if (url.pathname === '/v1/feature-flags') return route.fulfill({ json: {} });
          if (await serveWorkspaceShellEvent(route, workspace)) return;
          if (reads.has(url.pathname)) return route.fulfill({ json: reads.get(url.pathname) });
          return route.fulfill({ status: 503, json: { error: 'unavailable' } });
        });
        await page.goto(`${origin}/acme/help`);
        const toggle = page.getByRole('button', { name: 'Toggle sidebar', exact: true });
        await toggle.waitFor();
        const budButton = page.getByRole('button', { name: 'Bud Personal agent', exact: true });
        await injectAxe(page, '/acme/help', toggle);
        if (mobile) await toggle.click();
        await budButton.waitFor();
        await accessible(page);
        const workspaceMenu = page.getByRole('button', { name: 'Acme, switch workspace', exact: true });
        const accountMenu = page.getByRole('button', { name: `${name}, account menu`, exact: true });
        await workspaceMenu.waitFor();
        await accountMenu.waitFor();
        if (avatar === 'image') assert.equal(await page.locator('[data-slot="entity-avatar"] img').count(), 2);
        if (mobile) await page.getByRole('button', { name: 'Close', exact: true }).click();
        else {
          await toggle.click();
          await page.locator('[data-sprout-sidebar][data-state="collapsed"]').waitFor();
          await accessible(page);
          await workspaceMenu.waitFor();
          await accountMenu.waitFor();
          await toggle.click();
        }
        await accessible(page);
        if (process.env.SHELL_ACCESSIBILITY_SCREENSHOT && !mobile && avatar === 'initial')
          execFileSync('agent-browser', [
            '--session',
            'shell-visible-names',
            '--cdp',
            process.env.SHELL_ACCESSIBILITY_CDP_PORT,
            'screenshot',
            process.env.SHELL_ACCESSIBILITY_SCREENSHOT,
          ]);
        if (mobile) await toggle.click();
        await budButton.click();
        await page.waitForURL(`${origin}/acme/chat/${chatId}`);
        await accessible(page, { shellOnly: true });
        await page.goto(`${origin}/acme/calendar`);
        await injectAxe(page, '/acme/calendar', toggle);
        await accessible(page, { shellOnly: true });
      } finally {
        await context.close();
      }
    });
