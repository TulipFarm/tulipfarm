import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import { chromium } from 'playwright';
import { normalizeQueryRequest, printRsql } from '@tulipfarm/tables/query';
import { startBuiltApp } from './built-app.fixture.ts';
import { chatCatalog } from './chat-catalog.fixture.ts';

const workspace = {
  id: randomUUID(),
  slug: 'acme',
  name: 'Acme',
  status: 'ready',
  createdAt: '2026-10-02T00:00:00Z',
  soulCommit: 'a'.repeat(40),
};
const memberId = randomUUID(),
  teamId = randomUUID(),
  tableId = randomUUID(),
  nameId = randomUUID(),
  startId = randomUUID(),
  revision = 'a'.repeat(40);
const definition = {
  formatVersion: 2,
  id: tableId,
  owningTeamId: teamId,
  label: 'Deliveries',
  fields: [
    { id: nameId, label: 'Name', kind: 'text', required: false, maxLength: 200 },
    { id: startId, label: 'Start', kind: 'date', required: false },
  ],
  uniqueKeys: [],
};
const day = index => new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10);
const record = (name, start) => ({
  id: randomUUID(),
  token: randomUUID(),
  values: {
    ...(name ? { [nameId]: { kind: 'text', value: name } } : {}),
    ...(start ? { [startId]: { kind: 'date', value: start } } : {}),
  },
});
const dated = Array.from({ length: 120 }, (_, index) =>
  record(index === 1 ? null : `Delivery ${index + 1}`, day(index)),
);
const undated = ['Lost', 'Unplanned', 'Waiting'].map(name => record(name, null));
const records = [...dated, ...undated].sort((a, b) => a.id.localeCompare(b.id));

const startOf = row => row.values[startId]?.value;
const matches = (row, node) => {
  if (!node) return true;
  if (node.kind === 'all') return node.nodes.every(item => matches(row, item));
  if (node.kind === 'any') return node.nodes.some(item => matches(row, item));
  const value = row.values[node.fieldId]?.value;
  if (node.op === 'empty') return value === undefined;
  if (node.op === 'not-empty') return value !== undefined;
  if (node.op === 'gte') return value !== undefined && value >= node.values[0];
  if (node.op === 'lte') return value !== undefined && value <= node.values[0];
  throw new Error(`Unexpected filter ${node.op}`);
};
function answer(request) {
  const { query, rsql } = normalizeQueryRequest(definition, request);
  const found = records.filter(row => matches(row, query.where));
  const common = { query, rsql, references: {} };
  if (query.mode === 'summary')
    return {
      ...common,
      mode: 'summary',
      groups: [{ keys: [], values: [String(found.length)] }],
      groupCount: '1',
      nextCursor: null,
    };
  if (query.sort[0]) {
    assert.deepEqual(query.sort, [{ fieldId: startId, direction: 'asc' }]);
    found.sort((a, b) => (startOf(a) ?? '~').localeCompare(startOf(b) ?? '~'));
  }
  const offset = Number(query.after ?? 0);
  const end = offset + query.limit;
  return {
    ...common,
    mode: 'rows',
    records: found.slice(offset, end),
    total: query.after ? null : String(found.length),
    nextCursor: end < found.length ? String(end) : null,
  };
}

let app, browser;
before(async () => {
  app = await startBuiltApp({ devMode: true });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await app?.close();
});

async function openTimeline(t, search = '', { failCount = () => false } = {}) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
  t.after(() => page.close());
  page.setDefaultTimeout(15_000);
  await page.route('**/v1/**', async route => {
    const path = new URL(route.request().url()).pathname;
    let json;
    if (path.endsWith('/query') && route.request().postDataJSON().request.options?.mode === 'summary' && failCount())
      return route.fulfill({ status: 503, json: { error: 'Unavailable' } });
    if (path === '/v1/auth/get-session')
      json = {
        session: { id: 'session-ada', userId: 'ada' },
        user: { id: 'ada', name: 'Ada', email: 'ada@example.com' },
      };
    else if (path === '/v1/workspaces') json = [workspace];
    else if (path === '/v1/workspaces/acme') json = workspace;
    else if (path.endsWith('/model-catalog')) json = chatCatalog;
    else if (path.endsWith('/governance/me'))
      json = {
        membershipId: memberId,
        role: 'member',
        teams: [{ id: teamId, name: 'Support', description: '', membershipIds: [memberId] }],
        capabilities: { manageGovernance: false, canLeave: true },
      };
    else if (path.endsWith(`/tables/${tableId}`))
      json = {
        id: tableId,
        saved: null,
        applied: { revision, definition, appliedAt: workspace.createdAt },
        rowPermissions: { create: true, update: true, delete: true },
      };
    else if (path.endsWith(`/tables/${tableId}/query`)) json = answer(route.request().postDataJSON().request);
    else json = { items: [], entries: [], tables: [], conversations: [], nextCursor: null };
    await route.fulfill({ json });
  });
  await page.goto(`${app.origin}/acme/tables/${tableId}?view=timeline${search}`);
  const timeline = page.locator('[data-slot="timeline"]');
  await timeline.locator('[data-slot="timeline-row"]').first().waitFor();
  return { page, timeline };
}
const titles = timeline => timeline.locator('.sprout-timeline-label-title').allInnerTexts();
const expected = rows => rows.map(row => row.values[nameId]?.value ?? 'Untitled row');

