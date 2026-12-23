import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { catalogFixture } from '../src/features/models/catalog-fixture.ts';
import { membership, credits, notifyChange } from './chat-query.fixture.ts';
import { startBuiltApp, builderBrowserOptions, captureBrowserFailure } from './built-app.fixture.ts';
import { modelOption, modelPicker, modelPickerSaved } from './browser-controls.ts';

const server = await startBuiltApp();
const { origin } = server;
const workspace = {
  id: '11111111-1111-4111-8111-111111111111',
  slug: 'acme',
  name: 'Acme',
  status: 'ready',
  createdAt: '2026-10-01T00:00:00Z',
  soulCommit: 'a'.repeat(40),
};
const otherWorkspace = { ...workspace, id: '22222222-2222-4222-8222-222222222222', slug: 'other', name: 'Other' };
const catalog = catalogFixture()
  .families.filter(family => family.vendor !== 'google')
  .map(family => ({ ...family, mappingRevision: 'fixture', pricingRevision: 'fixture' }));
const defaultChatFamilyId = 'claude-sonnet';
const defaultModel = catalog.find(family => family.id === defaultChatFamilyId).displayName;
let browser;
let activePage;
try {
  browser = await chromium.launch(builderBrowserOptions());
  for (const mobile of [false, true])
    for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 },
        colorScheme: theme,
        reducedMotion: 'reduce',
      });
      activePage = page;
      let status = 200;
      let items = catalog;
      let wait = 300;
      let userId = 'ada';
      let holdCatalog = Promise.withResolvers();
      await page.route('**/v1/**', async route => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith('/governance/me')) return route.fulfill({ json: membership });
        if (path.endsWith('/credits')) return route.fulfill({ json: credits });
        if (path.endsWith('/model-catalog')) {
          await delay(wait);
          await holdCatalog?.promise;
          return route.fulfill({
            status,
            json: status === 200 ? { families: items, defaultChatFamilyId } : { error: 'unavailable' },
          });
        }
        const json =
          path === '/v1/auth/get-session'
            ? {
                session: { id: `fixture-${userId}`, userId },
                user: {
                  id: userId,
                  name: 'Ada',
                  email: `${userId}@example.com`,
                },
              }
            : path === '/v1/workspaces'
              ? [workspace, otherWorkspace]
              : path === '/v1/workspaces/acme'
                ? workspace
                : path === '/v1/workspaces/other'
                  ? otherWorkspace
                  : {};
        await route.fulfill({ json });
      });
      await page.goto(`${origin}/acme`);
      await page.getByText('Checking available models…', { exact: true }).waitFor();
      holdCatalog.resolve();
      holdCatalog = null;
      await modelPicker(page, defaultModel).click();
      await page.getByRole('menuitemradio').first().waitFor();
      assert.equal(await page.getByRole('menuitemradio').count(), 13);
      assert.equal(await page.getByRole('menuitemradio', { name: /Gemini/ }).count(), 0);
      for (const [name, brand] of [
        ['Claude Haiku 4.5', 'claude'],
        ['GPT-6 Astra', 'openai'],
        ['DeepSeek V4 Pro', 'deepseek'],
        ['Grok 4.6', 'grok'],
        ['Kimi K2.6', 'kimi'],
      ]) {
        const row = modelOption(page, name);
        assert.notEqual(await row.getAttribute('aria-disabled'), 'true');
        assert.equal(await row.locator(`[data-brand="${brand}"] svg`).count(), 1);
      }
      const deepseek = modelOption(page, 'DeepSeek V4 Pro').locator('[data-brand="deepseek"] svg');
      assert.equal(
        await deepseek.evaluate(
          glyph => glyph.querySelector('path') !== null && glyph.getBoundingClientRect().width > 0,
        ),
        true,
      );
      const notice = page.getByText(/Your last model is no longer available/);
      await modelOption(page, 'Grok 4.3 Fast').click();
      await modelPickerSaved(page, 'Grok 4.3 Fast');
      await page.reload();
      await modelPicker(page, 'Grok 4.3 Fast').waitFor();
      assert.equal(await notice.count(), 0);
      await page.goto(`${origin}/other`);
      await modelPicker(page, defaultModel).waitFor();
      assert.equal(await notice.count(), 0);
      userId = 'grace';
      await page.goto(`${origin}/acme`);
      await modelPicker(page, defaultModel).waitFor();
      userId = 'lin';
      await page.reload();
      await modelPicker(page, defaultModel).click();
      await modelOption(page, 'Kimi K2.6').click();
      await modelPickerSaved(page, 'Kimi K2.6');
      items = catalog.filter(family => family.id !== 'kimi');
      await page.goto(`${origin}/other`);
      await modelPicker(page, defaultModel).waitFor();
      assert.equal(await notice.count(), 0, 'A model never used in this workspace is not reported as lost');
      await page.goto(`${origin}/acme`);
      await modelPicker(page, defaultModel).waitFor();
      await page
        .getByText('Your last model is no longer available. New messages use Claude Sonnet 5.', { exact: true })
        .waitFor();
      await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
      await notice.waitFor({ state: 'hidden' });
      await page.reload();
      await modelPicker(page, defaultModel).waitFor();
      assert.equal(await notice.count(), 0);
      items = catalog;
      userId = 'ada';
      await page.goto(`${origin}/acme`);
      await modelPicker(page, 'Grok 4.3 Fast').click();
      await modelOption(page, 'Claude Haiku 4.5').click();
      await modelPickerSaved(page, 'Claude Haiku 4.5');
      await page.reload();
      await modelPicker(page, 'Claude Haiku 4.5').waitFor();
      const message = page.getByRole('textbox', { name: 'Message', exact: true });
      await message.fill('Keep this draft');
      status = 503;
      wait = 0;
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await delay(300);
      assert.equal(await page.getByText('Could not check model availability. Try again.', { exact: true }).count(), 0);
      await notifyChange(page, workspace.id, userId, 'catalog');
      await page.getByText('Could not check model availability. Try again.', { exact: true }).waitFor();
      assert.equal(await message.innerText(), 'Keep this draft');
      assert.equal(await page.getByRole('button', { name: 'Send message', exact: true }).isDisabled(), false);
      status = 200;
      await notifyChange(page, workspace.id, userId, 'catalog');
      await page.waitForFunction(() => !document.querySelector('button[aria-label="Send message"]').disabled);
      items = catalog.map(family =>
        family.id === 'claude-haiku'
          ? {
              ...family,
              available: false,
              unavailableReason: 'workspace-disabled',
              mappingRevision: null,
              pricingRevision: null,
            }
          : family,
      );
      await notifyChange(page, workspace.id, userId, 'catalog');
      await modelPicker(page, defaultModel).waitFor();
      await page
        .getByText('Your last model is no longer available. New messages use Claude Sonnet 5.', { exact: true })
        .waitFor();
      assert.equal(await message.innerText(), 'Keep this draft');
      items = catalog.filter(family => family.id !== 'claude-haiku');
      await notifyChange(page, workspace.id, userId, 'catalog');
      await modelPicker(page, 'Claude Haiku 4.5').waitFor({ state: 'hidden' });
      assert.equal(await page.getByText(/Claude Haiku 4.5/).count(), 0);
      userId = 'new-user';
      items = [];
      await page.goto(`${origin}/acme`);
      await page
        .getByText('No models configured. An operator needs to set up a model provider.', { exact: true })
        .waitFor();
      assert.equal(
        await page.getByRole('link', { name: 'Model setup guide' }).getAttribute('href'),
        'https://tulipfarm.ai/docs/self-hosting/models/',
      );
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.close();
      console.log(
        `${mobile ? 'Mobile' : 'Desktop'} ${theme}: pricing, choice kept per workspace and person, unavailable choice, keyboard, search, loading, empty and retry passed.`,
      );
    }
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  activePage = page;
  const astra = catalog.find(family => family.displayName === 'GPT-6 Astra');
  const planFamily = { ...astra, id: 'chatgpt-astra', displayName: 'GPT-6 Astra', provider: 'chatgpt' };
  const account = (connectionId, email) => ({
    connectionId,
    provider: 'chatgpt',
    ownerMembershipId: membership.membershipId,
    account: email,
    state: 'connected',
    mine: true,
    models: [{ slug: 'gpt-6-astra', label: 'GPT-6 Astra' }],
    disabledModels: [],
    canShare: true,
    grants: [],
    plan: null,
    useForChat: true,
    useForCoding: true,
    createdAt: '2026-10-01T00:00:00Z',
  });
  const first = '33333333-3333-4333-8333-333333333333';
  const second = '44444444-4444-4444-8444-444444444444';
  let planFee = false;
  let subscriptions = [account(first, 'ada@example.com')];
  const project = {
    id: '55555555-5555-4555-8555-555555555555',
    name: 'Launch',
    instructions: '',
    revision: 1,
    archived: false,
    manager: true,
  };
  const sends = [];
  await page.route('**/v1/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/governance/me')) return route.fulfill({ json: membership });
    if (path.endsWith('/credits')) return route.fulfill({ json: credits });
    if (path.endsWith('/model-catalog'))
      return route.fulfill({
        json: { families: [planFamily, ...catalog], defaultChatFamilyId, ...(planFee ? { planFee } : {}) },
      });
    if (path.endsWith('/subscriptions')) return route.fulfill({ json: { subscriptions } });
    if (path.endsWith('/projects')) return route.fulfill({ json: [project] });
    if (path.endsWith(`/projects/${project.id}`)) return route.fulfill({ json: { project, members: [], files: [] } });
    if (request.method() === 'PUT' && /\/conversations\/[^/]+$/.test(path))
      return route.fulfill({ json: { id: path.split('/').at(-1) } });
    if (request.method() === 'PUT' && path.includes('/messages/')) {
      sends.push(request.postDataJSON());
      return route.fulfill({ json: { messageId: path.split('/').at(-1), turnId: crypto.randomUUID(), sequence: 1 } });
    }
    const json =
      path === '/v1/auth/get-session'
        ? {
            session: { id: 'fixture-plan', userId: 'plan' },
            user: { id: 'plan', name: 'Ada', email: 'plan@example.com' },
          }
        : path === '/v1/workspaces'
          ? [workspace]
          : path === '/v1/workspaces/acme'
            ? workspace
            : {};
    await route.fulfill({ json });
  });
  await page.goto(`${origin}/acme`);
  await modelPicker(page, defaultModel).click();
  await modelOption(page, 'GPT-6 Astra').first().click();
  await page.getByRole('menu').getByText('ChatGPT plan', { exact: true }).click();
  await modelPickerSaved(page, 'GPT-6 Astra');
  await page.goto(`${origin}/acme/projects/${project.id}`);
  await modelPicker(page, defaultModel).waitFor();
  assert.equal(
    await page.getByText(/Your last model is no longer available/).count(),
    0,
    'Projects never offer plan models, so a plan choice is not lost there',
  );
  await page.goto(`${origin}/acme`);
  const planTrigger = modelPicker(page, 'GPT-6 Astra');
  await planTrigger.waitFor();
  assert.equal((await planTrigger.innerText()).includes('ChatGPT plan'), false);
  await planTrigger.click();
  await modelOption(page, 'GPT-6 Astra').first().waitFor();
  await page.getByRole('menu').getByText('ChatGPT plan', { exact: true }).waitFor();
  await page.getByText('Billed to your connected account', { exact: true }).waitFor();
  assert.equal(
    await page.getByRole('menu').evaluate(el => el.getBoundingClientRect().height <= 420),
    true,
    'model selector menu height is capped',
  );
  assert.equal(await page.getByText('ChatGPT account', { exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  await page.goto(`${origin}/acme/settings/models?tab=chatgpt`);
  await page.getByText(/^Use your ChatGPT plan .*, instead of workspace credits\.$/).waitFor();
  planFee = true;
  await page.reload();
  await page
    .getByText(/^Use your ChatGPT plan .*\. Each chat reply also costs a small fee in workspace credits\.$/)
    .waitFor();
  assert.equal(await page.getByText(/instead of workspace credits|no workspace credits/).count(), 0);
  await page.goto(`${origin}/acme`);
  await modelPicker(page, 'GPT-6 Astra').click();
  await page.getByText('Billed to your connected account, plus a small credit fee', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  subscriptions = [account(first, 'ada@example.com'), account(second, 'ada@work.example')];
  await page.reload();
  await modelPicker(page, 'GPT-6 Astra').click();
  await page.getByText('ChatGPT account', { exact: true }).waitFor();
  assert.equal(await page.getByRole('menuitemradio', { name: 'ada@example.com', exact: true }).isChecked(), true);
  await page.getByRole('menuitemradio', { name: 'ada@work.example', exact: true }).click();
  await page.getByRole('menu').waitFor({ state: 'hidden' });
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Use my work account');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  for (let attempt = 0; attempt < 100 && !sends.length; attempt++) await delay(50);
  assert.deepEqual(
    sends.map(body => [body.model, body.planConnectionId]),
    [['chatgpt-astra', second]],
  );
  await page.close();
  console.log(
    'Plan account: a single account hides the choice; picking an account closes the menu and is sent with the message.',
  );
} catch (error) {
  await captureBrowserFailure(activePage, 'model-picker');
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
