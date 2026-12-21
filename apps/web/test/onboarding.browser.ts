import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBuiltAppServer as createServer } from './built-app.fixture.ts';
import { chromium } from 'playwright';
import { installTurnstileFixture } from './turnstile-fixture.ts';
import { ownMembership } from './workspace-query.fixture.ts';

test(
  'fresh-user guided onboarding saves the operation, resumes on another device, and recovers without duplicate creation',
  { timeout: 90000 },
  async () => {
    const server = await createServer({ server: { host: '127.0.0.1', port: 0 } });
    await server.listen();
    const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
    const browser = await chromium.launch({ headless: true });
    try {
      const errors: string[] = [];
      const saves: Array<{ token: string; details: Record<string, unknown> }> = [];
      const emails: Array<{ callbackURL: string; newUserCallbackURL: string }> = [];
      const socials: Array<{ callbackURL: string; newUserCallbackURL: string }> = [];
      const completions: Array<{ token: string }> = [];
      const id = '11111111-1111-4111-8111-111111111111';
      const session = {
        session: { id: 'session', expiresAt: '2099-01-01T00:00:00.000Z' },
        user: { id: '22222222-2222-4222-8222-222222222222', name: 'Sample user', email: 'sample@example.test' },
      };
      let saved: { id: string; details: Record<string, unknown>; expiresAt: string } | undefined;
      let saveFailure = true;
      let completionFailure = true;
      let resumeFailure = false;
      let expired = false;
      const workspace = {
        id,
        name: 'Sample studio',
        slug: 'sample-studio',
        status: 'provisioning',
        createdAt: '2026-10-11T00:00:00.000Z',
      };

      async function createContext(authenticated: boolean) {
        const context = await browser.newContext({ viewport: { width: 1280, height: 1100 }, reducedMotion: 'reduce' });
        await installTurnstileFixture(context);
        await context.route('**/v1/**', async route => {
          const path = new URL(route.request().url()).pathname;
          if (path === '/v1/auth/get-session') return route.fulfill({ json: authenticated ? session : null });
          if (path === '/v1/auth/options')
            return route.fulfill({ json: { turnstileSiteKey: 'fixture-site', google: true, magicLink: true } });
          if (path === '/v1/dev/sign-in-link') return route.fulfill({ status: 404, json: {} });
          if (path === '/v1/user/visit') return route.fulfill({ json: { firstSession: false } });
          if (path === '/v1/workspaces') return route.fulfill({ json: [] });
          if (path === `/v1/workspace-setups/${id}`)
            return route.fulfill({ json: { id, stage: 'reserved', error: null } });
          if (path === '/v1/onboarding/drafts') {
            const body = route.request().postDataJSON();
            saves.push(body);
            if (saveFailure)
              return route.fulfill({ status: 503, json: { error: 'Could not save the draft. Try again.' } });
            saved = {
              id,
              details: { ...body.details, slug: workspace.slug },
              expiresAt: '2099-01-01T00:00:00.000Z',
            };
            return route.fulfill({ json: saved });
          }
          if (path === '/v1/auth/sign-in/magic-link') {
            emails.push(route.request().postDataJSON());
            return route.fulfill({ json: { status: true } });
          }
          if (path === '/v1/auth/sign-in/social') {
            socials.push(route.request().postDataJSON());
            return route.fulfill({ status: 503, json: { message: 'Provider unavailable' } });
          }
          if (path === '/v1/onboarding/resume') {
            if (expired)
              return route.fulfill({
                status: 404,
                json: { error: 'This onboarding draft has expired or is unavailable. Start again.' },
              });
            if (resumeFailure) return route.fulfill({ status: 503, json: { error: 'Could not load saved details.' } });
            await new Promise(resolve => setTimeout(resolve, 120));
            return route.fulfill({ json: saved });
          }
          if (path === '/v1/onboarding/complete') {
            completions.push(route.request().postDataJSON());
            await new Promise(resolve => setTimeout(resolve, 150));
            if (completionFailure) return route.abort('connectionreset');
            return route.fulfill({ status: 202, json: workspace });
          }
          throw new Error(`Unexpected API request ${path}`);
        });
        return context;
      }

      const anonymous = await createContext(false);
      const page = await anonymous.newPage();
      page.setDefaultTimeout(15000);
      page.on('pageerror', error => errors.push(error.message));

      await page.goto(`${origin}/register`);
      assert.equal(await page.getByLabel('Workspace URL', { exact: true }).count(), 0);
      await page.getByLabel('Workspace name', { exact: true }).fill(workspace.name);
      await page.getByRole('button', { name: 'Next', exact: true }).click();

      await page.getByRole('heading', { name: 'What would you like to run?' }).waitFor();
      await page.getByLabel('Describe your operation').fill('Review supplier quotes');
      await page.getByRole('spinbutton').fill('15');
      await page.reload();
      await page.getByText('Step 2', { exact: true }).waitFor();
      assert.equal(await page.getByLabel('Describe your operation').inputValue(), 'Review supplier quotes');
      assert.equal(await page.getByRole('spinbutton').inputValue(), '15');
      await page.getByRole('button', { name: 'Run with sample data' }).click();
      await page.getByRole('heading', { name: 'Create your account' }).waitFor();
      await page.reload();
      await page.getByText(workspace.name, { exact: true }).waitFor();
      await page.getByText('Review supplier quotes', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Edit', exact: true }).click();
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      assert.equal(await page.getByLabel('Workspace name', { exact: true }).inputValue(), workspace.name);
      await page.getByRole('button', { name: 'Next', exact: true }).click();
      await page.getByRole('button', { name: 'Triage tickets' }).click();
      await page.reload();
      await page.getByRole('button', { name: 'Triage tickets', pressed: true }).waitFor();
      await page.getByRole('button', { name: 'Run with sample data' }).click();

      await page.getByRole('heading', { name: 'Create your account' }).waitFor();
      await page.getByLabel('Name', { exact: true }).fill('Sample user');
      await page.getByLabel('Email', { exact: true }).fill('sample@example.test');
      await page.getByText('Test verification widget').waitFor();
      await page.evaluate(() => (window as unknown as { challenge: { solve: () => void } }).challenge.solve());
      await page.getByText('Verification complete.', { exact: true }).waitFor();

      for (const width of [320, 375]) {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme: 'dark' });
        await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      }

      await page.setViewportSize({ width: 1280, height: 1100 });
      await page.emulateMedia({ colorScheme: 'light' });
      await page.getByRole('button', { name: 'Create workspace with email' }).click();
      await page.getByText('Could not save the draft. Try again.').waitFor();
      assert.equal(emails.length, 0, 'Do not start auth before the draft is durable');

      saveFailure = false;
      await page.getByText('Test verification widget').waitFor();
      await page.evaluate(() => (window as unknown as { challenge: { solve: () => void } }).challenge.solve());
      await page.getByRole('button', { name: 'Create workspace with email' }).click();
      await page.getByText('Check your email', { exact: true }).waitFor();
      assert.equal(saves[0]?.token, saves[1]?.token, 'An uncertain save reuses its token');

      assert.equal((saves[1]?.details.operation as { kind: string } | undefined)?.kind, 'support');
      assert.equal(saves[1]?.details.profile, undefined);

      const callback = emails[0]?.callbackURL ?? '';
      assert.equal(emails[0]?.newUserCallbackURL, callback);
      assert.equal(new URL(callback).hash, `#token=${saves[1]?.token}`);

      await page.getByRole('button', { name: 'Use a different email' }).click();
      await page.getByRole('button', { name: 'Continue with Google' }).click();
      await page.getByText('Google sign-in is unavailable. Please use an email link or try again later.').waitFor();
      assert.equal(socials[0]?.callbackURL, callback);
      assert.equal(socials[0]?.newUserCallbackURL, callback);
      assert.equal(saves.length, 2, 'Auth retries reuse a saved draft');
      await anonymous.close();

      const signedIn = await createContext(true);
      const resumed = await signedIn.newPage();
      resumed.setDefaultTimeout(15000);
      resumed.on('pageerror', error => errors.push(error.message));

      resumeFailure = true;
      await resumed.goto(callback);
      await resumed.getByText('Could not load saved details.').waitFor();
      resumeFailure = false;
      await resumed.getByRole('button', { name: 'Try again', exact: true }).click();
      await resumed.getByText('Test verification widget').waitFor();
      await resumed.evaluate(() => (window as unknown as { challenge: { solve: () => void } }).challenge.solve());
      await resumed.getByText('We could not confirm creation. Your saved details are safe. Try again.').waitFor();

      completionFailure = false;
      await resumed.getByText('Test verification widget').waitFor();
      await resumed.evaluate(() => (window as unknown as { challenge: { solve: () => void } }).challenge.solve());
      await resumed.getByRole('button', { name: 'Try again', exact: true }).dblclick();
      await resumed.waitForURL(
        url =>
          url.pathname === `/workspace-setups/${id}` &&
          url.searchParams.get('redirect') === `/${workspace.slug}/operations/${id}`,
      );
      assert.equal(completions.length, 2);
      assert.ok(completions.every(body => body.token === saves[0]?.token));

      await resumed.goto(callback);
      await resumed.getByText('Test verification widget').waitFor();
      await resumed.evaluate(() => (window as unknown as { challenge: { solve: () => void } }).challenge.solve());
      await resumed.waitForURL(
        url =>
          url.pathname === `/workspace-setups/${id}` &&
          url.searchParams.get('redirect') === `/${workspace.slug}/operations/${id}`,
      );
      assert.equal(completions.length, 3, 'Reload uses the same server-side creation identity');

      expired = true;
      await resumed.goto(callback);
      await resumed.getByRole('heading', { name: 'Start onboarding again' }).waitFor();
      assert.equal(await resumed.getByRole('link', { name: 'Create a workspace', exact: true }).count(), 1);
      assert.deepEqual(errors, []);
      await signedIn.close();
    } finally {
      await browser.close();
      await server.close();
    }
  },
);

