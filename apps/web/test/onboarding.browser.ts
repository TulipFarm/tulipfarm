import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBuiltAppServer as createServer } from './built-app.fixture.ts';
import { chromium } from 'playwright';
import { installTurnstileFixture } from './turnstile-fixture.ts';

test(
  'fresh-user guided onboarding omits workspace URL, saves profile choices, resumes on another device, and recovers without duplicate creation',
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

      await page.getByRole('heading', { name: 'What will you be working on most?' }).waitFor();
      await page.getByText('Engineering', { exact: true }).click();
      await page.reload();
      await page.getByText('Step 2', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Next (1 selected)' }).click();

      await page.getByRole('heading', { name: 'What do you use every day?' }).waitFor();
      await page.getByText('GitHub', { exact: true }).click();
      await page.getByText('Slack', { exact: true }).click();
      await page.reload();
      await page.getByRole('button', { name: 'Next (2 selected)' }).click();
      await page.getByRole('button', { name: 'Draft a GitHub issue' }).click();
      await page.getByRole('heading', { name: 'Create your account' }).waitFor();
      await page.reload();
      await page.getByText(workspace.name, { exact: true }).waitFor();
      await page.getByText('Draft a GitHub issue', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Edit', exact: true }).click();
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await page.getByText('GitHub', { exact: true }).click();
      await page.getByRole('button', { name: 'Next (1 selected)' }).click();
      await page.getByRole('button', { name: 'Draft a bug report' }).waitFor();
      assert.equal(await page.getByText('Draft a GitHub issue').count(), 0);
      await page.getByRole('button', { name: 'Back', exact: true }).click();
      await page.getByText('Slack', { exact: true }).click();
      await page.getByText('GitHub', { exact: true }).click();
      await page.getByText('Slack', { exact: true }).click();
      await page.getByRole('button', { name: 'Next (2 selected)' }).click();
      await page.getByRole('button', { name: 'Set up an agent instead' }).click();

      await page.getByRole('heading', { name: 'Create your first agent' }).waitFor();
      await page.getByRole('button', { name: 'Get started' }).click();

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

      const profile = (
        saves[1]?.details as { profile?: { workAreas?: string[]; tools?: string[]; firstAgent?: { name?: string } } }
      )?.profile;
      assert.deepEqual(profile?.workAreas, ['engineering']);
      assert.deepEqual(profile?.tools, ['github', 'slack']);
      assert.ok(profile?.firstAgent?.name);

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
      await resumed.getByRole('heading', { name: /^Starting / }).waitFor();
      assert.equal(new URL(resumed.url()).pathname, '/onboarding');
      assert.equal(completions.length, 2);
      assert.ok(completions.every(body => body.token === saves[0]?.token));

      await resumed.reload();
      await resumed.getByText('Test verification widget').waitFor();
      await resumed.evaluate(() => (window as unknown as { challenge: { solve: () => void } }).challenge.solve());
      await resumed.getByRole('heading', { name: /^Starting / }).waitFor();
      assert.equal(new URL(resumed.url()).pathname, '/onboarding');
      assert.equal(completions.length, 3, 'Reload uses the same server-side creation identity');

      expired = true;
      await resumed.reload();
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
  'signed-in new workspace flow creates a slug-free workspace, seeds memory, and launches the first agent',
  { timeout: 90000 },
  async () => {
    const server = await createServer({ server: { host: '127.0.0.1', port: 0 } });
    await server.listen();
    const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
    const browser = await chromium.launch({ headless: true });
    try {
      const errors: string[] = [];
      const creations: Array<Record<string, unknown>> = [];
      let memorySeeded = false;
      let agentSaved = false;
      let agentEnrolled = false;
      let agentActivated = false;
      let createdAgentId = '';

      const workspaceId = '33333333-3333-4333-8333-333333333333';
      const commandId = '55555555-5555-4555-8555-555555555555';
      const activationId = '66666666-6666-4666-8666-666666666666';
      const soulRev = 'a'.repeat(40);
      const defRev = 'b'.repeat(64);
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
              id: workspaceId,
              details: { ...body.details, slug: createdWorkspace.slug },
              expiresAt: '2099-01-01T00:00:00.000Z',
            },
          });
        }
        if (path === '/v1/onboarding/complete' && method === 'POST') {
          return route.fulfill({ status: 201, json: createdWorkspace });
        }
        if (path === `/v1/workspaces/${createdWorkspace.slug}`) return route.fulfill({ json: createdWorkspace });
        if (path === `/v1/workspaces/${workspaceId}/bud/onboarding` && method === 'POST') {
          memorySeeded = true;
          return route.fulfill({ json: { ok: true } });
        }
        if (path === `/v1/workspaces/${workspaceId}/agents/authoring-context` && method === 'GET') {
          return route.fulfill({
            json: {
              currentSoulRevision: soulRev,
              teams: [],
              builtinSkills: [],
            },
          });
        }
        const saveMatch = path.match(new RegExp(`^/v1/workspaces/${workspaceId}/agents/([^/]+)$`));
        if (saveMatch && method === 'PUT') {
          createdAgentId = saveMatch[1] ?? '';
          agentSaved = true;
          return route.fulfill({
            json: {
              commandId,
              agentId: createdAgentId,
              status: 'accepted',
              savedRevision: soulRev,
            },
          });
        }
        if (saveMatch && method === 'GET') {
          return route.fulfill({
            json: {
              id: createdAgentId,
              name: 'Bug & PR Triage',
              owningTeamId: null,
              savedRevision: soulRev,
              definitionRevision: defRev,
              definition: { name: 'Bug & PR Triage', instructions: 'Triage issues', tools: [] },
              capabilities: [],
              activations: [],
            },
          });
        }
        if (path === `/v1/workspaces/${workspaceId}/agents/${createdAgentId}/policy` && method === 'GET') {
          return route.fulfill({
            json: {
              version: 1,
              owningTeamId: null,
              grants: [],
              personGrants: [],
              enrollment: [],
              enabled: false,
              limits: [],
            },
          });
        }
        if (path === `/v1/workspaces/${workspaceId}/agents/${createdAgentId}/enrollment` && method === 'PUT') {
          agentEnrolled = true;
          return route.fulfill({ json: { ok: true } });
        }
        if (path === `/v1/workspaces/${workspaceId}/agents/${createdAgentId}/activations` && method === 'POST') {
          agentActivated = true;
          return route.fulfill({ json: { activationId } });
        }
        return route.fulfill({ json: {} });
      });

      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      page.on('pageerror', error => errors.push(error.message));

      await page.setViewportSize({ width: 1280, height: 660 });
      await page.goto(`${origin}/create-workspace`);
      assert.equal(await page.getByLabel('Workspace URL', { exact: true }).count(), 0);
      await page.getByLabel('Workspace name', { exact: true }).fill('Launch Lab');
      const attempts: number[] = [];
      await page.route('**/v1/onboarding/drafts', route => {
        attempts.push(Date.now());
        return route.fulfill({ status: 503, json: { error: 'abuse-protection-unavailable' } });
      });
      const create = page.getByRole('button', { name: 'Create workspace', exact: true });
      await page.getByText('Test verification widget').waitFor();
      await page.evaluate(() => (window as unknown as { challenge: { solve: () => void } }).challenge.solve());
      await create.click();
      await page.getByText('Retrying in 5 seconds.').waitFor();
      await page.getByText(/We couldn’t create your workspace right now/).waitFor();
      assert.equal(attempts.length, 2);
      assert.ok(attempts[1]! - attempts[0]! >= 4900);
      await page.unroute('**/v1/onboarding/drafts');
      let preferences: Record<string, unknown> | undefined;
      await page.route('**/v1/onboarding/preferences', route => {
        preferences = route.request().postDataJSON();
        return route.fulfill({ json: { saved: true } });
      });
      await page.getByText('Test verification widget').waitFor();
      await page.evaluate(() => (window as unknown as { challenge: { solve: () => void } }).challenge.solve());
      const started = page.waitForRequest('**/v1/onboarding/complete');
      await create.click();
      await started;

      await page.getByText('Engineering', { exact: true }).click();
      await page.getByRole('button', { name: 'Next (1 selected)' }).click();

      await page.getByText('GitHub', { exact: true }).click();
      await page.getByText('Slack', { exact: true }).click();
      await page.getByRole('button', { name: 'Next (2 selected)' }).click();
      const issue = page.getByRole('button', { name: 'Draft a GitHub issue' });
      assert.equal(await issue.isEnabled(), true);
      assert.ok((await issue.locator('..').boundingBox())!.height >= 48);
      assert.equal(await page.getByRole('button', { name: 'Draft a launch post for Slack' }).isEnabled(), true);
      await page.getByRole('button', { name: 'Set up an agent instead' }).click();

      await page.getByRole('heading', { name: 'Create your first agent' }).waitFor();
      await page.getByRole('button', { name: 'Launch agent' }).click();

      await page.waitForURL(url => url.pathname.startsWith(`/${createdWorkspace.slug}/agents/`));
      assert.equal(creations.length, 1);
      assert.equal(creations[0]?.name, 'Launch Lab');
      assert.equal('slug' in (creations[0] ?? {}), false, 'Slug is auto-generated on the server');
      assert.equal(preferences?.workspaceId, workspaceId);
      const profile = preferences?.profile as {
        workAreas?: string[];
        tools?: string[];
        firstAgent?: { name?: string };
      };
      assert.deepEqual(profile?.workAreas, ['engineering']);
      assert.deepEqual(profile?.tools, ['github', 'slack']);
      assert.ok(profile?.firstAgent?.name);
      assert.equal(memorySeeded, true);
      assert.equal(agentSaved, true);
      assert.equal(agentEnrolled, true);
      assert.equal(agentActivated, true);
      assert.deepEqual(errors, []);
      await context.close();
    } finally {
      await browser.close();
      await server.close();
    }
  },
);
