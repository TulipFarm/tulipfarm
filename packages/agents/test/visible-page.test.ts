import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccessDenied, SourceAuthorizationUnavailable } from '@tulipfarm/access';
import { visiblePage } from '../src/visible-page.ts';

test('visible pages skip denied batches and authorize the lookahead before issuing a cursor', async () => {
  const rows = Array.from({ length: 205 }, (_, index) => ({
    id: String(index).padStart(4, '0'),
    name: `Agent ${index}`,
  }));
  const load = async (after, limit) => rows.filter(row => !after || row.id > after).slice(0, limit);
  const authorize = async row => {
    if (!['0101', '0201', '0204'].includes(row.id)) throw new AccessDenied();
  };
  assert.deepEqual(await visiblePage({ limit: 2 }, load, authorize), {
    items: [
      { id: '0101', name: 'Agent 101' },
      { id: '0201', name: 'Agent 201' },
    ],
    nextCursor: '0201',
  });
  assert.deepEqual(await visiblePage({ limit: 2, after: '0201' }, load, authorize), {
    items: [{ id: '0204', name: 'Agent 204' }],
    nextCursor: null,
  });
});

test('an unavailable authorization or exhausted scan cannot claim an empty final page', async () => {
  const rows = [{ id: '1' }, { id: '2' }];
  await assert.rejects(
    visiblePage(
      { limit: 1 },
      async () => rows,
      async row => {
        if (row.id === '2') throw new SourceAuthorizationUnavailable();
      },
    ),
    SourceAuthorizationUnavailable,
  );
  await assert.rejects(
    visiblePage(
      { limit: 1 },
      async () => Array.from({ length: 100 }, (_, index) => ({ id: String(index) })),
      async () => {
        throw new AccessDenied();
      },
    ),
    SourceAuthorizationUnavailable,
  );
  assert.deepEqual(
    await visiblePage(
      { limit: 2 },
      async () => rows,
      async () => {},
    ),
    { items: rows, nextCursor: null },
  );
});

test('a page authorizes rows together, never past its lookahead, and keeps each row’s own result', async () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({ id: String(index).padStart(3, '0') }));
  const load = async (after, limit) => rows.filter(row => !after || row.id > after).slice(0, limit);
  const client = { query: async () => ({ rows: [] }) };
  const seen = [];
  let running = 0;
  let widest = 0;
  const authorize = async row => {
    seen.push(row.id);
    widest = Math.max(widest, ++running);
    await new Promise(resolve => setTimeout(resolve, row.id === '000' ? 10 : 1));
    running--;
    if (row.id === '001') throw new AccessDenied();
    if (row.id === '012') throw new SourceAuthorizationUnavailable();
  };
  assert.deepEqual(await visiblePage({ limit: 4 }, load, authorize, client), {
    items: ['000', '002', '003', '004'].map(id => ({ id })),
    nextCursor: '004',
  });
  assert.deepEqual(seen, ['000', '001', '002', '003', '004', '005']);
  assert.ok(widest > 1);
  await assert.rejects(visiblePage({ limit: 50 }, load, authorize, client), SourceAuthorizationUnavailable);
});

test('a page reports the database error, not the aborted statements queued behind it', async () => {
  const failure = Object.assign(new Error('lock timeout'), { code: '55P03' });
  const aborted = Object.assign(new Error('transaction aborted'), { code: '25P02' });
  await assert.rejects(
    visiblePage(
      { limit: 5 },
      async () => [{ id: '1' }, { id: '2' }, { id: '3' }],
      async row => {
        if (row.id === '1') throw new AccessDenied();
        throw row.id === '2' ? aborted : failure;
      },
      { query: async () => ({ rows: [] }) },
    ),
    error => error === failure,
  );
});
