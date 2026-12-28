import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RowView } from '@tulipfarm/conversations/row-view';
import { linkParts, tableViewFor } from '../src/features/chat/record-link-text.ts';

const orders = '11111111-1111-4111-8111-111111111111';
const customers = '22222222-2222-4222-8222-222222222222';
const row = '33333333-3333-4333-8333-333333333333';
const link = (label: string, table = orders) => `[${label}](/tables/${table}?row=${row})`;
const view = (tableId: string, recordIds?: string[]) => ({ tableId, ...(recordIds ? { recordIds } : {}) }) as RowView;

test('record links are found alone, inside other text and side by side', () => {
  const href = `/tables/${orders}?row=${row}`;
  assert.deepEqual(linkParts('SO-01003'), ['SO-01003']);
  assert.deepEqual(linkParts(link('SO-01003')), [{ label: 'SO-01003', href, tableId: orders }]);
  assert.deepEqual(linkParts(`Order ${link('#42')} (rush)`), [
    'Order ',
    { label: '#42', href, tableId: orders },
    ' (rush)',
  ]);
  assert.equal(linkParts(`${link('A')}, ${link('B')}`).length, 3);
  assert.deepEqual(linkParts(link('Harbor \\[old\\]')), [{ label: 'Harbor [old]', href, tableId: orders }]);
});

test('Knowledge sources are found alone, after text and beside record links', () => {
  const source = '[Harrow Road notice](#knowledge-citation=44444444-4444-4444-8444-444444444444:0)';
  const part = { label: 'Harrow Road notice', citationId: '44444444-4444-4444-8444-444444444444:0' };
  assert.deepEqual(linkParts(source), [part]);
  assert.deepEqual(linkParts(`For Scotland. ${source}`), ['For Scotland. ', part]);
  assert.deepEqual(linkParts(`${link('SO-1')} ${source}`).slice(1), [' ', part]);
  const listed = view(orders);
  assert.equal(tableViewFor([{ order: `${link('SO-1')} ${source}` }], ['order'], [listed]), listed);
  assert.equal(tableViewFor([{ note: source }], ['note'], [listed]), undefined);
});

test('a link to anything but a record or a source stays as written', () => {
  for (const text of [
    '[x](#knowledge-citation=made-up)',
    '[x](#knowledge-citation=44444444-4444-4444-8444-444444444444)',
    '[x](https://example.com)',
    '[x](/settings)',
    '[x](javascript:alert(1))',
    '[open',
    '',
  ])
    assert.equal(
      linkParts(text)
        .map(part => (typeof part === 'string' ? part : 'link'))
        .join(''),
      text,
    );
});

test('show all opens the listed table that the rows are about', () => {
  const both = [{ order: link('SO-1'), customer: link('Harbor', customers) }];
  const listed = view(orders);
  assert.equal(tableViewFor(both, ['order', 'customer'], [listed]), listed);
  assert.equal(tableViewFor(both, ['order', 'customer'], [view(customers), listed]), listed);
  assert.equal(tableViewFor(both, ['order', 'customer'], [view(orders, [row])]), undefined);
  assert.equal(tableViewFor([{ order: 'SO-1' }], ['order'], [listed]), undefined);
  assert.equal(tableViewFor([{ a: link('A') }, { a: link('B', customers) }], ['a'], [listed]), undefined);
});
