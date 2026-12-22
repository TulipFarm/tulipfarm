import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { withCredits } from './credits-fixture.ts';

test("personal credit usage covers only the caller's own flows on shared agents", { timeout: 60000 }, async () => {
  await withCredits(async ({ app, w, admin, alice, bob, shared, chat, delegated, task, spend, revoked, scheduled }) => {
    for (const person of [alice, bob]) {
      await spend(await chat(person), 'chat', null);
      await spend(await delegated(person, shared), 'agent', shared.id);
      await spend(await task(person), 'agent', shared.id);
      await spend(await scheduled(person), 'agent', shared.id);
    }
    await spend(await delegated(alice, revoked), 'agent', revoked.id, false);
    await spend(randomUUID(), 'other', null);
    const read = async who => {
      const response = await app.inject({
        method: 'GET',
        url: `/workspaces/${w.id}/credits`,
        headers: { 'x-test-user': who.id },
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };
    const rows = summary =>
      summary.breakdown
        .map(({ agentId, agentName, activity, calls, credits }) => ({ agentId, agentName, activity, calls, credits }))
        .sort((a, b) => `${a.activity}${a.agentName}`.localeCompare(`${b.activity}${b.agentName}`));
    const mine = await read(alice);
    assert.equal(mine.scope, 'personal');
    assert.deepEqual(rows(mine), [
      { agentId: null, agentName: null, activity: 'agent', calls: 1, credits: 0 },
      { agentId: shared.id, agentName: 'Shared helper', activity: 'agent', calls: 3, credits: 0.3 },
      { agentId: null, agentName: null, activity: 'chat', calls: 1, credits: 0.1 },
    ]);
    assert.deepEqual(
      { used: mine.used, held: mine.held, unfunded: mine.unfunded },
      { used: 0.4, held: 0.1, unfunded: undefined },
    );
    assert.equal(JSON.stringify(mine).includes(revoked.id), false);
    const theirs = await read(bob);
    assert.deepEqual(rows(theirs), [
      { agentId: shared.id, agentName: 'Shared helper', activity: 'agent', calls: 3, credits: 0.3 },
      { agentId: null, agentName: null, activity: 'chat', calls: 1, credits: 0.1 },
    ]);
    assert.deepEqual({ used: theirs.used, held: theirs.held }, { used: 0.4, held: 0 });
    const workspace = await read(admin);
    assert.equal(workspace.scope, 'workspace');
    assert.deepEqual(
      { used: workspace.used, held: workspace.held, unfunded: workspace.unfunded },
      { used: 0.9, held: 0.1, unfunded: 0 },
    );
    assert.equal(
      workspace.breakdown.every(row => row.agentId === null),
      true,
    );
    assert.equal(mine.available, workspace.available);
    assert.equal(theirs.granted, workspace.granted);
  });
});
