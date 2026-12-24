import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, devices } from 'playwright';
import { createBuiltAppServer as createServer } from './built-app.fixture.ts';

test('a new chat is ready to type in, and / returns to the composer', { timeout: 120000 }, async () => {
  const server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10000);
  try {
    const url = `${server.resolvedUrls.local[0]}bud-mock?start=setup`;
    await page.goto(url);
    const composer = page
      .getByRole('region', { name: 'Personal conversations' })
      .getByRole('textbox', { name: 'Message' });
    const focused = page.locator('[role="textbox"][aria-label="Message"]:focus');
    await focused.waitFor();
    await page.keyboard.type('Plan my week');
    assert.equal((await composer.innerText()).trim(), 'Plan my week');

    const leaveComposer = () => page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await leaveComposer();
    assert.equal(await focused.count(), 0);
    await page.keyboard.press('/');
    await focused.waitFor();
    assert.equal((await composer.innerText()).trim(), 'Plan my week', 'the shortcut types nothing');

    await leaveComposer();
    await page.getByRole('button', { name: /^Search (⌘|Ctrl )K$/ }).click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    await leaveComposer();
    await page.keyboard.press('/');
    assert.equal(await dialog.count(), 1);
    assert.equal(await focused.count(), 0, '/ stays out of the way while a dialog is open');

    const phone = await browser.newContext({ ...devices['Pixel 7'], reducedMotion: 'reduce' });
    const phonePage = await phone.newPage();
    await phonePage.goto(url);
    await phonePage.getByRole('textbox', { name: 'Message' }).waitFor();
    await phonePage.waitForTimeout(1500);
    assert.equal(
      await phonePage.locator('[role="textbox"]:focus').count(),
      0,
      'a new chat does not open the phone keyboard',
    );
  } finally {
    await browser.close();
    await server.close();
  }
});
