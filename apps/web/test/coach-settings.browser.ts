import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { catalogFixture } from '../src/features/models/catalog-fixture.ts';
import { builderBrowserOptions, startBuiltApp } from './built-app.fixture.ts';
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
const families = catalogFixture().families.map(family => ({
  ...family,
  mappingRevision: 'fixture',
  pricingRevision: 'fixture',
}));
const choice = (id, name, unavailableReason = null, source = 'workspace') => ({
  id,
  name,
  source,
  provider: 'azure',
  unavailableReason,
});
const initial = {
  modelId: null,
  deploymentModelName: 'DeepSeek V4 Flash',
  limitsSet: true,
  revision: 0,
  editorMembershipId: null,
  updatedAt: null,
  models: [
    choice('claude-opus', 'Claude Opus 5', 'spend-limit'),
    choice('deepseek-flash', 'DeepSeek V4 Flash'),
    choice('gpt-luna', 'GPT-6 Luna'),
    choice('byok-openai-gpt-private', 'GPT Private', 'personal-plan', 'byok'),
  ],
};

test('Settings → Models lets admins choose the Coach model', { timeout: 240000 }, async t => {
  await mkdir(shots, { recursive: true });
  const server = await startBuiltApp();
  t.after(() => server.close());
  const browser = await chromium.launch(builderBrowserOptions());
  t.after(() => browser.close());

  const open = async ({ role = 'admin', settings = initial, viewport = { width: 1280, height: 900 } } = {}) => {
    const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
    page.setDefaultTimeout(15000);
    const state = { settings, saves: [], conflict: false };
    await page.route('**/v1/**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/model-policy/coach')) {
        if (request.method() === 'GET') return route.fulfill({ json: state.settings });
        const command = request.postDataJSON();
        state.saves.push(command);
        if (state.conflict) return route.fulfill({ status: 409, json: { error: 'coach-settings-revision-conflict' } });
        state.settings = { ...state.settings, modelId: command.modelId, revision: command.expectedRevision + 1 };
        return route.fulfill({ json: { ...state.settings, requestId: command.requestId } });
      }
      const json = path.endsWith('/governance/me')
        ? { ...membership, role, capabilities: { manageGovernance: role === 'admin', canLeave: true } }
        : path.endsWith('/credits')
          ? credits
          : path.endsWith('/model-catalog')
            ? { families, defaultChatFamilyId: 'claude-sonnet', imageModels: [] }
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
    await page.goto(`${server.origin}/orchard/settings/models?tab=coach`);
    return { page, state };
  };
  const picker = page => page.getByRole('combobox', { name: /Coach model/ });
  const saveButton = page => page.getByRole('button', { name: 'Save Coach settings', exact: true });

  await t.test('an admin searches, sees why models are refused, and saves', async () => {
    const { page, state } = await open();
    await picker(page).waitFor();
    assert.equal(await picker(page).inputValue(), 'Default (DeepSeek V4 Flash)');
    await picker(page).click();
    const refused = page.getByRole('option', { name: /Claude Opus 5/ });
    await refused.getByText('Costs more than Coach’s spend limit').waitFor();
    assert.equal(await refused.getAttribute('aria-disabled'), 'true');
    const plan = page.getByRole('option', { name: /GPT Private/ });
    assert.equal(await plan.getAttribute('aria-disabled'), 'true');
    assert.equal(await page.getByRole('option').count(), 5);
    await page.screenshot({ path: `${shots}/coach-after-picker.png` });
    await picker(page).fill('luna');
    await page.waitForFunction(() => document.querySelectorAll('[role="option"]').length === 1);
    await page.getByRole('option', { name: /GPT-6 Luna/ }).click();
    assert.equal(await picker(page).inputValue(), 'GPT-6 Luna');
    await saveButton(page).click();
    await page.getByText('Coach settings saved.', { exact: true }).waitFor();
    assert.deepEqual(
      state.saves.map(({ modelId, expectedRevision }) => [modelId, expectedRevision]),
      [['gpt-luna', 0]],
    );
    await page.screenshot({ path: `${shots}/coach-after-saved.png` });
    state.conflict = true;
    await picker(page).click();
    await page.getByRole('option', { name: /Default/ }).click();
    await saveButton(page).click();
    await page.getByText(/Another admin changed Coach settings/).waitFor();
    assert.equal(state.saves.at(-1).modelId, null);
    await page.close();
  });

  const lost = {
    ...initial,
    modelId: 'gpt-luna',
    revision: 1,
    models: initial.models.map(item => (item.id === 'gpt-luna' ? { ...item, unavailableReason: 'turned-off' } : item)),
  };
  await t.test('a saved model that stopped working says what Coach uses instead', async () => {
    const { page } = await open({ settings: lost, viewport: { width: 390, height: 844 } });
    const problem = page.getByText(
      'This model can’t be used: Turned off in Access. Coach uses DeepSeek V4 Flash instead.',
    );
    await problem.waitFor();
    await problem.scrollIntoViewIfNeeded();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      true,
    );
    await page.screenshot({ path: `${shots}/coach-after-fallback-mobile.png` });
    await page.close();
  });

  await t.test('missing limits are explained', async () => {
    const { page } = await open({
      settings: {
        ...initial,
        limitsSet: false,
        models: initial.models.map(item => ({ ...item, unavailableReason: 'limits-not-set' })),
      },
    });
    await page.getByText(/Your operator hasn’t set Coach’s spend and size limits/).waitFor();
    await page.close();
  });

  await t.test('a member can read the choice but not change it', async () => {
    const { page } = await open({ role: 'member', settings: { ...lost, models: initial.models } });
    await page.getByText('Only workspace admins can change Coach settings.', { exact: true }).waitFor();
    await page.getByText('GPT-6 Luna', { exact: true }).waitFor();
    assert.equal(await picker(page).count(), 0);
    assert.equal(await saveButton(page).count(), 0);
    await page.screenshot({ path: `${shots}/coach-after-member.png` });
    await page.close();
  });
});
