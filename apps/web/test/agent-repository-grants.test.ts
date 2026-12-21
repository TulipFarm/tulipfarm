import assert from 'node:assert/strict';
import { test } from 'node:test';
import { repositoryGrantClient } from '../src/features/agents/repository-grants.ts';
import { completionPolicy } from '../src/features/coding-runs/completion-policy.ts';

test('repository grants read and replace only the selected GitHub scope, including revoking all actions', async () => {
  const agentId = '33333333-3333-4333-8333-333333333333';
  const revision = 'a'.repeat(64);
  const scope = { agentId, revision, repositoryId: '9007199254740993', identityId: '42' };
  const writes: unknown[] = [];
  const client = repositoryGrantClient(async (path, method, body) => {
    assert.equal(path, `/${agentId}/repository-grants/9007199254740993/42/${revision}`);
    if (method === 'GET') return { actions: [] };
    assert.equal(method, 'PUT');
    writes.push(body);
    return { saved: true };
  });
  assert.deepEqual(await client.read(scope, new AbortController().signal), []);
  await client.replace(scope, ['review', 'repair']);
  await client.replace(scope, []);
  await assert.rejects(client.replace({ ...scope, identityId: agentId }, ['merge']));
  await assert.rejects(client.replace({ ...scope, revision: revision.slice(0, 40) }, ['approve']));
  assert.deepEqual(writes, [{ actions: ['review', 'repair'] }, { actions: [] }]);
});

test('coding approval distinguishes local work, opening a PR, readiness and confirmed merge', () => {
  assert.match(completionPolicy({ pullRequest: false }), /nothing is pushed/i);
  const open = completionPolicy({ pullRequest: true });
  assert.equal(open, completionPolicy({ pullRequest: true, completion: 'open' }));
  assert.match(open, /push.*stop/i);
  assert.match(completionPolicy({ pullRequest: true, completion: 'ready' }), /checks.*approval/i);
  assert.match(completionPolicy({ pullRequest: true, completion: 'merge' }), /GitHub confirms.*merge/i);
});
