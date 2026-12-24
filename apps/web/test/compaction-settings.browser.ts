import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { builderBrowserOptions, startBuiltApp } from './built-app.fixture.ts';
import { catalogFamily } from '../src/features/models/catalog-fixture.ts';
import { credits, membership } from './chat-query.fixture.ts';

const shots = fileURLToPath(new URL('../reports/shots', import.meta.url));
const workspace = {
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'orchard',
  name: 'Orchard',
  status: 'ready',
  createdAt: '2026-10-01T00:00:00Z',
  soulCommit: 'a'.repeat(40),
};
const plan = 'claude-plan-claude-sonnet-5';
const initial = {
  automatic: true,
  triggerPercent: 70,
  targetPercent: 30,
  modelFamilyId: 'same-as-chat',
  fallbackFamilyId: 'claude-haiku',
  outputPrompt: null,
  revision: 0,
  editorMembershipId: null,
  updatedAt: null,
  budgetFamilies: [
    { id: 'claude-haiku', name: 'Claude Haiku 4.5', enabled: true, source: 'workspace' },
    { id: 'claude-opus', name: 'Claude Opus 5', enabled: true, source: 'workspace' },
    { id: 'gpt-luna', name: 'GPT-6 Luna', enabled: false, source: 'workspace' },
    { id: plan, name: 'Claude Sonnet 5', enabled: true, source: 'subscription', provider: 'claude' },
  ],
};

test('Settings → Models → Conversation compaction chooses the summary model', { timeout: 240_000 }, async t => {
  await mkdir(shots, { recursive: true });
  const server = await startBuiltApp();
  t.after(() => server.close());
  const browser = await chromium.launch(builderBrowserOptions());
  t.after(() => browser.close());

  const open = async ({ role = 'admin', policy = initial, viewport = { width: 1280, height: 900 } } = {}) => {
    const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
    page.setDefaultTimeout(10_000);
    const state = { policy, saves: [] };
    await page.route('**/v1/**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/compaction-policy')) {
        if (request.method() === 'GET') return route.fulfill({ json: state.policy });
        const { requestId, expectedRevision, ...saved } = request.postDataJSON();
        state.saves.push({ expectedRevision, ...saved });
        state.policy = { ...state.policy, ...saved, revision: expectedRevision + 1 };
        return route.fulfill({ json: { ...state.policy, requestId } });
      }
      const json = path.endsWith('/governance/me')
        ? { ...membership, role, capabilities: { manageGovernance: role === 'admin', canLeave: true } }
        : path.endsWith('/credits')
          ? credits
          : path.endsWith('/model-catalog')
            ? { families: ['claude-haiku', 'claude-opus', 'gpt-luna'].map(id => catalogFamily(id)), imageModels: [] }
            : path.endsWith('/subscriptions')
              ? { subscriptions: [] }
              : path === '/v1/auth/get-session'
                ? {
                    session: { id: 'fixture', userId: 'ada' },
                    user: { id: 'ada', name: 'Ada', email: 'ada@example.test' },
                  }
                : path === '/v1/workspaces'
                  ? [workspace]
                  : path === '/v1/workspaces/orchard'
                    ? workspace
                    : {};
      return route.fulfill({ json });
    });
    await page.goto(`${server.origin}/orchard/settings/models?tab=compaction`);
    await page.getByRole('heading', { name: 'Conversation compaction' }).waitFor();
    return { page, state };
  };
  const summary = page => page.getByRole('combobox', { name: /^Summary model/ });
  const fallback = page => page.getByRole('combobox', { name: /^Fallback summary model/ });
  const save = page => page.getByRole('button', { name: 'Save compaction settings', exact: true });
  const options = (page, count) =>
    page.waitForFunction(expected => document.querySelectorAll('[role="option"]').length === expected, count);

  await t.test('an admin starts on Same as chat model, searches, and saves another model', async () => {
    const { page, state } = await open();
    await summary(page).waitFor();
    await page.screenshot({ path: `${shots}/compaction-settings.png` });
    assert.equal(await summary(page).inputValue(), 'Same as chat model');
    assert.equal(await fallback(page).inputValue(), 'Claude Haiku 4.5');
    await summary(page).click();
    await options(page, 5);
    assert.match(await page.getByRole('option').first().innerText(), /^Same as chat model/);
    assert.equal(await page.getByRole('option', { name: /GPT-6 Luna/ }).getAttribute('aria-disabled'), 'true');
    await page.screenshot({ path: `${shots}/compaction-picker.png` });
    await summary(page).fill('sonnet');
    await options(page, 1);
    await summary(page).press('ArrowDown');
    await summary(page).press('Enter');
    assert.equal(await summary(page).inputValue(), 'Claude Sonnet 5');
    await save(page).click();
    await page.getByText('Compaction settings saved.', { exact: true }).waitFor();
    assert.deepEqual(state.saves, [
      {
        expectedRevision: 0,
        automatic: true,
        triggerPercent: 70,
        targetPercent: 30,
        modelFamilyId: plan,
        fallbackFamilyId: 'claude-haiku',
        outputPrompt: null,
      },
    ]);
    await summary(page).click();
    await page.getByRole('option', { name: /Same as chat model/ }).click();
    await fallback(page).click();
    assert.equal(await page.getByRole('option', { name: /Same as chat model/ }).count(), 0);
    await fallback(page).fill('zzz');
    await page.getByText('No matching models.', { exact: true }).waitFor();
    await fallback(page).fill('no fall');
    await page.getByRole('option', { name: 'No fallback' }).click();
    await save(page).click();
    await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
    await page.getByText('Compaction settings saved.', { exact: true }).waitFor();
    assert.deepEqual(
      state.saves.slice(1).map(item => [item.modelFamilyId, item.fallbackFamilyId]),
      [['same-as-chat', null]],
    );
    await page.close();
  });

  await t.test('the picker fits a phone', async () => {
    const { page } = await open({ viewport: { width: 390, height: 844 } });
    await summary(page).click();
    await options(page, 5);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      true,
    );
    await page.screenshot({ path: `${shots}/compaction-picker-mobile.png` });
    await page.close();
  });

  await t.test('a member can read the choice but not change it', async () => {
    const { page } = await open({ role: 'member' });
    await page.getByText('Only workspace admins can change compaction settings.', { exact: true }).waitFor();
    await page.getByText('Same as chat model, then Claude Haiku 4.5', { exact: true }).waitFor();
    assert.equal(await page.getByRole('combobox').count(), 0);
    assert.equal(await save(page).count(), 0);
    await page.screenshot({ path: `${shots}/compaction-member.png` });
    await page.close();
  });
});
