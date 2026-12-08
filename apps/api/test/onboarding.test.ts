import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createWorkspaceSchema } from '@tulipfarm/workspaces/contracts';
import { registerOnboarding } from '../src/onboarding.ts';
import { registerAbuseHooks } from '../src/abuse.ts';

test('anonymous URL checks reveal only availability and use creation slug validation', async t => {
  const queries = [];
  const pool = {
    async query(sql, values) {
      queries.push({ sql, values });
      return { rows: [{ taken: values[0] !== 'free-studio' }] };
    },
  };
  const app = Fastify();
  t.after(() => app.close());
  registerOnboarding(app, { auth: { api: {} }, pool }, undefined, async () => {});
  const check = slug => app.inject({ method: 'POST', url: '/onboarding/availability', payload: { slug } });
  for (const slug of ['taken-studio', 'another-studio', 'free-studio']) {
    const response = await check(slug);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { available: slug === 'free-studio' });
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.deepEqual(queries.at(-1).values, [slug]);
  }
  for (const slug of ['Taken-Studio', ' taken-studio ', 'login', 'LOGIN', 'a', 'two--hyphens', 'a'.repeat(49)]) {
    assert.equal(createWorkspaceSchema.shape.slug.safeParse(slug).success, false);
    const count = queries.length;
    assert.equal((await check(slug)).statusCode, 400, slug);
    assert.equal(queries.length, count, 'Invalid slugs must not reach storage');
  }
});

test('URL checks use a separate per-IP budget and can be retried after throttling', async t => {
  const hits = new Map();
  const policies = [];
  let queries = 0;
  const app = Fastify();
  t.after(() => app.close());
  const auth = { api: { getSession: async () => null } };
  registerAbuseHooks(
    app,
    async (policy, identity) => {
      policies.push(policy);
      const current = (hits.get(identity) ?? 0) + 1;
      hits.set(identity, current);
      return current > policy.max ? 60 : null;
    },
    auth,
  );
  app.register(
    async routes =>
      registerOnboarding(
        routes,
        {
          auth,
          pool: {
            async query() {
              queries++;
              return { rows: [{ taken: false }] };
            },
          },
        },
        undefined,
        async () => {},
      ),
    { prefix: '/v1' },
  );
  const check = remoteAddress =>
    app.inject({
      method: 'POST',
      url: '/v1/onboarding/availability',
      remoteAddress,
      payload: { slug: 'free-studio' },
    });
  assert.equal((await check('192.0.2.1')).statusCode, 200);
  const policy = policies[0];
  assert.equal(policy.name, 'onboarding-availability');
  assert.equal(policy.windowMs, 60_000);
  for (let index = 1; index < policy.max; index++) assert.equal((await check('192.0.2.1')).statusCode, 200);
  const blocked = await check('192.0.2.1');
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.headers['retry-after'], '60');
  assert.equal(queries, policy.max, 'Throttled checks must not reach storage');
  assert.equal((await check('192.0.2.2')).statusCode, 200);
  hits.clear();
  assert.equal((await check('192.0.2.1')).statusCode, 200);
});

test('website lookup accepts only a homepage whose domain matches the business name', async () => {
  const { matchesName } = await import('../src/onboarding-website.ts');
  assert.equal(matchesName('www.haldiram.com', 'Haldiram'), true);
  assert.equal(matchesName('basecamp.com', 'Basecamp'), true);
  assert.equal(matchesName('shop.acme.co.uk', 'Acme Ltd'), true);
  assert.equal(matchesName('www.chaipoint.com', 'Chai Point'), true);
  assert.equal(matchesName('www.linkedin.com', 'LinkedIn'), false, 'Directories are never a business website');
  assert.equal(matchesName('example.com', 'Basecamp'), false);
  assert.equal(matchesName('ab.com', 'AB'), false, 'Too short to match safely');
});

