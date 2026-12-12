import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { fallbackRecommendations } from '@tulipfarm/recommendations';
import type { CoachState } from '@tulipfarm/recommendations/coach-contracts';
import { chatCatalog } from './chat-catalog.fixture.ts';
import { membership, credits } from './chat-query.fixture.ts';

test(
  'Sidebar coach renders dynamic starter, visual choice popover, entity deep-links, inline questions, and collapsed rail',
  { timeout: 180000 },
  async () => {
    const port = Number(process.env.COACH_PORT ?? 5329);
    const origin = `http://127.0.0.1:${port}`;
    const vite = spawn(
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
        if (
          await fetch(origin).then(
            response => response.ok,
            () => false,
          )
        )
          break;
        assert.ok(attempt < 200 && vite.exitCode === null, 'Vite starts');
        await delay(100);
      }
      browser = await chromium.launch({
        headless: process.env.CHAT_BROWSER_HEADED !== '1',
        args: ['--enable-unsafe-swiftshader'],
      });
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.setDefaultTimeout(15000);
      const errors: string[] = [];
      const coachCalls: { path: string; body: unknown }[] = [];
      const googleBegins: string[] = [];
      page.on('pageerror', error => errors.push(String(error)));

      await page.addInitScript(() => {
        const streams: EventTarget[] = [];
        window.EventSource = class extends EventTarget {
          readyState = 0;
          url: string;
          constructor(url: string | URL) {
            super();
            this.url = String(url);
            streams.push(this);
            setTimeout(() => {
              if (this.readyState !== 2) {
                this.readyState = 1;
                this.dispatchEvent(new Event('open'));
              }
            }, 0);
          }
          close() {
            this.readyState = 2;
          }
        } as unknown as typeof EventSource;
        (window as unknown as Record<string, unknown>).coachEvent = (data: Record<string, unknown>) => {
          for (const stream of streams) {
            const s = stream as unknown as { readyState: number; url: string };
            if (s.readyState === 1 && s.url.endsWith('/recommendations/events')) {
              stream.dispatchEvent(new MessageEvent(String(data.kind), { data: JSON.stringify(data) }));
            }
          }
        };
      });

      const workspace = {
        id: randomUUID(),
        slug: 'acme',
        name: 'Acme',
        status: 'ready',
        createdAt: new Date().toISOString(),
        soulCommit: 'a'.repeat(40),
      };
      const agentId = randomUUID();

      const starterState: CoachState = {
        mode: 'starter',
        progress: { completed: 1, total: 3 },
        starter: [
          {
            id: 'connect-google-workspace',
            label: 'Connect your Google apps',
            completed: false,
            card: {
              id: 'connect-google-workspace',
              fingerprint: '1'.repeat(64),
              kind: 'action',
              title: 'Connect your Google Workspace',
              description: 'Pick which Google apps to connect first.',
              visual: 'google',
              brands: ['gmail', 'google-calendar', 'google-drive'],
              ctaLabel: 'Connect Google',
              choices: [
                {
                  id: 'connect-gmail',
                  label: 'Connect Gmail',
                  description: 'Read threads and draft replies.',
                  visual: 'inbox',
                  brands: ['gmail'],
                  action: { kind: 'connect', provider: 'google', googleApp: 'gmail' },
                },
                {
                  id: 'connect-calendar',
                  label: 'Connect Google Calendar',
                  description: 'Brief you before upcoming meetings.',
                  visual: 'google',
                  brands: ['google-calendar'],
                  action: { kind: 'connect', provider: 'google', googleApp: 'calendar' },
                },
                {
                  id: 'connect-drive',
                  label: 'Connect Google Drive',
                  description: 'Search and reference your docs.',
                  visual: 'knowledge',
                  brands: ['google-drive'],
                  action: { kind: 'connect', provider: 'google', googleApp: 'drive' },
                },
              ],
            },
          },
          {
            id: 'create-first-agent',
            label: 'Create your first agent',
            completed: true,
            card: {
              id: 'create-first-agent',
              fingerprint: '2'.repeat(64),
              kind: 'action',
              title: 'Create your first agent',
              description: 'Give an agent a job.',
              visual: 'agent',
              brands: [],
              ctaLabel: 'Create agent',
              action: { kind: 'open', destination: 'agents' },
            },
          },
          {
            id: 'agent-slack-alert',
            label: 'Notify Slack for Ticket Agent',
            completed: false,
            card: {
              id: 'agent-slack-alert',
              fingerprint: '3'.repeat(64),
              kind: 'action',
              title: 'Add Slack updates to Ticket Agent',
              description: 'Route Ticket Agent updates to a Slack channel.',
              visual: 'channels',
              brands: ['slack'],
              ctaLabel: 'Open Slack setup',
              action: { kind: 'open', destination: 'agents', entityId: agentId, tab: 'slack' },
            },
          },
        ],
        card: null,
        cards: [],
        cooldownUntil: null,
        signals: { signedInWithGoogle: true, emailDomainKind: 'business' },
      };

      const questionCard: NonNullable<CoachState['card']> = {
        id: 'ask-primary-focus',
        fingerprint: '4'.repeat(64),
        kind: 'question',
        title: 'What are you focused on here?',
        description: 'Pick one so suggestions match how you work.',
        visual: 'agent',
        brands: [],
        choices: [
          {
            id: 'focus-eng',
            label: 'Engineering',
            action: { kind: 'answer', topic: 'focus', value: 'Engineering and PR workflows' },
          },
          {
            id: 'focus-ops',
            label: 'Operations',
            action: { kind: 'answer', topic: 'focus', value: 'Team operations' },
          },
        ],
      };

      const slackCard: NonNullable<CoachState['card']> = {
        id: 'agent-slack-alert',
        fingerprint: '5'.repeat(64),
        kind: 'action',
        title: 'Connect Ticket Agent to Slack',
        description: 'Pick a Slack channel so teammates can @mention Ticket Agent directly.',
        visual: 'channels',
        brands: ['slack'],
        ctaLabel: 'Pick channel',
        action: { kind: 'bind-slack', agentId, agentName: 'Ticket Agent' },
      };

      const questionState: CoachState = {
        mode: 'ongoing',
        progress: { completed: 3, total: 3 },
        starter: [],
        card: questionCard,
        cards: [questionCard, slackCard],
        cooldownUntil: null,
        signals: { signedInWithGoogle: true, emailDomainKind: 'business' },
      };

      const ongoingActionState: CoachState = {
        mode: 'ongoing',
        progress: { completed: 3, total: 3 },
        starter: [],
        card: slackCard,
        cards: [slackCard],
        cooldownUntil: null,
        signals: { signedInWithGoogle: true, emailDomainKind: 'business' },
      };

      const dismissedCard: NonNullable<CoachState['card']> = {
        id: 'rec-digest',
        fingerprint: '6'.repeat(64),
        kind: 'action',
        title: 'Summarize weekly PRs',
        description: 'Tailored from your live workspace context — click to run in chat.',
        visual: 'code',
        brands: ['github'],
        ctaLabel: 'Run with Bud',
        action: { kind: 'prompt', prompt: 'Summarize weekly PRs.' },
      };

      const googleKnowledgeCard: NonNullable<CoachState['card']> = {
        id: 'rec-knowledge-google',
        fingerprint: '7'.repeat(64),
        kind: 'action',
        title: 'Choose Google sources for knowledge',
        description: 'Pick which Google Drive files and folders TulipFarm indexes into workspace knowledge.',
        visual: 'knowledge',
        brands: ['google-drive'],
        ctaLabel: 'Choose sources',
        action: { kind: 'open', destination: 'integrations', sourcePicker: 'google' },
      };

      const coachContext: NonNullable<CoachState['context']> = {
        direction: 'engineering',
        connected: { gmail: true, calendar: false, drive: false, slack: true, github: true },
        counts: { agents: 1, tables: 2, workflows: 1 },
        recommendationsStatus: 'ready',
        lastUpdatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
      };

      const attentionCard: NonNullable<CoachState['card']> = {
        id: 'ops-workflow-failed-1',
        fingerprint: '9'.repeat(64),
        kind: 'action',
        category: 'attention',
        title: 'Fix failing workflow: Nightly Sync',
        description: 'Latest run failed: Provider token expired. Inspect the run or ask Bud to diagnose it.',
        visual: 'workflow',
        brands: [],
        ctaLabel: 'Review workflow',
        action: { kind: 'open', destination: 'workflows' },
      };

      const graduationCard: NonNullable<CoachState['card']> = {
        id: 'graduate-invoices',
        fingerprint: '8'.repeat(64),
        kind: 'action',
        category: 'graduation',
        evidence: 'Asked 4× across 3 chats',
        preview: {
          kind: 'dry-run',
          sourceLabel: 'Sample schedule',
          summary: 'Sample automated brief for overdue customer invoices',
          items: [{ title: 'Overdue accounts digest', subtitle: 'Grouped by days past due', meta: 'Output' }],
        },
        title: 'Automate: Summarize overdue customer invoices',
        description: 'You asked Bud about this 4 times across 3 chats. Turn it into a reusable workflow.',
        visual: 'workflow',
        brands: [],
        ctaLabel: 'Turn into workflow',
        action: { kind: 'prompt', prompt: 'Turn overdue invoice summaries into a workflow.' },
      };

      const systemCard: NonNullable<CoachState['card']> = {
        id: 'system-engineering-release',
        fingerprint: 'a'.repeat(64),
        kind: 'action',
        category: 'system',
        title: 'Engineering Release System',
        description: 'Stand up a connected Release Tracker table, Release Notes agent, and weekly digest workflow.',
        visual: 'workflow',
        brands: ['github', 'slack'],
        bundle: {
          steps: [
            { kind: 'source', label: 'GitHub PRs', brand: 'github' },
            { kind: 'table', label: 'Release Tracker' },
            { kind: 'agent', label: 'Release Notes Agent' },
            { kind: 'workflow', label: 'Weekly Slack Brief', brand: 'slack' },
          ],
        },
        preview: {
          kind: 'live',
          sourceLabel: 'GitHub · last 7 days',
          summary: 'Sampled 1 active open item involving you',
          items: [{ title: 'Fix billing retry race', subtitle: 'acme/api', meta: 'PR #412' }],
          sampledAt: '2026-12-12T10:00:00.000Z',
        },
        ctaLabel: 'Build system',
        action: { kind: 'prompt', prompt: 'Set up an Engineering Release System.' },
      };

      const pausedHubState: CoachState = {
        mode: 'quiet',
        progress: { completed: 3, total: 3 },
        starter: [],
        card: null,
        cards: [attentionCard, graduationCard, systemCard, questionCard, slackCard, googleKnowledgeCard],
        dismissed: [dismissedCard],
        cooldownUntil: new Date(Date.now() + 3_600_000).toISOString(),
        signals: { signedInWithGoogle: true, emailDomainKind: 'business' },
        context: coachContext,
        remembered: [{ topic: 'focus', label: 'Focus', value: 'Engineering and PR workflows' }],
        briefing: {
          fingerprint: '8'.repeat(64),
          activeMemberCount: 4,
          summary: 'Here is what your team already runs in Acme.',
          highlights: [{ id: agentId, name: 'Ticket Agent', kind: 'agent' }],
          topPrompt: 'Give me a 60-second briefing on Acme.',
        },
      };

      const quietState: CoachState = {
        mode: 'quiet',
        progress: { completed: 3, total: 3 },
        starter: [],
        card: null,
        cards: [],
        dismissed: [dismissedCard],
        cooldownUntil: new Date(Date.now() + 3_600_000).toISOString(),
        signals: { signedInWithGoogle: true, emailDomainKind: 'business' },
        context: coachContext,
      };

      let currentCoach: CoachState = starterState;
      const slackAttachCalls: Array<{ channel: string; body: unknown }> = [];

      await page.route('**/v1/**', async route => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (path === '/v1/feature-flags') return route.fulfill({ json: {} });
        if (path === '/v1/auth/get-session')
          return route.fulfill({
            json: {
              session: { id: 'coach-session', userId: 'ada' },
              user: { id: 'ada', name: 'Ada', email: 'ada@acme.io' },
            },
          });
        if (path === '/v1/workspaces') return route.fulfill({ json: [workspace] });
        if (path === '/v1/workspaces/acme') return route.fulfill({ json: workspace });
        if (path.endsWith('/governance/me')) return route.fulfill({ json: membership });
        if (path.endsWith('/credits')) return route.fulfill({ json: credits });
        if (path.endsWith('/model-catalog')) return route.fulfill({ json: chatCatalog });
        if (path.endsWith('/recommendations'))
          return route.fulfill({
            json: { onboarding: false, status: 'ready', version: 1, items: fallbackRecommendations },
          });
        if (path.endsWith('/bud'))
          return route.fulfill({
            json: {
              conversationId: null,
              onboarding: 'skipped',
              bubblesEnabled: true,
              snoozedUntil: null,
              nudge: null,
              preferences: [],
            },
          });
        if (path.endsWith('/coach')) return route.fulfill({ json: currentCoach });
        if (path.endsWith('/coach/starter')) {
          coachCalls.push({ path: '/coach/starter', body: request.postDataJSON() });
          currentCoach = questionState;
          return route.fulfill({ json: currentCoach });
        }
        if (path.endsWith('/coach/answer')) {
          const body = request.postDataJSON() as { pauseSidebar?: boolean };
          coachCalls.push({ path: '/coach/answer', body });
          currentCoach = body.pauseSidebar === false ? ongoingActionState : ongoingActionState;
          return route.fulfill({ json: currentCoach });
        }
        if (path.endsWith('/coach/dismiss')) {
          coachCalls.push({ path: '/coach/dismiss', body: request.postDataJSON() });
          currentCoach = quietState;
          return route.fulfill({ json: currentCoach });
        }
        if (path.endsWith('/coach/restore')) {
          coachCalls.push({ path: '/coach/restore', body: request.postDataJSON() });
          currentCoach = {
            ...currentCoach,
            cards: [...currentCoach.cards, dismissedCard],
            dismissed: [],
          };
          return route.fulfill({ json: currentCoach });
        }
        if (path.endsWith('/coach/refresh')) {
          coachCalls.push({ path: '/coach/refresh', body: request.postDataJSON() });
          return route.fulfill({ json: currentCoach });
        }
        if (path.endsWith('/coach/snooze')) {
          const body = request.postDataJSON() as { hours: number };
          coachCalls.push({ path: '/coach/snooze', body });
          currentCoach = body.hours === 0 ? questionState : pausedHubState;
          return route.fulfill({ json: currentCoach });
        }
        if (path.endsWith('/google-workspace/begin')) {
          const url = new URL(request.url());
          googleBegins.push(url.searchParams.get('app') ?? '');
          return route.fulfill({ status: 400, json: { error: 'not-configured' } });
        }
        if (path.endsWith('/knowledge/slack/discover')) {
          return route.fulfill({
            json: {
              binding: {
                installationId: '44444444-4444-4444-8444-444444444444',
                installationGeneration: 1,
                identityId: '55555555-5555-4555-8555-555555555555',
                slackUserId: 'U01ADA',
                teamId: 'T01ACME',
              },
              items: [
                { conversationId: 'C01ENG', kind: 'public', title: '#engineering' },
                { conversationId: 'C02OPS', kind: 'private', title: '#ops-alerts' },
              ],
              nextCursor: null,
            },
          });
        }
        if (path.includes('/slack/channels/')) {
          const channel = path.split('/slack/channels/')[1] ?? '';
          if (request.method() === 'PUT') {
            slackAttachCalls.push({ channel, body: request.postDataJSON() });
            return route.fulfill({ json: { version: 2 } });
          }
          return route.fulfill({
            json: {
              version: 1,
              agentId: null,
              occupied: false,
              channelResponses: true,
            },
          });
        }
        if (path.endsWith('/conversations')) return route.fulfill({ json: { chats: [], nextCursor: null } });
        if (path.endsWith('/agents/' + agentId))
          return route.fulfill({
            json: {
              id: agentId,
              name: 'Ticket Agent',
              description: 'Triages support tickets',
              instructions: 'Triage incoming tickets.',
              status: 'active',
              revision: 1,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          });
        return route.fulfill({ status: 404, json: { error: 'unavailable' } });
      });

      await page.goto(`${origin}/acme/chat`);
      const starter = page.getByRole('region', { name: 'Getting started' });
      await starter.waitFor();
      await starter.getByText('1/3', { exact: true }).waitFor();

      await starter.getByRole('button', { name: 'Connect your Google apps' }).click();
      const popover = page.getByRole('dialog');
      await popover.waitFor();
      await popover.getByText('Connect Gmail', { exact: true }).waitFor();
      await popover.getByText('Connect Google Calendar', { exact: true }).waitFor();
      await popover.getByText('Connect Google Drive', { exact: true }).waitFor();

      await popover.getByRole('button', { name: 'Start' }).first().click();
      await page.waitForURL('**/acme/integrations');
      assert.deepEqual(googleBegins, ['gmail'], 'clicking Connect Gmail starts real Google OAuth for gmail');

      await page.goto(`${origin}/acme/chat`);
      await starter.waitFor();
      await starter.getByRole('button', { name: 'Getting started options' }).click();
      await page.getByRole('menuitem', { name: 'Hide checklist' }).click();

      const coachRegion = page.getByRole('region', { name: 'Workspace coach' });
      await coachRegion.waitFor();
      await coachRegion.getByText('What are you focused on here?', { exact: true }).waitFor();
      await coachRegion.getByRole('button', { name: 'Engineering', exact: true }).click();
      await coachRegion.getByText('Connect Ticket Agent to Slack', { exact: true }).waitFor();
      assert.equal(
        coachCalls.some(call => call.path === '/coach/answer'),
        true,
      );
      await coachRegion.getByRole('button', { name: 'Pick channel', exact: true }).click();
      const slackPopover = page.getByRole('dialog');
      await slackPopover.waitFor();
      await slackPopover.getByText('Connect Ticket Agent to Slack', { exact: true }).waitFor();
      await slackPopover.getByRole('combobox', { name: 'Slack channel' }).click();
      await page.getByRole('option', { name: /engineering/ }).click();
      const connectBtn = slackPopover.getByRole('button', { name: 'Connect #engineering', exact: true });
      await connectBtn.waitFor();
      await connectBtn.click();
      await slackPopover.getByText('Connected to #engineering', { exact: true }).waitFor();
      assert.deepEqual(slackAttachCalls, [{ channel: 'C01ENG', body: { agentId, expectedVersion: 1 } }]);
      await page.keyboard.press('Escape');
      await coachRegion.waitFor({ state: 'hidden' });
      assert.equal(
        coachCalls.some(call => call.path === '/coach/snooze' && (call.body as { hours?: number }).hours === 1),
        true,
        'completing Slack bind from sidebar triggers 1-hour sidebar pause',
      );

      await page.getByRole('link', { name: 'For you', exact: true }).click();
      await page.waitForURL('**/acme/hello');
      await page.getByRole('heading', { name: 'For you', exact: true }).waitFor();
      await page.getByText('Focus: Engineering', { exact: true }).waitFor();
      await page.getByText('Remembered in Keep', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Edit memory', exact: true }).waitFor();
      await page.getByRole('heading', { name: 'Welcome to Acme', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Get 60-second briefing', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Resume in sidebar', exact: true }).waitFor();
      await Promise.all([
        page.waitForResponse(res => res.url().endsWith('/coach/refresh') && res.status() === 200),
        page.getByRole('button', { name: 'Check for suggestions', exact: true }).click(),
      ]);
      assert.equal(
        coachCalls.some(call => call.path === '/coach/refresh'),
        true,
        'clicking Check for suggestions triggers /coach/refresh',
      );
      await page.getByRole('button', { name: /Dismissed suggestions/ }).click();
      await page.getByText('Summarize weekly PRs', { exact: true }).waitFor();
      await Promise.all([
        page.waitForResponse(res => res.url().endsWith('/coach/restore') && res.status() === 200),
        page.getByRole('button', { name: 'Restore', exact: true }).click(),
      ]);
      assert.equal(
        coachCalls.some(
          call =>
            call.path === '/coach/restore' &&
            (call.body as { fingerprint?: string }).fingerprint === dismissedCard.fingerprint,
        ),
        true,
        'clicking Restore calls /coach/restore with the card fingerprint',
      );
      await page.getByRole('heading', { name: 'Needs attention', exact: true }).waitFor();
      await page.getByText('Fix failing workflow: Nightly Sync', { exact: true }).waitFor();
      await page.getByRole('heading', { name: 'Ready to automate', exact: true }).waitFor();
      await page.getByText('Asked 4× across 3 chats', { exact: true }).waitFor();
      await page.getByText('Dry-run sample', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Show sample', exact: true }).click();
      await page.getByText('Overdue accounts digest', { exact: true }).waitFor();
      await page.getByRole('heading', { name: 'Quick questions', exact: true }).waitFor();
      await page.getByRole('heading', { name: 'Ready-made systems', exact: true }).waitFor();
      await page.getByText('Engineering Release System', { exact: true }).waitFor();
      await page.getByText('Release Tracker', { exact: true }).waitFor();
      await page.getByText('Live 7-day sample', { exact: true }).waitFor();
      await page.getByText('Fix billing retry race', { exact: true }).waitFor();
      await page.getByRole('heading', { name: 'Recommended next steps', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Choose sources', exact: true }).click();
      await page.waitForURL('**/acme/integrations/google-drive?tab=knowledge');
      await page.goto(`${origin}/acme/hello`);
      await page.getByRole('heading', { name: 'Quick questions', exact: true }).waitFor();
      await Promise.all([
        page.waitForResponse(res => res.url().endsWith('/coach/answer') && res.status() === 200),
        page.getByRole('button', { name: 'Operations', exact: true }).click(),
      ]);
      assert.equal(
        coachCalls.some(
          call => call.path === '/coach/answer' && (call.body as { pauseSidebar?: boolean }).pauseSidebar === false,
        ),
        true,
        'answering a question on /hello passes pauseSidebar: false',
      );

      currentCoach = questionState;
      await page.goto(`${origin}/acme/chat`);
      await coachRegion.waitFor();
      await coachRegion.getByRole('button', { name: 'Coach options', exact: true }).click();
      await page.getByRole('menuitem', { name: 'See all suggestions' }).click();
      await page.waitForURL('**/acme/hello');

      currentCoach = ongoingActionState;
      await page.goto(`${origin}/acme/chat`);
      await coachRegion.waitFor();
      await coachRegion.getByRole('button', { name: 'Dismiss', exact: true }).click();
      await coachRegion.waitFor({ state: 'hidden' });
      assert.equal(
        coachCalls.some(call => call.path === '/coach/dismiss'),
        true,
      );

      currentCoach = starterState;
      await page.evaluate(data => (window as unknown as { coachEvent: (d: unknown) => void }).coachEvent(data), {
        kind: 'changed',
        workspaceId: workspace.id,
        membershipId: membership.membershipId,
        version: 2,
      });
      await starter.waitFor();

      await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).click();
      await page.locator('[data-sprout-sidebar][data-state="collapsed"]').waitFor();
      const collapsedTrigger = page.getByRole('button', { name: 'Getting started (1/3)', exact: true });
      await collapsedTrigger.waitFor();
      await collapsedTrigger.click();
      await page.getByRole('dialog').getByText('Getting started', { exact: true }).waitFor();

      assert.deepEqual(errors, [], 'no uncaught page errors');
    } finally {
      await browser?.close();
      vite.kill();
    }
  },
);
