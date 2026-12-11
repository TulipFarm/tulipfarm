import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchInventory } from '../src/preloader.ts';
import { matchedInventorySources } from '../src/workspace-inventory.ts';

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
  const catalogInventory = {
    ...inventory,
    availableModels: {
      defaultModelId: 'acme-chat',
      models: [{ id: 'acme-chat', name: 'Acme Chat', vendor: 'acme', provider: 'azure', available: true }],
    },
  };
  assert.deepEqual(
    matchInventory(catalogInventory, 'switch this to Acme Chat').availableModels,
    catalogInventory.availableModels,
  );
  assert.equal('availableModels' in matchInventory(catalogInventory, 'show leads'), false);
});

test('matchedInventorySources excludes unmatched agents, tables, and skills and keeps matched and preloaded sources', () => {
  const tableSource = { kind: 'table-schema' as const, tableId: id(1), revision: 'rev-1' };
  const agentSource = { kind: 'agent-definition' as const, agentId: id(3), revision: 'a'.repeat(40) };
  const inheritedMemory = { kind: 'personal-memory' as const, membershipId: id(9) };
  const skillId = id(4);
  const skillSource = { kind: 'workspace-skill' as const, skillId, revision: 'b'.repeat(64) };
  const read = {
    inventory: {
      visibility: 'requester-readable' as const,
      complete: true as const,
      tables: [{ id: id(1), name: 'Leads', savedRevision: 'rev-1' }],
      agents: [{ id: id(3), name: 'Ticket Triage', savedRevision: 'a'.repeat(40), definitionRevision: 'c'.repeat(64) }],
      workflows: [],
      skills: [
        {
          id: skillId,
          name: 'Release Notes',
          description: 'Draft release notes',
          revision: 'b'.repeat(64),
          status: 'reviewed' as const,
        },
      ],
      directoryNames: { members: [], teams: [] },
      availableModels: [],
    },
    sources: [tableSource, agentSource, inheritedMemory, skillSource],
    itemSources: {
      tables: new Map([[id(1), [tableSource]]]),
      agents: new Map([[id(3), [agentSource, inheritedMemory]]]),
      skills: new Map([[skillId, [skillSource]]]),
    },
  };
  assert.deepEqual(matchedInventorySources(read, 'Create a morning health check workflow'), []);
  assert.deepEqual(matchedInventorySources(read, 'Show my leads'), [tableSource]);
  assert.deepEqual(matchedInventorySources(read, 'Run ticket triage'), [agentSource, inheritedMemory]);
  assert.deepEqual(matchedInventorySources(read, 'Create a morning health check workflow', [skillId]), [skillSource]);
});