test('timeline pages follow each other in start order across the whole table', async t => {
  const { page, timeline } = await openTimeline(t);
  await page.getByRole('heading', { name: '123 rows', exact: true }).waitFor();
  await timeline.getByText('3 rows without Start', { exact: true }).waitFor();
  assert.deepEqual(await titles(timeline), expected(dated.slice(0, 50)));
  const next = page.getByRole('button', { name: 'Next rows', exact: true });
  await next.click();
  await timeline.getByText('Delivery 51', { exact: true }).waitFor();
  assert.deepEqual(await titles(timeline), expected(dated.slice(50, 100)));
  await next.click();
  await timeline.getByText('Delivery 101', { exact: true }).waitFor();
  assert.deepEqual(await titles(timeline), expected(dated.slice(100)));
  await timeline.getByText('3 rows without Start', { exact: true }).waitFor();
});

test('timeline keeps the applied filter when it orders rows', async t => {
  const where = printRsql(definition, { kind: 'rule', fieldId: startId, op: 'gte', values: ['2026-04-01'] });
  const { page, timeline } = await openTimeline(t, `&where=${encodeURIComponent(where)}`);
  assert.deepEqual(await titles(timeline), expected(dated.slice(90)));
  await page.getByRole('heading', { name: /^30 / }).waitFor();
  assert.equal(await timeline.getByText(/without Start/).count(), 0);
});

test('timeline tooltip names a row by its title', async t => {
  const { page, timeline } = await openTimeline(t);
  const tooltip = page.locator('.recharts-tooltip-wrapper');
  const points = timeline.locator('.sprout-timeline-point');
  await points.nth(0).hover();
  await tooltip.getByText('Delivery 1', { exact: true }).waitFor();
  assert.match(await tooltip.innerText(), /Jan 1, 2026/);
  await points.nth(1).hover();
  await tooltip.getByText('Untitled row', { exact: true }).waitFor();
  assert.equal(await page.getByText(/^Row [0-9a-f]{8}$/).count(), 0);
});

test('timeline opens the rows without a start in one click and comes back whole', async t => {
  const { page, timeline } = await openTimeline(t);
  await timeline.getByRole('button', { name: 'Show rows without Start', exact: true }).click();
  const table = page.locator('table[data-slot=table]');
  await table.getByText('Lost', { exact: true }).waitFor();
  assert.equal(await table.locator('tbody tr').count(), 3);
  for (const row of undated) await table.getByText(row.values[nameId].value, { exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Timeline', exact: true }).click();
  await timeline.getByText('Delivery 1', { exact: true }).waitFor();
  assert.deepEqual(await titles(timeline), expected(dated.slice(0, 50)));
});

test('timeline comes back whole when the filter has alternatives', async t => {
  const where = printRsql(definition, {
    kind: 'any',
    nodes: [
      { kind: 'rule', fieldId: startId, op: 'empty', values: [] },
      { kind: 'rule', fieldId: startId, op: 'lte', values: ['2026-01-05'] },
    ],
  });
  const { page, timeline } = await openTimeline(t, `&where=${encodeURIComponent(where)}`);
  assert.deepEqual(await titles(timeline), expected(dated.slice(0, 5)));
  await timeline.getByRole('button', { name: 'Show rows without Start', exact: true }).click();
  await page.locator('table[data-slot=table]').getByText('Lost', { exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Timeline', exact: true }).click();
  await timeline.getByText('Delivery 1', { exact: true }).waitFor();
  assert.deepEqual(await titles(timeline), expected(dated.slice(0, 5)));
});

test('timeline says when it could not count rows without a start and recovers', async t => {
  let failing = true;
  const { page, timeline } = await openTimeline(t, '', { failCount: () => failing });
  const alert = page.getByRole('alert').filter({ hasText: 'Couldn’t count rows without Start' });
  await alert.waitFor();
  failing = false;
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await timeline.getByText('3 rows without Start', { exact: true }).waitFor();
  await alert.waitFor({ state: 'detached' });
});
