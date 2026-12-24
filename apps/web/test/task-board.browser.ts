import assert from 'node:assert/strict';
import { taskFields } from '@tulipfarm/tables/tasks-table';
import { chromium } from 'playwright';
import {
  startBuiltApp,
  builderBrowserOptions,
  captureBrowserFailure,
  captureBuilderScreenshot,
} from './built-app.fixture.ts';
import { namesake, rowId, tasksApi, teammate, until } from './tasks.fixture.ts';

const server = await startBuiltApp();
const { origin } = server;
const api = tasksApi();
const moves = api.writes;

let browser;
let page;
try {
  browser = await chromium.launch(builderBrowserOptions());
  page = await browser.newPage({ viewport: { width: 1600, height: 900 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await api.route(page);

  for (const viewport of [
    { width: 375, height: 812 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(`${origin}/acme/tasks/TUL-003`);
    const question = page.getByText('Which launch date should the note use?');
    await question.waitFor();
    const box = await question.boundingBox();
    assert.ok(box && box.y > 0 && box.y + box.height < viewport.height, `Question visible at ${viewport.width}`);
    for (const label of ['Ops Helper', 'Waiting for input']) {
      const identity = await page.getByText(label, { exact: true }).boundingBox();
      assert.ok(identity && identity.y < box.y);
    }
    const reply = page.getByRole('button', { name: 'Reply in thread' });
    const action = await reply.boundingBox();
    const reporter = await page.getByText('Reporter', { exact: true }).boundingBox();
    assert.ok(
      action && reporter && action.y >= box.y && action.y + action.height < Math.min(viewport.height, reporter.y),
    );
    await reply.click();
    assert.ok(await page.getByRole('textbox', { name: 'Comment' }).evaluate(el => el === document.activeElement));
  }
  const reply = page.getByRole('button', { name: 'Reply in thread' });
  await page.route('**/clarifications', route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await page.reload();
  await page.getByText('Could not load questions.').waitFor();
  assert.equal(await reply.count(), 0);
  await page.getByRole('button', { name: 'Retry questions' }).click();
  await reply.waitFor();
  const run = { taskId: rowId(8), startedAt: '2026-11-21T09:00:00Z', endedAt: null, outcome: null, steps: 1 };
  api.activityOverrides.set(rowId(3), { sponsorMembershipId: rowId(6), run, reason: 'Waiting for approval' });
  await page.reload();
  await page.getByText('Waiting for approval.').waitFor();
  assert.equal(await reply.count(), 0);
  assert.equal(await page.getByText('Review & approve').count(), 0);
  api.activityOverrides.set(rowId(3), {
    sponsorMembershipId: rowId(6),
    run,
    runState: 'working',
    reason: null,
    note: { body: 'Previous run message', createdAt: '2026-11-20T10:00:00Z' },
  });
  await page.reload();
  await page.getByText('Working on this task…').waitFor();
  assert.equal(await page.getByText('Previous run message').count(), 0);
  api.activityOverrides.clear();
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(`${origin}/acme/tasks`);
  const board = page.getByRole('region', { name: 'Tasks by status', exact: true });
  await board.waitFor();
  const card = title => board.getByRole('group', { name: title, exact: true });
  const columnOf = title =>
    page.evaluate(name => {
      const cells = [...document.querySelectorAll('[data-task-board] .sprout-board-cell')];
      return cells.findIndex(cell => [...cell.querySelectorAll('[aria-label]')].some(el => el.ariaLabel === name));
    }, title);
  const columns = ['To do', 'Queued', 'Working', 'Needs you', 'Done'];
  const lane = async title => columns[await columnOf(title)];
  const cell = column => page.locator('[data-task-board] .sprout-board-cell').nth(columns.indexOf(column));
  const drag = async (title, column) => {
    await cell(column).scrollIntoViewIfNeeded();
    await card(title).scrollIntoViewIfNeeded();
    const from = await card(title).boundingBox();
    const to = await cell(column).boundingBox();
    await page.mouse.move(from.x + 20, from.y + 10);
    await page.mouse.down();
    await page.mouse.move(from.x + 40, from.y + 20, { steps: 4 });
    await page.mouse.move(to.x + to.width / 2, to.y + 40, { steps: 12 });
    const drop = await cell(column).getAttribute('data-drop');
    const hint = await cell(column).locator('.sprout-board-drop-text').allInnerTexts();
    await page.mouse.up();
    return [drop, ...hint];
  };

  assert.equal(await lane('Order new labels'), 'To do');
  assert.equal(await lane('Write the pricing FAQ'), 'Done');
  assert.equal(await lane('Draft the launch note'), 'Needs you');
  await card('Draft the launch note').getByText('Which launch date should the note use?').waitFor();

  for (const width of [1440, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const viewport = page.locator('[data-task-board] .sprout-board-viewport');
    assert.equal(await viewport.evaluate(el => el.scrollWidth <= el.clientWidth), true, `All lanes fit at ${width}`);
    assert.equal(await page.locator('[data-task-board] .sprout-board-column-header').count(), 5);
  }
  const collapse = page.locator('.sprout-board-column-toggle').first();
  await collapse.click();
  assert.equal(await collapse.getAttribute('aria-expanded'), 'false');
  await collapse.click();

  await page.setViewportSize({ width: 375, height: 812 });
  await board.getByRole('heading', { name: /Needs input/ }).waitFor();
  assert.match(await board.getByRole('heading').first().innerText(), /Needs input/);
  assert.equal(await page.getByRole('navigation', { name: 'Task columns' }).count(), 0);
  assert.equal(await board.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  for (const label of ['Assignee', 'Visibility', 'Fields', 'Agent runs', 'New task']) {
    const bounds = await page
      .getByText(label, { exact: label !== 'Agent runs' })
      .first()
      .boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 375, `${label} fits on mobile`);
  }
  const draft = board.getByRole('link', { name: 'Draft the launch note', exact: true });
  const key = board.getByText('TUL-003');
  assert.ok((await key.boundingBox()).y > (await draft.boundingBox()).y);
  assert.equal(await key.evaluate(el => el.getClientRects().length), 1);
  await board.getByText('Which launch date should the note use?').waitFor();
  await page.getByRole('searchbox', { name: 'Search tasks' }).fill('no such task');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await draft.waitFor();
  await page.setViewportSize({ width: 640, height: 812 });
  await card('Order new labels').waitFor();
  await page.setViewportSize({ width: 1024, height: 768 });
  assert.deepEqual(await drag('Order new labels', 'Working'), ['blocked']);
  assert.equal(moves.length, 0);
  await page.setViewportSize({ width: 1280, height: 900 });
  await card('Order new labels').waitFor();

  assert.deepEqual(await drag('Order new labels', 'Done'), ['allowed', 'Drop to mark done']);
  await until(async () => (await lane('Order new labels')) === 'Done', 'The dropped card moves to Done');
  assert.deepEqual(await drag('Write the pricing FAQ', 'To do'), ['allowed', 'Drop to reopen']);
  await until(async () => (await lane('Write the pricing FAQ')) === 'To do', 'The reopened card moves to To do');
  assert.deepEqual(await drag('Draft the launch note', 'Queued'), ['allowed', 'Drop to run the agent']);
  await until(async () => (await lane('Draft the launch note')) === 'Queued', 'The agent is queued to run again');
  assert.deepEqual(moves, [
    ['done', 'Order new labels'],
    ['reopen', 'Write the pricing FAQ'],
    ['run', 'Draft the launch note'],
  ]);

  assert.deepEqual(await drag('Write the pricing FAQ', 'Working'), ['blocked']);
  assert.deepEqual(await drag('Write the pricing FAQ', 'Queued'), ['blocked']);
  assert.equal(await lane('Write the pricing FAQ'), 'To do', 'A task without an agent has nothing to run');
  assert.equal(moves.length, 3, 'Refused drops change nothing');

  const headers = page.locator('[data-task-board] .sprout-board-column-header');
  await until(async () => (await headers.count()) === columns.length, 'Every column has a header');
  assert.equal(await headers.locator('.sprout-status-spin').count(), 0, 'No column header spins');
  api.rows.set(rowId(4), { id: rowId(4), number: 4, title: 'Ship the samples', agent: null, state: null, values: {} });
  api.rows.get(rowId(3)).state = 'working';
  await card('Ship the samples').getByText('TUL-004').waitFor({ timeout: 15_000 });
  await until(async () => (await lane('Ship the samples')) === 'To do', 'The new task lands in To do');
  await until(async () => (await lane('Draft the launch note')) === 'Working', 'The run moves the card to Working');
  const working = headers.nth(columns.indexOf('Working'));
  await working.locator('[data-lane-icon="working"]').waitFor();
  assert.equal(await working.locator('.sprout-status-spin, [data-state="running"]').count(), 0, 'Working is still');
  assert.equal(await headers.locator('.sprout-status-spin').count(), 0, 'No column header spins with work under way');

  await card('Order new labels').getByText('TUL-001').waitFor();
  await card('Draft the launch note').getByText('TUL-003').waitFor();
  await until(async () => {
    if (page.url().endsWith('/acme/tasks/TUL-001')) return true;
    await card('Order new labels').click();
    return page.waitForURL('**/acme/tasks/TUL-001', { timeout: 2000 }).then(
      () => true,
      () => false,
    );
  }, 'Opening a card shows the task on its own page');
  await page.getByRole('heading', { name: 'TUL-001' }).or(page.getByText('TUL-001').first()).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Title' }).inputValue(), 'Order new labels');

  const comments = () => api.writes.filter(([kind]) => kind === 'comment').map(([, method, body]) => [method, body]);
  const conversation = page.getByRole('region', { name: 'Row thread' });
  const box = conversation.getByRole('textbox', { name: 'Comment' });
  await box.click();
  await box.pressSequentially('Please check @gr');
  const people = page.getByRole('listbox', { name: 'People you can mention' });
  await people.getByRole('option', { name: /Grace/ }).waitFor();
  assert.equal(await people.getByRole('option').count(), 1, 'Only people who can see the task are offered');
  await until(
    () => people.locator('img').evaluate(el => getComputedStyle(el).opacity === '1'),
    'The photo has faded in',
  );
  await captureBuilderScreenshot(page, 'task-comment-mention');
  assert.equal(await box.getAttribute('aria-expanded'), 'true');
  assert.equal(
    await page.locator(`[id="${await box.getAttribute('aria-activedescendant')}"]`).getAttribute('aria-selected'),
    'true',
  );
  await box.press('Escape');
  await people.waitFor({ state: 'detached' });
  await box.press('Enter');
  assert.equal(await box.inputValue(), 'Please check @gr\n', 'Escape leaves the text alone');
  await box.fill('Please check ');
  await box.press('End');
  await box.pressSequentially('@gra');
  await people.getByRole('option', { name: /Grace/ }).waitFor();
  await box.press('Enter');
  await people.waitFor({ state: 'detached' });
  assert.equal(await box.inputValue(), 'Please check @Grace ');
  await conversation.getByRole('button', { name: 'Remove mention of Grace' }).waitFor();
  await box.pressSequentially('today');
  await captureBuilderScreenshot(page, 'task-comment-mentioned');
  await conversation.getByRole('button', { name: 'Comment', exact: true }).click();
  await until(async () => (await box.inputValue()) === '', 'Sending clears the comment box');
  assert.deepEqual(comments().at(-1), [
    'POST',
    { body: 'Please check @Grace today', mentions: [teammate.id], attachmentIds: [] },
  ]);
  assert.equal(await conversation.getByRole('button', { name: 'Remove mention of Grace' }).count(), 0);

  await conversation.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = conversation.getByRole('textbox', { name: 'Edit comment' });
  await conversation.getByRole('button', { name: 'Remove mention of Grace' }).waitFor();
  await editor.fill('Please check @Grace tomorrow');
  await captureBuilderScreenshot(page, 'task-comment-edit');
  await conversation.getByRole('button', { name: 'Save comment' }).click();
  await editor.waitFor({ state: 'detached' });
  assert.deepEqual(comments().at(-1)[1].mentions, [teammate.id], 'Editing keeps the mention');
  await conversation.getByRole('button', { name: 'Edit', exact: true }).click();
  await conversation.getByRole('button', { name: 'Remove mention of Grace' }).click();
  await conversation.getByRole('button', { name: 'Save comment' }).click();
  await editor.waitFor({ state: 'detached' });
  assert.deepEqual(comments().at(-1)[1].mentions, [], 'A removed mention is not sent');

  const retry = conversation.getByRole('button', { name: 'Try again' });
  api.mentions.failing = true;
  await page.reload();
  await box.click();
  await box.fill('Ask ');
  await box.press('End');
  await box.pressSequentially('@gr');
  await retry.waitFor();
  await box.press('Shift+Tab');
  assert.ok(await retry.evaluate(el => el === document.activeElement), 'Try again can be reached from the keyboard');
  api.mentions.failing = false;
  await retry.press('Enter');
  await people.getByRole('option', { name: /Grace/ }).waitFor();
  assert.ok(await box.evaluate(el => el === document.activeElement), 'Trying again returns to the comment');
  await page.getByRole('textbox', { name: 'Title' }).focus();
  await people.waitFor({ state: 'detached' });
  api.mentions.failing = true;
  await page.reload();
  await conversation.getByRole('button', { name: 'Edit', exact: true }).click();
  await editor.click();
  await editor.fill('Ask ');
  await editor.press('End');
  await editor.pressSequentially('@gr');
  await retry.waitFor();
  await editor.press('Shift+Tab');
  assert.ok(await retry.evaluate(el => el === document.activeElement), 'Try again can be reached from the keyboard');
  api.mentions.failing = false;
  await retry.press('Enter');
  await people.getByRole('option', { name: /Grace/ }).waitFor();
  assert.ok(await editor.evaluate(el => el === document.activeElement), 'Trying again returns to the comment');
  await conversation.getByRole('button', { name: 'Save comment' }).focus();
  assert.equal(await people.count(), 1, 'The list stays while focus is in the comment form');
  await page.getByRole('textbox', { name: 'Title' }).focus();
  await people.waitFor({ state: 'detached' });
  api.mentions.extra.push(namesake);
  await page.reload();
  await box.click();
  await box.pressSequentially('Ask @Grace');
  await people.getByRole('option', { name: /Grace Lee/ }).waitFor();
  await box.press('Enter');
  assert.equal(await box.inputValue(), 'Ask @Grace ');
  await people.waitFor({ state: 'detached' });
  await box.press('Enter');
  assert.equal(await box.inputValue(), 'Ask @Grace \n', 'Enter after a mention does not add someone else');
  await box.press('Backspace');
  await box.pressSequentially('today or @Grace ');
  assert.equal(await people.count(), 0);
  await box.pressSequentially('L');
  await people.getByRole('option', { name: /Grace Lee/ }).waitFor();
  await captureBuilderScreenshot(page, 'task-comment-mention-longer-name');
  await box.press('Enter');
  assert.equal(await box.inputValue(), 'Ask @Grace today or @Grace Lee ');
  await conversation.getByRole('button', { name: 'Comment', exact: true }).click();
  await until(async () => (await box.inputValue()) === '', 'Sending clears the comment box');
  assert.deepEqual(comments().at(-1)[1].mentions, [teammate.id, namesake.membershipId]);

  const before = page.url();
  await page.getByRole('button', { name: 'New task', exact: true }).click();
  await page.getByRole('dialog', { name: 'New task' }).waitFor();
  assert.equal(page.url(), before, 'New task stays on the current page');

  let directoryDown = true;
  await page.route('**/actors', route =>
    directoryDown ? route.fulfill({ status: 503, json: { error: 'actors-unavailable' } }) : route.fallback(),
  );
  await page.goto(`${origin}/acme/tasks`);
  await page.evaluate(() => indexedDB.databases().then(all => all.forEach(db => indexedDB.deleteDatabase(db.name))));
  await page.reload();
  await page.getByRole('button', { name: 'New task', exact: true }).click();
  const composer = page.getByRole('dialog', { name: 'New task' });
  await composer.getByRole('button', { name: 'Assignee: Assignee' }).click();
  await page.getByText('People and agents could not be loaded.').waitFor();
  await captureBuilderScreenshot(page, 'assignee-load-failed');
  directoryDown = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('option', { name: teammate.name, exact: true }).first().click();
  await composer.getByRole('button', { name: `Assignee: ${teammate.name}` }).waitFor();
  await captureBuilderScreenshot(page, 'assignee-recovered');
  const createdRow = async title => {
    await composer.getByRole('textbox', { name: 'Title' }).fill(title);
    await composer.getByRole('button', { name: /^Create/ }).click();
    await composer.waitFor({ state: 'hidden' });
    return moves.find(([kind, , , body]) => kind === 'row' && body.values?.[taskFields.title]?.value === title)[3];
  };
  await composer.getByRole('button', { name: /^Visibility:/ }).click();
  await page.getByRole('button', { name: 'Remove Member', exact: true }).click();
  await page.keyboard.press('Escape');
  assert.equal(
    (await createdRow('Draft the review')).shareWithAssignee,
    false,
    'Removing the assignee keeps it private',
  );
  await page.getByRole('button', { name: 'New task', exact: true }).last().click();
  await composer.getByRole('button', { name: 'Assignee: Assignee' }).click();
  await page.getByRole('option', { name: teammate.name, exact: true }).first().click();
  assert.equal('shareWithAssignee' in (await createdRow('Send the bill')), false);
  assert.deepEqual(errors, [], 'No browser runtime errors');
  console.log('Tasks board moves cards by meaning and refuses the rest.');
} catch (error) {
  console.error('Unmocked API requests:', api.unhandled);
  await captureBrowserFailure(page, 'task-board');
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
