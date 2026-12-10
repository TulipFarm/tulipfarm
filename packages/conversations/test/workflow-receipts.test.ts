import assert from 'node:assert/strict';
import test from 'node:test';
import { workflowReferences } from '../src/workflow-receipts.ts';

const actor = {
  kind: 'human' as const,
  userId: '11111111-1111-4111-8111-111111111111',
  membershipId: '22222222-2222-4222-8222-222222222222',
};

const workflowId = '33333333-3333-4333-8333-333333333333';
const revision = '44444444-4444-4444-8444-444444444444';

test('workflowReferences ignores workflows.list so listing workflows does not render cards for every workflow', async () => {
  const tx = {
    schema: 'ws_test',
    client: {
      async query() {
        throw new Error('should not query for workflows.list');
      },
    },
  };
  const refs = await workflowReferences(tx as never, actor, {
    tool: 'workflows.list',
    status: 'completed',
    output: {
      result: {
        workflows: [{ id: workflowId, revision, name: 'Morning health check' }],
      },
    },
  });
  assert.equal(refs, undefined);
});
