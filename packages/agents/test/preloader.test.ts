import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchInventory } from '../src/preloader.ts';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const inventory = {
  tables: [
    { id: id(1), name: 'Leads' },
    { id: id(2), name: 'Support Tickets' },
  ],
  agents: [{ id: id(3), name: 'Ticket Triage' }],
  workflows: [],
  skills: [],
  availableModels: [{ id: 'gpt-5', provider: 'openai' }],
};

test('a greeting carries counts and no matched items or models', () => {
  assert.deepEqual(matchInventory(inventory, 'hi'), {
    counts: { tables: 2, agents: 1, workflows: 0, skills: 0 },
    matched: {},
  });
});

test('a plural or singular name in the request matches the item', () => {
  const { matched } = matchInventory(inventory, 'Add a lead for Acme and triage new tickets');
  assert.deepEqual(matched.tables, [inventory.tables[0], inventory.tables[1]]);
  assert.deepEqual(matched.agents, inventory.agents);
});

test('each kind keeps at most eight best matches', () => {
  const tables = Array.from({ length: 12 }, (_, n) => ({ id: id(n + 10), name: `Leads ${n}` }));
  const { counts, matched } = matchInventory({ ...inventory, tables }, 'leads');
  assert.equal(counts.tables, 12);
  assert.equal(matched.tables.length, 8);
});

test('available models appear only when the request is about agents or models', () => {
  assert.equal('availableModels' in matchInventory(inventory, 'show leads'), false);
  assert.deepEqual(matchInventory(inventory, 'create an agent').availableModels, inventory.availableModels);
});