test('model turns move one stage at a time, except that follow-ups are optional', async () => {
  const { applyModelTurn } = await import('../src/onboarding-interviewer.ts');
  const { emptyOnboardingProfile } = await import('@tulipfarm/workspaces/onboarding-interview');
  const turn = next_stage => ({
    reply: 'Okay.',
    site_summary: null,
    goal_id: null,
    goal_text: null,
    about: null,
    persona: null,
    answer: null,
    next_stage,
    suggestions: [],
    agents: [],
  });
  const request = (stage, kind = 'message') => ({
    message: 'Hello',
    kind,
    stage,
    profile: emptyOnboardingProfile,
    workspaceName: 'Basecamp',
    visitorName: null,
  });
  assert.equal(applyModelTurn(request('about', 'open'), turn('agents')).stage, 'about');
  assert.equal(applyModelTurn(request('about'), turn('agents')).stage, 'goal');
  assert.equal(applyModelTurn(request('goal'), turn('agents')).stage, 'agents');
  assert.equal(applyModelTurn(request('goal'), turn('signup')).stage, 'agents');
  assert.ok(applyModelTurn(request('goal'), turn('agents')).agents.length > 0, 'Agents fall back to the goal');
});

test('Bud continues the chat with the picked agents and remembers the business', async () => {
  const { onboardingSeed } = await import('../src/onboarding-continuation.ts');
  const { emptyOnboardingProfile } = await import('@tulipfarm/workspaces/onboarding-interview');
  const seed = onboardingSeed({
    workspaceName: 'Basecamp',
    messages: [
      { role: 'assistant', content: 'Hi Asha.' },
      { role: 'user', content: 'We make project software.' },
    ],
    profile: {
      ...emptyOnboardingProfile,
      about: 'We make project software.',
      website: 'https://basecamp.com/',
      goal: { id: 'customer-messages', text: 'Answer support emails' },
      selectedAgents: ['email-replies', 'customer-list'],
    },
  });
  assert.equal(seed.messages.length, 2);
  assert.match(seed.welcome, /Let’s build Email replies and Customer list, starting with Email replies\./);
  assert.match(
    seed.request,
    /^Build the Email replies agent for Basecamp\. .* After that, I also want Customer list\.$/,
  );
  assert.match(seed.memory, /About Basecamp: We make project software\./);
  assert.match(seed.memory, /What I want agents to help with first: Answer support emails/);

  const none = onboardingSeed({ workspaceName: 'Basecamp', messages: [], profile: emptyOnboardingProfile });
  assert.equal(none.request, null, 'Nothing is built for them without a pick');
  assert.equal(none.memory, '');

  const goalFallback = onboardingSeed({
    workspaceName: 'Basecamp',
    messages: [{ role: 'user', content: 'Track vendor invoices in Stripe and Slack' }],
    profile: {
      ...emptyOnboardingProfile,
      goal: { id: 'other', text: 'Track vendor invoices automatically' },
    },
  });
  assert.match(goalFallback.welcome, /Let’s set this up for Basecamp\./);
  assert.match(
    goalFallback.request ?? '',
    /Continue setting up what I asked for during onboarding for Basecamp: Track vendor invoices automatically/,
  );

  const messageFallback = onboardingSeed({
    workspaceName: 'Basecamp',
    messages: [
      { role: 'assistant', content: 'Hi!' },
      { role: 'user', content: 'Manage my calendar and prep me for upcoming meetings' },
    ],
    profile: emptyOnboardingProfile,
  });
  assert.match(messageFallback.request ?? '', /Manage my calendar and prep me for upcoming meetings/);
});