test(
  'signed-in new workspace flow opens the private operation without provisioning an unrelated agent',
  { timeout: 90000 },
  async () => {
    const server = await createServer({ server: { host: '127.0.0.1', port: 0 } });
    await server.listen();
    const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
    const browser = await chromium.launch({ headless: true });
    try {
      const errors: string[] = [];
      const creations: Array<Record<string, unknown>> = [];
      const choices: Array<{ workspaceId: string; operation: { kind: string } }> = [];
      const unexpectedWrites: string[] = [];

      const workspaceId = '33333333-3333-4333-8333-333333333333';
      const draftId = '55555555-5555-4555-8555-555555555555';
      const soulRev = 'a'.repeat(40);
      const session = {
        session: { id: 'session', expiresAt: '2099-01-01T00:00:00.000Z' },
        user: { id: '22222222-2222-4222-8222-222222222222', name: 'Sample user', email: 'sample@example.test' },
      };
      const createdWorkspace = {
        id: workspaceId,
        name: 'Launch Lab',
        slug: 'launch-lab',
        status: 'ready',
        soulCommit: soulRev,
        createdAt: '2026-10-11T00:00:00.000Z',
      };

      const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, reducedMotion: 'reduce' });
      await installTurnstileFixture(context);
      await context.route('**/v1/**', async route => {
        const path = new URL(route.request().url()).pathname;
        const method = route.request().method();
        if (path === '/v1/auth/get-session') return route.fulfill({ json: session });
        if (path === '/v1/auth/options')
          return route.fulfill({ json: { turnstileSiteKey: 'fixture-site', google: false, magicLink: true } });
        if (path === '/v1/user/visit') return route.fulfill({ json: { firstSession: false } });
        if (path === '/v1/workspaces' && method === 'GET') return route.fulfill({ json: [createdWorkspace] });
        if (path === '/v1/onboarding/drafts' && method === 'POST') {
          const body = route.request().postDataJSON();
          creations.push(body.details);
          return route.fulfill({
            json: {
              id: draftId,
              details: { ...body.details, slug: createdWorkspace.slug },
              expiresAt: '2099-01-01T00:00:00.000Z',
            },
          });
        }
        if (path === '/v1/onboarding/complete' && method === 'POST') {
          return route.fulfill({ status: 201, json: createdWorkspace });
        }
        if (path === '/v1/onboarding/preferences' && method === 'POST') {
          choices.push(route.request().postDataJSON());
          return route.fulfill({ json: { saved: true } });
        }
        if (path === `/v1/workspaces/${createdWorkspace.slug}`) return route.fulfill({ json: createdWorkspace });
        if (path.endsWith('/governance/me')) return route.fulfill({ json: ownMembership });
        if (path === `/v1/workspaces/${createdWorkspace.slug}/operation-drafts` && method === 'GET') {
          const definition = choices[0]?.operation;
          const cases = [
            { record: 'Invoice 4082', outcome: 'Draft reminder', explanation: '14 days overdue.' },
            { record: 'Invoice 4083', outcome: 'Hold for finance', explanation: 'The customer disputes this invoice.' },
          ];
          return route.fulfill({
            json: {
              drafts: [{ id: draftId, revision: 1, definition, preview: { definition, cases }, previousPreview: null }],
              remaining: 2,
              approvalRequired: false,
            },
          });
        }
        if (method !== 'GET' && (path.includes('/agents/') || path.endsWith('/bud/onboarding')))
          unexpectedWrites.push(path);
        return route.fulfill({ json: {} });
      });

      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      page.on('pageerror', error => errors.push(error.message));

      await page.goto(`${origin}/create-workspace`);
      assert.equal(await page.getByLabel('Workspace URL', { exact: true }).count(), 0);
      await page.getByLabel('Workspace name', { exact: true }).fill('Launch Lab');
      await page.getByText('Test verification widget').waitFor();
      await page.evaluate(() => (window as unknown as { challenge: { solve: () => void } }).challenge.solve());
      const started = page.waitForRequest(request => request.url().endsWith('/v1/onboarding/complete'));
      await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
      await started;
      assert.equal(choices.length, 0);
      await page.getByRole('button', { name: 'Follow up on overdue invoices' }).click();
      await page.getByRole('button', { name: 'Run with sample data' }).click();

      await page.waitForURL(url => url.pathname === `/${createdWorkspace.slug}/operations/${draftId}`);
      await page.getByText('Private draft', { exact: true }).waitFor();
      await page.getByRole('heading', { name: 'Follow up on overdue invoices' }).waitFor();
      const cases = page.getByRole('list', { name: 'Sample cases' });
      await cases.getByText('Draft reminder').waitFor();
      await cases.getByText('Hold for finance').waitFor();
      assert.equal(creations.length, 1);
      assert.equal(creations[0]?.name, 'Launch Lab');
      assert.equal('slug' in (creations[0] ?? {}), false, 'Slug is auto-generated on the server');
      assert.equal(creations[0]?.operation, undefined);
      assert.equal(choices.length, 1);
      assert.equal(choices[0]?.workspaceId, workspaceId);
      assert.equal(choices[0]?.operation.kind, 'invoices');
      assert.equal(creations[0]?.profile, undefined);
      assert.deepEqual(unexpectedWrites, []);
      assert.deepEqual(errors, []);
      await context.close();
    } finally {
      await browser.close();
      await server.close();
    }
  },
);
