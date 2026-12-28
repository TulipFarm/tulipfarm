import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { fallbackRecommendations } from '@tulipfarm/recommendations';
import { chatCatalog } from './chat-catalog.fixture.ts';
import { membership, credits, notifyChange } from './chat-query.fixture.ts';
import { clearEditor, modelPicker } from './browser-controls.ts';

const budGreeting = 'Hey, I’m your personal assistant. What would you like to call me? You can change it anytime.';

test(
  'Bud is pinned in the Agents sidebar, retaining chat, approvals and preference consent',
  { timeout: 180000 },
  async () => {
    const port = Number(process.env.BUD_PORT ?? 5327),
      origin = `http://127.0.0.1:${port}`;
    const screenshots = process.env.BUD_SCREENSHOTS,
      cdp = process.env.BUD_CDP_PORT;
    const vite = spawn(
      process.execPath,
      ['test/serve-built-app.ts', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
      {
        cwd: new URL('..', import.meta.url),
        stdio: 'ignore',
      },
    );
    let browser, page;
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
        args: ['--enable-unsafe-swiftshader', ...(cdp ? [`--remote-debugging-port=${cdp}`] : [])],
      });
      page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
      page.setDefaultTimeout(15000);
      const errors = [],
        commands = [],
        sends = [],
        decisions = [];
      page.on('pageerror', error => errors.push(String(error)));
      await page.addInitScript(() => {
        const streams = [];
        window.EventSource = class extends EventTarget {
          readyState = 0;
          constructor(url) {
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
        };
        window.budEvent = data => {
          for (const stream of streams)
            if (stream.readyState === 1 && stream.url.endsWith('/recommendations/events')) {
              stream.dispatchEvent(new MessageEvent(data.kind, { data: JSON.stringify(data) }));
            }
        };
        window.openStreams = () => streams.filter(stream => stream.readyState !== 2).length;
        window.budChatEvent = ({ event, data }) => {
          for (const stream of streams)
            if (stream.readyState === 1 && /\/conversations\/[^/]+\/events$/.test(stream.url)) {
              stream.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }));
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
      const chatId = randomUUID(),
        history = [];
      const chat = {
        id: chatId,
        title: 'Bud',
        titleRevision: 1,
        archived: false,
        activityAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
      };
      let state,
        failSave = false,
        failSend = false,
        failNudge = false,
        approval;
      await page.route('**/v1/**', async route => {
        const request = route.request(),
          path = new URL(request.url()).pathname;
        let json,
          status = 200;
        if (path === '/v1/feature-flags') return route.fulfill({ json: {} });
        if (path === '/v1/auth/get-session')
          json = {
            session: { id: 'bud-session', userId: 'ada' },
            user: { id: 'ada', name: 'Ada', email: 'ada@example.com' },
          };
        else if (path === '/v1/workspaces') json = [workspace];
        else if (path === '/v1/workspaces/acme') json = workspace;
        else if (path.endsWith('/governance/me')) json = membership;
        else if (path.endsWith('/credits')) json = credits;
        else if (path.endsWith('/model-catalog')) json = chatCatalog;
        else if (path.endsWith('/recommendations'))
          json = { onboarding: false, status: 'ready', version: 1, items: fallbackRecommendations };
        else if (path.endsWith('/bud')) {
          if (request.method() === 'POST') {
            const command = request.postDataJSON();
            commands.push(command);
            if (command.kind === 'bootstrap' && !state) {
              state = {
                conversationId: null,
                onboarding: 'active',
                bubblesEnabled: true,
                snoozedUntil: null,
                nudge: null,
                preferences: [],
              };
            } else if (command.kind === 'open' && !state.conversationId) {
              state.conversationId = chatId;
              if (state.onboarding === 'active')
                history.push({
                  id: randomUUID(),
                  sequence: 1,
                  author: 'assistant',
                  createdAt: new Date().toISOString(),
                  parts: [{ kind: 'text', text: budGreeting }],
                  turn: null,
                });
            } else if (command.kind === 'skip') state.onboarding = 'skipped';
            else if (command.kind === 'settings') {
              state.bubblesEnabled = command.enabled ?? state.bubblesEnabled;
              state.snoozedUntil = command.snoozedUntil ?? null;
            } else if (command.kind === 'present') state.nudge.presented = true;
            else if (command.kind === 'dismiss') state.nudge = null;
            else if (command.kind === 'open-nudge') {
              if (failNudge) return route.fulfill({ status: 503, json: { error: 'bud-unavailable' } });
              if (state.nudge?.action.kind === 'prompt') {
                history.push({
                  id: randomUUID(),
                  sequence: history.length + 1,
                  author: 'human',
                  createdAt: new Date().toISOString(),
                  parts: [{ kind: 'text', text: state.nudge.action.prompt }],
                  turn: { id: randomUUID(), generation: 0, status: 'queued' },
                });
              }
              state.nudge = null;
            } else if (command.kind === 'answer-preference') {
              if (failSave) return route.fulfill({ status: 503, json: { error: 'bud-unavailable' } });
              state.preferences[0] = {
                ...state.preferences[0],
                value: command.value,
                status: 'saved',
                savedRevision: 1,
              };
            } else if (command.kind === 'undo-preference') state.preferences = [];
          }
          json = state ?? { initialized: false };
          status = 200;
        } else if (request.method() === 'PUT' && path.includes(`/conversations/${chatId}/messages/`)) {
          const command = request.postDataJSON();
          if (failSend) return route.fulfill({ status: 400, json: { error: 'invalid-input' } });
          sends.push(command);
          const messageId = path.split('/').at(-1),
            turnId = randomUUID();
          history.push({
            id: messageId,
            sequence: history.length + 1,
            author: 'human',
            createdAt: new Date().toISOString(),
            parts: command.parts,
            turn: { id: turnId, generation: 0, status: 'processing' },
          });
          json = { messageId, turnId, sequence: history.length };
        } else if (approval && path.endsWith(`/approvals/${approval.id}/decision`)) {
          const command = request.postDataJSON();
          decisions.push(command);
          approval.resolution = {
            requestId: approval.id,
            revision: 2,
            status: command.decision === 'approve' ? 'approved' : 'rejected',
            confirmationId: randomUUID(),
          };
          json = approval.resolution;
        } else if (approval && path.endsWith(`/approvals/${approval.id}`)) json = approval;
        else if (path.endsWith(`/conversations/${chatId}/messages`))
          json = { messages: history, nextBefore: null, hasGitHubProposals: false };
        else if (path.endsWith(`/conversations/${chatId}`)) json = chat;
        else if (path.endsWith('/conversations')) json = { chats: state ? [chat] : [], nextCursor: null };
        else status = 404;
        await route.fulfill({ status, json: json ?? { error: 'unavailable' } });
      });
      const shot = async name => {
        if (!screenshots) return;
        await mkdir(screenshots, { recursive: true });
        if (cdp) {
          execFileSync(
            'agent-browser',
            ['--session', 'bud-proof', '--cdp', cdp, 'screenshot', `${screenshots}/${name}.png`],
            { stdio: 'inherit' },
          );
        } else await page.screenshot({ path: `${screenshots}/${name}.png` });
      };
      const emit = kind =>
        page.evaluate(data => window.budEvent(data), {
          kind,
          workspaceId: workspace.id,
          membershipId: membership.membershipId,
          version: 1,
        });
      const visibility = value =>
        page.evaluate(value => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, value });
          Object.defineProperty(document, 'hidden', { configurable: true, value: value === 'hidden' });
          document.dispatchEvent(new Event('visibilitychange'));
        }, value);
      const openStreams = () => page.evaluate(() => window.openStreams());
      const budChat = page.locator('[data-bud-conversation]');
      const composer = budChat.getByRole('textbox', { name: 'Message', exact: true });
      const budButton = page.getByRole('button', { name: 'Bud Personal agent', exact: true });
      const budRequests: string[] = [];
      page.on('response', response => {
        if (new URL(response.url()).pathname.endsWith('/bud') && response.request().method() === 'GET')
          budRequests.push(`GET ${response.status()}`);
      });
      page.on('request', request => {
        if (new URL(request.url()).pathname.endsWith('/bud') && request.method() === 'POST') budRequests.push('POST');
      });
      await page.goto(`${origin}/acme/chat`);
      await budButton.waitFor();
      assert.equal(await page.locator('[aria-label="Bud assistant"]').count(), 0);
      while (!commands.some(command => command.kind === 'bootstrap')) await delay(50);
      const bootstrap = budRequests.indexOf('POST');
      assert.ok(bootstrap > 0, 'bootstrap requires an earlier successful read');
      assert.ok(budRequests.slice(0, bootstrap).every(event => event === 'GET 200'));
      await delay(1000);
      assert.equal(new URL(page.url()).pathname, '/acme/chat', 'a new member is not sent to a Bud chat');
      assert.equal(history.length, 0, 'no greeting before the member opens Bud');
      assert.equal(state?.conversationId, null, 'no Bud thread before the member opens Bud');
      assert.equal(
        commands.filter(command => command.kind === 'sync').length,
        0,
        'no setup checks before the member opens Bud',
      );
      await budButton.click();
      await page.waitForURL(`**/acme/chat/${chatId}`);
      await budChat.getByText(budGreeting, { exact: true }).waitFor();
      assert.equal(history.length, 1);
      await shot('bud-onboarding');
      assert.equal(await budChat.getByRole('button', { name: 'Skip setup', exact: true }).count(), 0);
      state.onboarding = 'completed';
      await emit('changed');
      await budChat.getByRole('button', { name: 'Continue', exact: true }).click();
      await page.waitForURL('**/acme');
      state.onboarding = 'skipped';
      await emit('changed');
      await budButton.click();
      await page.waitForURL(`**/acme/chat/${chatId}`);
      assert.equal(await budChat.getByText(budGreeting, { exact: true }).count(), 1);
      assert.equal(
        await page.getByRole('button', { name: /^(Show|Hide) canvas/ }).count(),
        0,
        'full chat has no empty Canvas',
      );
      await modelPicker(page).waitFor();
      await page.getByRole('button', { name: 'Add files or run commands', exact: true }).waitFor();
      await composer.fill('Keep this draft while I look around');
      await emit('invalidated');
      assert.equal(await composer.innerText(), 'Keep this draft while I look around');
      await page.evaluate(() => {
        history.pushState(history.state, '', '/acme/chat');
        dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      });
      await page.waitForURL('**/acme/chat');
      await budButton.click();
      await page.waitForURL(`**/acme/chat/${chatId}`);
      assert.equal(
        await composer.innerText(),
        'Keep this draft while I look around',
        'navigating away and back preserves the draft',
      );
      await clearEditor(composer);
      state.preferences = [
        {
          id: randomUUID(),
          conversationId: chatId,
          topic: 'reply-style',
          question: 'How should I reply?',
          value: null,
          status: 'asking',
          expectedRevision: 0,
          savedRevision: null,
        },
      ];
      await emit('changed');
      await page.getByText('How should I reply?', { exact: true }).waitFor();
      await budChat.getByRole('radio', { name: 'Short answers', exact: true }).focus();
      await page.keyboard.press('ArrowDown');
      assert.equal(
        commands.filter(command => command.kind === 'answer-preference').length,
        0,
        'browsing reply styles with arrows does not save',
      );
      await shot('bud-reply-styles');
      await budChat.getByRole('radio', { name: 'Custom', exact: true }).check();
      assert.equal(
        commands.filter(command => command.kind === 'answer-preference').length,
        0,
        'selecting custom style does not save until submitted',
      );
      await page.getByLabel('Your preference').fill('Keep replies short.');
      failSave = true;
      await page.getByRole('button', { name: 'Save answer', exact: true }).click();
      await page.getByRole('alert').filter({ hasText: 'Your input is still here' }).first().waitFor();
      assert.equal(await page.getByLabel('Your preference').inputValue(), 'Keep replies short.');
      failSave = false;
      await page.getByRole('button', { name: 'Save answer', exact: true }).click();
      await page.getByText('Remembered for this workspace', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Undo', exact: true }).click();
      await page.getByText('Remembered for this workspace', { exact: true }).waitFor({ state: 'hidden' });
      assert.equal(state.bubblesEnabled, true, 'undoing a preference does not change bubble settings');

      await page.evaluate(() => {
        history.pushState(history.state, '', '/acme/chat');
        dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      });
      await page.waitForURL('**/acme/chat');
      const pageInput = page.getByRole('textbox', { name: 'Search chat titles', exact: true });
      await pageInput.fill('I am still typing');
      state.nudge = {
        fingerprint: 'a'.repeat(64),
        suggestionId: 'index-github',
        question: 'Choose GitHub repositories for knowledge?',
        presented: false,
        action: { kind: 'open', destination: 'integrations', sourcePicker: 'github' },
      };
      await emit('changed');
      await delay(1200);
      assert.equal(
        commands.some(command => command.kind === 'present'),
        false,
        'typing holds the proactive suggestion',
      );
      await pageInput.evaluate(element => element.blur());
      while (!commands.some(command => command.kind === 'present')) await delay(50);
      assert.equal(new URL(page.url()).pathname, '/acme/chat', 'the question never opens chat by itself');
      await page.getByRole('button', { name: 'Inbox, suggestions available', exact: true }).click();
      await page.getByRole('region', { name: 'Bud suggestion' }).waitFor();
      await shot('bud-nudge');
      await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
      await page.getByRole('region', { name: 'Bud suggestion' }).waitFor({ state: 'hidden' });
      const visibleStreams = await openStreams();
      assert.ok(visibleStreams > 0);
      await visibility('hidden');
      assert.equal(await openStreams(), 0, 'an idle background tab holds no connection');
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      assert.equal(await openStreams(), 0, 'coming back online does not reconnect a background tab');
      state.nudge = {
        fingerprint: 'b'.repeat(64),
        suggestionId: 'personalize-bud',
        question: 'Would you like to set how Bud replies to you?',
        presented: true,
        action: {
          kind: 'prompt',
          prompt:
            'Ask me how I want you to reply, using bud.preference.ask for reply-style. Ask only one short question.',
        },
      };
      await visibility('visible');
      assert.equal(await openStreams(), visibleStreams, 'returning to the tab reconnects');
      await page.getByRole('region', { name: 'Bud suggestion' }).waitFor();
      failNudge = true;
      await page.getByRole('button', { name: "Let's do it", exact: true }).click();
      await page.getByRole('alert').first().waitFor();
      assert.equal(new URL(page.url()).pathname, '/acme/chat', 'failed acceptance does not navigate to chat');
      failNudge = false;
      await page.getByRole('button', { name: "Let's do it", exact: true }).click();
      await page.waitForURL(`**/acme/chat/${chatId}`);
      await budChat.getByRole('button', { name: 'Stop reply', exact: true }).waitFor();
      assert.equal(history.at(-1).author, 'human');
      const preferenceTurn = history.at(-1).turn;
      preferenceTurn.status = 'completed';
      state.preferences = [
        {
          id: randomUUID(),
          conversationId: chatId,
          topic: 'reply-style',
          question: 'Which reply style works for you?',
          value: null,
          status: 'asking',
          expectedRevision: 2,
          savedRevision: null,
        },
      ];
      await emit('changed');
      await notifyChange(page, workspace.id, 'ada', 'detail', chatId);
      await budChat.getByRole('radio', { name: 'Short answers', exact: true }).waitFor();
      await budChat.getByRole('radio', { name: 'Short answers', exact: true }).click();
      await budChat.getByText('Remembered for this workspace', { exact: true }).waitFor();
      assert.equal(state.preferences[0].value, 'Keep replies short and direct. Lead with the answer.');
      await budChat.getByRole('button', { name: 'Undo', exact: true }).click();
      await budChat.getByText('Remembered for this workspace', { exact: true }).waitFor({ state: 'hidden' });

      await composer.fill('Give me one quick next step');
      failSend = true;
      await budChat.getByRole('button', { name: 'Send message', exact: true }).click();
      await budChat.getByRole('alert').filter({ hasText: 'server rejected this input' }).waitFor();
      assert.equal(await composer.innerText(), 'Give me one quick next step', 'failed sends retain the draft');
      failSend = false;
      await budChat.getByRole('button', { name: 'Refresh before editing', exact: true }).click();
      await budChat.getByRole('alert').filter({ hasText: 'server rejected this input' }).waitFor({ state: 'hidden' });
      assert.equal(await composer.innerText(), 'Give me one quick next step');
      assert.equal(await budChat.getByRole('button', { name: 'Review retained input', exact: true }).count(), 0);
      await budChat.getByRole('button', { name: 'Send message', exact: true }).click();
      await budChat.getByRole('button', { name: 'Stop reply', exact: true }).waitFor();
      assert.equal(sends.length, 1);
      assert.equal(sends[0].parts[0].text, 'Give me one quick next step');
      const turn = history.at(-1).turn;
      const rowRead = { turnId: turn.id, toolId: randomUUID() };
      await page.evaluate(
        ({ turnId, toolId }) =>
          window.budChatEvent({
            event: 'tool',
            data: {
              turnId,
              generation: 0,
              epoch: 1,
              id: toolId,
              tool: 'rows.get',
              sequence: 1,
              status: 'running',
              presentation: { label: 'Reading a row', brand: null },
            },
          }),
        rowRead,
      );
      await budChat.locator('[data-slot="reply-progress"]').getByText('Reading a row', { exact: true }).waitFor();
      assert.equal(await budChat.locator('[data-slot="canvas"]').count(), 0, 'tool activity cannot open Canvas');
      await page.evaluate(
        ({ turnId, toolId }) =>
          window.budChatEvent({
            event: 'tool',
            data: {
              turnId,
              generation: 0,
              epoch: 1,
              id: toolId,
              tool: 'rows.get',
              sequence: 2,
              status: 'completed',
              presentation: { label: 'Reading a row', brand: null },
            },
          }),
        rowRead,
      );
      await page.evaluate(
        turnId =>
          window.budChatEvent({
            event: 'text',
            data: {
              turnId,
              generation: 0,
              epoch: 1,
              step: 0,
              seq: 0,
              offset: 0,
              text: 'Start with your next task.',
              reset: true,
            },
          }),
        turn.id,
      );
      await budChat.getByText('Start with your next task.', { exact: true }).waitFor();
      turn.status = 'completed';
      history.push({
        id: randomUUID(),
        sequence: history.length + 1,
        author: 'assistant',
        createdAt: new Date().toISOString(),
        parts: [{ kind: 'text', text: 'Start with your next task.' }],
        turn: null,
      });
      await notifyChange(page, workspace.id, 'ada', 'detail', chatId);
      await budChat.getByRole('button', { name: 'Stop reply', exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await budChat.getByText('Start with your next task.', { exact: true }).count(), 1);
      approval = {
        id: randomUUID(),
        turnId: turn.id,
        revision: 1,
        prompt: 'Remove the unused field?',
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
        resolution: null,
        action: {
          kind: 'table-migration',
          migrationId: randomUUID(),
          tableId: randomUUID(),
          planDigest: 'a'.repeat(64),
          expectedAppliedRevision: null,
          effect: { kind: 'drop-field', tableId: randomUUID(), fieldId: randomUUID(), rowCount: 4 },
        },
      };
      history.push({
        id: randomUUID(),
        sequence: history.length + 1,
        author: 'assistant',
        createdAt: new Date().toISOString(),
        parts: [{ kind: 'approval', approvalId: approval.id }],
        turn: null,
      });
      await notifyChange(page, workspace.id, 'ada', 'detail', chatId);
      await budChat.getByRole('button', { name: 'Approve action', exact: true }).waitFor();
      assert.equal(decisions.length, 0, 'showing a proposal never approves it');
      await budChat.getByRole('button', { name: 'Decline', exact: true }).click();
      await budChat.getByText('The proposed action was declined.', { exact: true }).waitFor();
      assert.equal(decisions.length, 1, 'decline submits one decision');
      assert.equal(decisions[0].decision, 'reject');
      assert.equal(decisions[0].expectedRevision, 1);
      assert.equal(commands.filter(command => command.kind === 'bootstrap').length, 1);
      await composer.fill('Keep this draft across routes');
      await page.evaluate(() => {
        history.pushState(history.state, '', '/acme/calendar');
        dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      });
      await page.waitForURL('**/acme/calendar');
      assert.equal(await page.locator('[aria-label="Bud assistant"]').count(), 0);
      await page.getByRole('button', { name: 'Toggle sidebar', exact: true }).click();
      await budButton.click();
      await page.waitForURL(`**/acme/chat/${chatId}`);
      assert.equal(
        await composer.innerText(),
        'Keep this draft across routes',
        'reopening Bud from the sidebar keeps the same conversation and draft',
      );
      assert.deepEqual(errors, []);
    } catch (error) {
      if (page && screenshots) await page.screenshot({ path: `${screenshots}/failure.png` });
      throw error;
    } finally {
      try {
        if (cdp) execFileSync('agent-browser', ['--session', 'bud-proof', 'close'], { stdio: 'inherit' });
      } finally {
        try {
          await browser?.close();
        } finally {
          vite.kill('SIGTERM');
        }
      }
    }
  },
);