test('onboarding website note formats crawled and pre-indexed website data', async () => {
  const { onboardingWebsiteNote } = await import('../src/onboarding-continuation.ts');
  const { emptyOnboardingProfile } = await import('@tulipfarm/workspaces/onboarding-interview');

  assert.equal(
    onboardingWebsiteNote({ workspaceName: 'Basecamp', messages: [], profile: emptyOnboardingProfile }),
    null,
  );

  const fromCrawl = onboardingWebsiteNote(
    {
      workspaceName: 'Basecamp',
      messages: [],
      profile: { ...emptyOnboardingProfile, website: 'https://basecamp.com/' },
    },
    {
      companyName: 'Basecamp',
      website: 'https://basecamp.com/',
      summary: 'Project management and team communication software.',
      facts: [
        {
          label: 'Product',
          detail: 'Basecamp tracks projects, messages, and schedules.',
          sourceUrl: 'https://basecamp.com/',
        },
      ],
      pages: [{ url: 'https://basecamp.com/', title: 'Basecamp Home' }],
      indexedContext: 'Project management software.',
    },
  );
  assert.ok(fromCrawl);
  assert.equal(fromCrawl.title, 'Basecamp — Website overview');
  assert.match(fromCrawl.text, /## Key facts/);
  assert.match(fromCrawl.text, /Basecamp tracks projects/);
  assert.match(fromCrawl.text, /\[Basecamp Home\]\(https:\/\/basecamp\.com\/\)/);

  const fromSite = onboardingWebsiteNote({
    workspaceName: 'Basecamp',
    messages: [],
    profile: {
      ...emptyOnboardingProfile,
      website: 'https://basecamp.com/',
      about: 'Project software company.',
      site: 'Builds Basecamp for small teams.',
    },
  });
  assert.ok(fromSite);
  assert.match(fromSite.text, /Website: https:\/\/basecamp\.com\//);
  assert.match(fromSite.text, /Builds Basecamp for small teams\./);
});

test('Bud onboarding seeds workspace Knowledge in background for fast and completed website crawls', async t => {
  const { registerBud } = await import('../src/bud.ts');
  const { emptyOnboardingProfile } = await import('@tulipfarm/workspaces/onboarding-interview');
  const workspaceId = '11111111-1111-4111-8111-111111111111';
  const userId = '22222222-2222-4222-8222-222222222222';
  const budState = {
    conversationId: '33333333-3333-4333-8333-333333333333',
    onboarding: 'active' as const,
    bubblesEnabled: true,
    outputStyle: 'plain' as const,
    outputStyleCustom: null,
    snoozedUntil: null,
    nudge: null,
    preferences: [],
  };

  const makeHarness = (profile: typeof emptyOnboardingProfile) => {
    const savedNotes: Array<{ workspaceId: string; userId: string; input: unknown }> = [];
    const crawlCalls: unknown[] = [];
    let resolveSaved: (() => void) | null = null;
    const saved = new Promise<void>(resolve => {
      resolveSaved = resolve;
    });
    const client = {
      async query(sql: string) {
        if (sql.toLowerCase().includes('from app.onboarding_profiles')) {
          return {
            rows: [
              {
                name: 'Basecamp',
                profile,
                messages: [{ role: 'user', content: 'Manage my calendar' }],
              },
            ],
          };
        }
        return { rows: [] };
      },
      release() {},
    };
    const pool = {
      async connect() {
        return client;
      },
    };
    const app = Fastify();
    registerBud(app, {
      auth: { api: { getSession: async () => ({ user: { id: userId } }) } } as never,
      service: {
        read: async () => budState,
        command: async () => budState,
        continueOnboarding: async () => budState,
      } as never,
      pool: pool as never,
      knowledge: {
        save: async (wsId, uId, input) => {
          savedNotes.push({ workspaceId: wsId, userId: uId, input });
          resolveSaved?.();
          return {} as never;
        },
      },
      crawlWebsite: async input => {
        crawlCalls.push(input);
        return {
          companyName: 'Basecamp',
          website: input.website,
          summary: 'Team collaboration tool.',
          facts: [{ label: 'Focus', detail: 'Async project work.' }],
          pages: [{ url: input.website, title: 'Home' }],
          indexedContext: 'Team collaboration tool.',
        };
      },
    });
    return { app, savedNotes, crawlCalls, saved };
  };

  const fastSignIn = makeHarness({
    ...emptyOnboardingProfile,
    website: 'https://basecamp.com/',
  });
  t.after(() => fastSignIn.app.close());
  const fastResponse = await fastSignIn.app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/bud/onboarding`,
    headers: { origin: 'http://localhost:5173' },
  });
  assert.equal(fastResponse.statusCode, 200, fastResponse.body);
  await fastSignIn.saved;
  assert.equal(fastSignIn.crawlCalls.length, 1, 'Fast sign-in crawls the website in background');
  assert.equal(fastSignIn.savedNotes.length, 1);
  assert.match(JSON.stringify(fastSignIn.savedNotes[0].input), /Team collaboration tool\./);

  const alreadyLearned = makeHarness({
    ...emptyOnboardingProfile,
    website: 'https://basecamp.com/',
    site: 'Already learned during onboarding.',
  });
  t.after(() => alreadyLearned.app.close());
  const learnedResponse = await alreadyLearned.app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/bud/onboarding`,
    headers: { origin: 'http://localhost:5173' },
  });
  assert.equal(learnedResponse.statusCode, 200, learnedResponse.body);
  await alreadyLearned.saved;
  assert.equal(alreadyLearned.crawlCalls.length, 0, 'Pre-indexed site skips redundant crawl');
  assert.equal(alreadyLearned.savedNotes.length, 1);
  assert.match(JSON.stringify(alreadyLearned.savedNotes[0].input), /Already learned during onboarding\./);

  const failedApp = Fastify();
  t.after(() => failedApp.close());
  let resolveFailedSave: (() => void) | null = null;
  const failedSaveDone = new Promise<void>(resolve => {
    resolveFailedSave = resolve;
  });
  const failedNotes: unknown[] = [];
  registerBud(failedApp, {
    auth: { api: { getSession: async () => ({ user: { id: userId } }) } } as never,
    service: {
      read: async () => budState,
      command: async () => budState,
      continueOnboarding: async () => budState,
    } as never,
    pool: {
      async connect() {
        return {
          async query(sql: string) {
            if (sql.toLowerCase().includes('from app.onboarding_profiles')) {
              return {
                rows: [
                  {
                    name: 'Basecamp',
                    profile: {
                      ...emptyOnboardingProfile,
                      website: 'https://basecamp.com/',
                      about: 'Project software for small teams.',
                    },
                    messages: [{ role: 'user', content: 'Manage my calendar' }],
                  },
                ],
              };
            }
            return { rows: [] };
          },
          release() {},
        };
      },
    } as never,
    knowledge: {
      save: async (_wsId, _uId, input) => {
        failedNotes.push(input);
        resolveFailedSave?.();
        return {} as never;
      },
    },
    crawlWebsite: async () => {
      throw new Error('crawl timed out');
    },
  });
  const failedResponse = await failedApp.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/bud/onboarding`,
    headers: { origin: 'http://localhost:5173' },
  });
  assert.equal(failedResponse.statusCode, 200, failedResponse.body);
  await failedSaveDone;
  assert.equal(failedNotes.length, 1, 'Fallback profile note is still saved when crawl fails');
  assert.match(JSON.stringify(failedNotes[0]), /Project software for small teams\./);
});

test('saveOnboarding retries cleanly when slug is omitted and JSONB reorders keys', async () => {
  const { saveOnboarding, OnboardingConflict } = await import('@tulipfarm/workspaces/onboarding');
  const { emptyOnboardingProfile } = await import('@tulipfarm/workspaces/onboarding-interview');
  const token = 'a'.repeat(64);
  let storedRow: { id: string; details: unknown; expires_at: Date } | null = null;
  let slugChecks = 0;
  const pool = {
    async query(sql: string, values?: unknown[]) {
      if (sql.includes('FROM app.workspaces WHERE slug')) {
        slugChecks++;
        return { rows: [{ taken: false }] };
      }
      if (sql.startsWith('SELECT * FROM app.onboarding_drafts')) {
        return { rows: storedRow ? [storedRow] : [] };
      }
      if (sql.startsWith('INSERT INTO app.onboarding_drafts')) {
        const details = values?.[1] as Record<string, unknown>;
        storedRow = {
          id: '44444444-4444-4444-8444-444444444444',
          details: {
            slug: details.slug,
            name: details.name,
            autoSlug: details.autoSlug,
            profile: details.profile,
            messages: details.messages,
            accountType: details.accountType,
          },
          expires_at: new Date(Date.now() + 3600_000),
        };
        return { rows: [storedRow] };
      }
      return { rows: [] };
    },
  };

  const payload = {
    name: 'Acme Dental',
    accountType: 'business' as const,
    messages: [{ role: 'user' as const, content: 'Manage my calendar' }],
    profile: { ...emptyOnboardingProfile, about: 'Dental studio' },
  };
  const first = await saveOnboarding(pool as never, token, payload);
  assert.equal(first.details.slug, 'acme-dental');
  assert.equal(first.details.autoSlug, true);
  assert.equal(slugChecks, 1);

  const retry = await saveOnboarding(pool as never, token, payload);
  assert.equal(retry.id, first.id);
  assert.equal(retry.details.slug, 'acme-dental');
  assert.equal(slugChecks, 1, 'Retry does not run extra slug queries');

  await assert.rejects(
    () => saveOnboarding(pool as never, token, { ...payload, name: 'Different Name' }),
    OnboardingConflict,
  );
});
