import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { lockAuthorization } from '@tulipfarm/access';
import { mcpFixture } from './fixture.ts';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';

test('fresh and populated migrations, restricted SQL, owner privacy and explicit grants', async () => {
  const f = await mcpFixture();
  try {
    const personal = await f.connect();
    for (const actor of [f.admin, f.members[1]]) {
      assert.deepEqual(await f.service.list(f.one.id, actor), []);
      await assert.rejects(f.service.status(f.one.id, actor, personal.id), /Resource not found/);
    }
    const sql = statement => f.runtime.transaction(f.one.id, commonCompatibility, tx => tx.client.query(statement));
    await assert.rejects(sql(`SELECT * FROM ${f.table('integrations', f.two)}`), error => error.code === '42501');
    for (const table of ['actions', 'decisions', 'claims', 'receipts', 'reconciliations', 'tool_revisions']) {
      await assert.rejects(sql(`DELETE FROM ${f.table(table)}`), error => error.code === '42501');
      await assert.rejects(
        sql(
          `UPDATE ${f.table(table)} SET ${table === 'tool_revisions' ? 'name=name' : table === 'actions' || table === 'reconciliations' ? 'id=id' : 'action_id=action_id'}`,
        ),
        error => error.code === '42501',
      );
    }
    for (const table of ['decisions', 'reconciliations'])
      await assert.rejects(sql(`INSERT INTO ${f.table(table)} DEFAULT VALUES`), error => error.code === '42501');
    const stored = (
      await f.db.platform.query(`SELECT credential FROM ${f.table('integrations')} WHERE id=$1`, [personal.id])
    ).rows[0];
    assert.ok(!JSON.stringify(stored).includes('synthetic-private-mcp-secret'));
    const shared = await f.connect(f.admin, 'shared');
    await assert.rejects(f.select(shared, f.members[1]), /Resource not found/);
    const teamId = randomUUID();
    await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')} (id,name) VALUES ($1,'MCP users')`, [teamId]);
    await assert.rejects(
      f.service.setGrants(f.one.id, f.admin, shared.id, { expectedVersion: 1, memberIds: [], teamIds: [teamId] }),
      /Resource not found/,
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2),($3,$2)`,
      [f.members[1].membershipId, teamId, f.admin.membershipId],
    );
    await f.service.setGrants(f.one.id, f.admin, shared.id, {
      expectedVersion: 1,
      memberIds: [f.members[0].membershipId],
      teamIds: [teamId],
    });
    for (const actor of f.members)
      assert.equal((await f.service.status(f.one.id, actor, shared.id)).capabilities.use, true);
    await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET removed_at=clock_timestamp() WHERE id=$1`, [
      f.members[0].membershipId,
    ]);
    const rejoined = { ...f.members[0], membershipId: randomUUID() };
    await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      rejoined.membershipId,
      rejoined.userId,
    ]);
    await assert.rejects(f.service.status(f.one.id, rejoined, personal.id), /Resource not found/);
    await assert.rejects(f.service.status(f.one.id, rejoined, shared.id), /Resource not found/);
    await assert.rejects(f.service.status(f.one.id, f.members[0], personal.id), /Resource not found/);
  } finally {
    await f.close();
  }
});

test('sharing with the whole workspace covers people who join later and ends with their membership', async () => {
  const f = await mcpFixture();
  try {
    await assert.rejects(
      f.service.create(f.one.id, f.members[0], {
        name: 'Mine',
        endpoint: 'https://mcp.example.com/tools',
        ownership: 'personal',
        workspace: true,
        credential: { kind: 'bearer', token: 'synthetic-private-mcp-secret' },
      }),
    );
    const integration = await f.service.create(f.one.id, f.admin, {
      name: 'Team MCP',
      endpoint: 'https://mcp.example.com/tools',
      ownership: 'shared',
      workspace: true,
      credential: { kind: 'bearer', token: 'synthetic-private-mcp-secret' },
    });
    await f.service.discover(f.one.id, f.admin, integration.id);
    const joined = { kind: 'human', userId: randomUUID(), membershipId: randomUUID() };
    await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      joined.membershipId,
      joined.userId,
    ]);
    const status = await f.service.status(f.one.id, joined, integration.id);
    assert.equal(status.capabilities.use, true);
    assert.equal(status.capabilities.manage, false);
    await f.select(integration, joined);
    assert.equal((await f.service.grants(f.one.id, f.admin, integration.id)).workspace, true);
    await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET removed_at=clock_timestamp() WHERE id=$1`, [
      joined.membershipId,
    ]);
    await assert.rejects(f.service.status(f.one.id, joined, integration.id), /Resource not found/);
    const { grantsVersion } = await f.service.status(f.one.id, f.admin, integration.id);
    await f.service.setGrants(f.one.id, f.admin, integration.id, {
      expectedVersion: grantsVersion,
      memberIds: [],
      teamIds: [],
      workspace: false,
    });
    await assert.rejects(f.service.status(f.one.id, f.members[1], integration.id), /Resource not found/);
  } finally {
    await f.close();
  }
});
test('a private chat runs tools set to run without asking and waits for exact approval of the rest', async () => {
  const f = await mcpFixture();
  try {
    const integration = await f.connect();
    const read = await f.propose(integration, f.members[0], undefined, 'read');
    assert.equal(read.status, 'ready');
    assert.equal(read.requiresConsent, false);
    assert.equal((await f.service.dispatch(f.one.id, read.id)).status, 'succeeded');
    f.calls.length = 0;
    const action = await f.propose(integration);
    assert.equal(action.status, 'awaiting-approval');
    assert.equal(action.requiresConsent, false);
    await assert.rejects(f.service.dispatch(f.one.id, action.id), /approval-required/);
    await assert.rejects(
      f.service.decide(f.one.id, f.members[1], action.id, { digest: action.digest, decision: 'approve' }),
      /Resource not found/,
    );
    await assert.rejects(
      f.service.decide(f.one.id, f.members[0], action.id, { digest: 'changed', decision: 'approve' }),
      /conflict/,
    );
    await f.approve(action);
    const outcomes = await Promise.all([
      f.service.dispatch(f.one.id, action.id),
      f.make().dispatch(f.one.id, action.id),
    ]);
    assert.ok(outcomes.every(outcome => ['succeeded', 'dispatched'].includes(outcome.status)));
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0].arguments, { text: 'private input' });
    const claim = (
      await f.db.platform.query(`SELECT deadline FROM ${f.table('claims')} WHERE action_id=$1`, [action.id])
    ).rows[0];
    assert.equal(f.calls[0].deadline, claim.deadline.getTime());
    assert.equal(
      (await f.service.action(f.one.id, f.members[0], action.id)).receipt.result.content[0].text,
      'provider result',
    );
    assert.equal((await f.make().dispatch(f.one.id, action.id)).status, 'succeeded');
    assert.equal(f.calls.length, 1);
    await f.service.setLifecycle(f.one.id, f.members[0], integration.id, 'disabled');
    await assert.rejects(f.service.action(f.one.id, f.members[0], action.id), /integration-unavailable/);
    await assert.rejects(
      f.service.requireSource(f.one.id, f.members[0], {
        kind: 'mcp-integration',
        integrationId: integration.id,
        authorizationEpoch: 1,
      }),
    );
  } finally {
    await f.close();
  }
});

test('drift invalidates only changed tool, expired approvals cannot dispatch and source revocation blocks disclosure', async () => {
  const f = await mcpFixture();
  try {
    const integration = await f.connect();
    const action = await f.propose(integration);
    await f.approve(action);
    f.setTools(
      f.getTools().map(tool => (tool.name === 'write' ? { ...tool, description: 'Changed instructions' } : tool)),
    );
    await assert.rejects(f.service.dispatch(f.one.id, action.id), /incompatible-tool/);
    assert.equal(f.calls.length, 0);
    const policies = await f.service.tools(f.one.id, f.members[0], integration.id);
    assert.equal(policies.find(tool => tool.name === 'write').standing_exception, false);
    assert.ok(policies.find(tool => tool.name === 'read').enabled_revision);
    const expired = await f.propose(integration, f.members[0], undefined, 'read');
    await f.approve(expired);
    await f.db.platform.query(
      `UPDATE ${f.table('actions')} SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`,
      [expired.id],
    );
    await assert.rejects(f.service.dispatch(f.one.id, expired.id), /expired/);
    const origin = f.origin();
    const tableId = randomUUID();
    f.sources.add(tableId);
    f.origins.get(origin.conversationId).sources = [{ kind: 'table', tableId }];
    await f.select(integration, f.members[0], origin);
    const protectedAction = await f.propose(integration, f.members[0], origin, 'read');
    await f.approve(protectedAction);
    f.sources.delete(tableId);
    await assert.rejects(f.service.dispatch(f.one.id, protectedAction.id), /source denied/);
    await assert.rejects(f.service.action(f.one.id, f.members[0], protectedAction.id), /source denied/);
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('unknown outcomes barrier the integration, observations never rewrite receipts and claims never replay', async () => {
  const f = await mcpFixture();
  try {
    const integration = await f.connect();
    const action = await f.propose(integration);
    await f.approve(action);
    f.setCall(async () => {
      throw new Error('provider may have executed synthetic-private-mcp-secret');
    });
    assert.deepEqual(await f.service.dispatch(f.one.id, action.id), { id: action.id, status: 'outcome-unknown' });
    assert.equal((await f.service.status(f.one.id, f.members[0], integration.id)).blocked, true);
    const origin = await f.select(integration);
    assert.equal((await f.service.catalog(f.one.id, f.members[0], origin)).tools.length, 0);
    await f.service.reconcile(f.one.id, f.members[0], action.id, {
      observation: 'still-unknown',
      notes: 'No reliable external evidence yet',
    });
    assert.equal((await f.service.status(f.one.id, f.members[0], integration.id)).blocked, true);
    await f.service.replaceCredential(f.one.id, f.members[0], integration.id, {
      expectedSecretVersion: 1,
      credential: { kind: 'none' },
    });
    assert.equal((await f.service.status(f.one.id, f.members[0], integration.id)).blocked, true);
    await f.service.reconcile(f.one.id, f.members[0], action.id, {
      observation: 'not-performed',
      notes: 'Checked the external audit log',
    });
    assert.equal((await f.service.status(f.one.id, f.members[0], integration.id)).blocked, false);
    assert.equal((await f.make().dispatch(f.one.id, action.id)).status, 'outcome-unknown');
    assert.equal(f.calls.length, 1);
    const receipt = (await f.db.platform.query(`SELECT * FROM ${f.table('receipts')} WHERE action_id=$1`, [action.id]))
      .rows[0];
    assert.equal(receipt.status, 'outcome-unknown');
    assert.equal(receipt.result, null);
    assert.ok(!JSON.stringify(receipt).includes('synthetic-private-mcp-secret'));
  } finally {
    await f.close();
  }
});

test('crash after claim and after provider success before receipt commit recovers without replay', async () => {
  const f = await mcpFixture();
  try {
    const integration = await f.connect();
    const action = await f.propose(integration);
    await f.approve(action);
    await f.runtime.transaction(f.one.id, commonCompatibility, tx =>
      tx.client.query(
        `INSERT INTO ${f.table('claims')} (action_id,integration_id,token,deadline) VALUES ($1,$2,$3,clock_timestamp()-interval '1 second')`,
        [action.id, integration.id, randomUUID()],
      ),
    );
    assert.deepEqual(await f.make().recover(f.one.id), { recovered: 1 });
    assert.equal((await f.service.dispatch(f.one.id, action.id)).status, 'outcome-unknown');
    assert.equal(f.calls.length, 0);
    await f.service.reconcile(f.one.id, f.members[0], action.id, {
      observation: 'not-performed',
      notes: 'Verified no provider operation',
    });
    const next = await f.propose(integration);
    await f.approve(next);
    let failReceipt = true;
    const failingRuntime = {
      transaction: (workspaceId, range, operation) =>
        f.runtime.transaction(workspaceId, range, tx =>
          operation({
            ...tx,
            client: {
              query: (sql, values) => {
                if (failReceipt && sql.startsWith('INSERT INTO') && sql.includes('tf_mcp_receipts')) {
                  failReceipt = false;
                  throw new Error('process lost before receipt commit');
                }
                return tx.client.query(sql, values);
              },
            },
          }),
        ),
    };
    await assert.rejects(f.make({ runtime: failingRuntime }).dispatch(f.one.id, next.id), /process lost/);
    assert.equal(f.calls.length, 1);
    await f.db.platform.query(
      `UPDATE ${f.table('claims')} SET deadline=clock_timestamp()-interval '1 second' WHERE action_id=$1`,
      [next.id],
    );
    assert.equal((await f.make().dispatch(f.one.id, next.id)).status, 'outcome-unknown');
    assert.equal(f.calls.length, 1);
  } finally {
    await f.close();
  }
});

test('revocation while a call is in flight retains evidence and prevents publication', async () => {
  const f = await mcpFixture();
  try {
    const integration = await f.connect();
    const action = await f.propose(integration);
    await f.approve(action);
    let entered;
    const started = new Promise(resolve => {
      entered = resolve;
    });
    let finish;
    f.setCall(() => {
      entered();
      return new Promise(resolve => {
        finish = resolve;
      });
    });
    const pending = f.service.dispatch(f.one.id, action.id);
    await started;
    await f.service.setLifecycle(f.one.id, f.members[0], integration.id, 'disconnected');
    finish({ content: [{ type: 'text', text: 'private completed output' }] });
    assert.equal((await pending).status, 'succeeded');
    await assert.rejects(f.service.action(f.one.id, f.members[0], action.id), /integration-unavailable/);
    assert.equal(
      (await f.db.platform.query(`SELECT result FROM ${f.table('receipts')} WHERE action_id=$1`, [action.id])).rows[0]
        .result.content[0].text,
      'private completed output',
    );
  } finally {
    await f.close();
  }
});

test('paused claim transaction return cannot send after deadline recovery and reconciliation', async () => {
  const f = await mcpFixture();
  const committed = Promise.withResolvers(),
    resume = Promise.withResolvers();
  let pending;
  try {
    const integration = await f.connect();
    const action = await f.propose(integration);
    await f.approve(action);
    const runtime = {
      transaction: async (...args) => {
        const result = await f.runtime.transaction(...args);
        if (result?.token && result?.action) {
          committed.resolve();
          await resume.promise;
        }
        return result;
      },
    };
    pending = f.make({ runtime }).dispatch(f.one.id, action.id);
    await committed.promise;
    await delay(31_100);
    assert.deepEqual(await f.make().recover(f.one.id), { recovered: 1 });
    assert.equal(f.calls.length, 0);
    assert.equal((await f.service.status(f.one.id, f.members[0], integration.id)).blocked, true);
    await f.service.reconcile(f.one.id, f.members[0], action.id, {
      observation: 'not-performed',
      notes: 'No request reached the provider',
    });
    assert.equal((await f.service.status(f.one.id, f.members[0], integration.id)).blocked, false);
    resume.resolve();
    assert.deepEqual(await pending, { id: action.id, status: 'outcome-unknown' });
    assert.equal(f.calls.length, 0, 'expired reconciled dispatcher must never send');
    assert.deepEqual(await f.make().dispatch(f.one.id, action.id), { id: action.id, status: 'outcome-unknown' });
    assert.equal(f.calls.length, 0);
    const receipt = await f.service.action(f.one.id, f.members[0], action.id);
    assert.equal(receipt.receipt.status, 'outcome-unknown');
    assert.equal(receipt.receipt.result, null);
  } finally {
    resume.resolve();
    await pending?.catch(() => undefined);
    await f.close();
  }
});

test('transport authorization refuses a claim after integration revocation during protocol preparation', async () => {
  const f = await mcpFixture();
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  let pending,
    sends = 0;
  try {
    const integration = await f.connect();
    const action = await f.propose(integration);
    await f.approve(action);
    const service = f.make({
      protocol: {
        ...f.options.protocol,
        call: async input => {
          entered.resolve();
          await resume.promise;
          await input.authorize();
          sends++;
          return { content: [{ type: 'text', text: 'sent' }] };
        },
      },
    });
    pending = service.dispatch(f.one.id, action.id);
    await entered.promise;
    await f.service.setLifecycle(f.one.id, f.members[0], integration.id, 'disconnected');
    resume.resolve();
    assert.deepEqual(await pending, { id: action.id, status: 'outcome-unknown' });
    assert.equal(sends, 0);
    assert.equal((await f.service.status(f.one.id, f.members[0], integration.id)).blocked, true);
  } finally {
    resume.resolve();
    await pending?.catch(() => undefined);
    await f.close();
  }
});

test('OAuth one-use state, secret-version refresh continuity, and changed account epochs', async () => {
  const f = await mcpFixture();
  try {
    const integration = await f.connect();
    const credential = {
      kind: 'oauth',
      accessToken: 'first-access-secret',
      refreshToken: 'first-refresh-secret',
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
      issuer: 'https://auth.example.com/',
      resource: integration.endpoint,
      clientId: 'client',
      authMethod: 'none',
      scopes: ['read'],
      accountId: 'account-one',
    };
    const sessionId = 'session-binding-test-0001';
    const started = await f.service.beginOAuth(f.one.id, f.members[0], integration.id, {
      sessionId,
      material: { verifier: 'secret-pkce-verifier', issuer: credential.issuer },
    });
    await assert.rejects(
      f.service.consumeOAuth(f.one.id, f.members[0], { state: started.state, sessionId: 'different-session-0001' }),
      /oauth-conflict/,
    );
    const consumed = await f.service.consumeOAuth(f.one.id, f.members[0], { state: started.state, sessionId });
    assert.equal(consumed.material.verifier, 'secret-pkce-verifier');
    await assert.rejects(
      f.service.consumeOAuth(f.one.id, f.members[0], { state: started.state, sessionId }),
      /oauth-conflict/,
    );
    const connected = await f.service.completeOAuth(f.one.id, f.members[0], started.attemptId, credential);
    const claims = await Promise.allSettled([
      f.service.claimRefresh(f.one.id, f.members[0], integration.id),
      f.make().claimRefresh(f.one.id, f.members[0], integration.id),
    ]);
    assert.equal(claims.filter(result => result.status === 'fulfilled').length, 1);
    const claim = claims.find(result => result.status === 'fulfilled').value;
    const refreshed = await f.service.completeRefresh(f.one.id, f.members[0], integration.id, claim, {
      ...credential,
      accessToken: 'second-access-secret',
      refreshToken: 'second-refresh-secret',
    });
    assert.equal(refreshed.authorizationEpoch, connected.authorizationEpoch);
    assert.equal(refreshed.secretVersion, connected.secretVersion + 1);
    const next = await f.service.claimRefresh(f.one.id, f.members[0], integration.id);
    const switched = await f.service.completeRefresh(f.one.id, f.members[0], integration.id, next, {
      ...credential,
      accountId: 'account-two',
    });
    assert.equal(switched.authorizationEpoch, connected.authorizationEpoch + 1);
    const dump = await f.db.platform.query(
      `SELECT to_jsonb(c) AS value FROM ${f.table('integrations')} c UNION ALL SELECT to_jsonb(a) FROM ${f.table('oauth_attempts')} a`,
    );
    for (const secret of [
      credential.accessToken,
      credential.refreshToken,
      'secret-pkce-verifier',
      started.state,
      sessionId,
    ])
      assert.ok(!JSON.stringify(dump.rows).includes(secret));
  } finally {
    await f.close();
  }
});

test('shared claims serialize across requesters and a departed requester leaves the integration paused without admin recovery', async () => {
  const f = await mcpFixture();
  try {
    const integration = await f.connect(f.admin, 'shared');
    await f.service.setGrants(f.one.id, f.admin, integration.id, {
      expectedVersion: 1,
      memberIds: f.members.map(member => member.membershipId),
      teamIds: [],
    });
    await f.service.reviewTools(
      f.one.id,
      f.admin,
      integration.id,
      (await f.service.tools(f.one.id, f.admin, integration.id)).map(tool => ({
        name: tool.name,
        revision: tool.discovered_revision,
        enabled: true,
        standingException: false,
      })),
    );
    const first = await f.propose(integration, f.members[0]);
    const second = await f.propose(integration, f.members[1]);
    await f.approve(first, f.members[0]);
    await f.approve(second, f.members[1]);
    let entered;
    const started = new Promise(resolve => {
      entered = resolve;
    });
    let fail;
    f.setCall(() => {
      entered();
      return new Promise((_resolve, reject) => {
        fail = reject;
      });
    });
    const executing = f.service.dispatch(f.one.id, first.id);
    await started;
    await assert.rejects(f.make().dispatch(f.one.id, second.id), /integration-blocked/);
    fail(new Error('unknown'));
    assert.equal((await executing).status, 'outcome-unknown');
    assert.deepEqual(await f.service.recoveryActions(f.one.id, f.admin, integration.id), []);
    await assert.rejects(f.service.action(f.one.id, f.admin, first.id), /Resource not found/);
    await assert.rejects(
      f.service.reconcile(f.one.id, f.admin, first.id, {
        observation: 'completed',
        notes: 'Admin cannot reconcile a current requester',
      }),
      /Resource not found/,
    );
    await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET removed_at=clock_timestamp() WHERE id=$1`, [
      f.members[0].membershipId,
    ]);
    assert.deepEqual(await f.service.recoveryActions(f.one.id, f.admin, integration.id), []);
    await assert.rejects(f.service.actionStatus(f.one.id, f.admin, first.id), /Resource not found/);
    await assert.rejects(
      f.service.reconcile(f.one.id, f.admin, first.id, {
        observation: 'completed',
        notes: 'Admin cannot take over a departed requester',
      }),
      /Resource not found/,
    );
    assert.equal((await f.service.status(f.one.id, f.admin, integration.id)).blocked, true);
    await assert.rejects(f.make().dispatch(f.one.id, second.id), /integration-blocked/);
    assert.equal(f.calls.length, 1);
  } finally {
    await f.close();
  }
});

test('named task dispatch requires audited consent and claim; receipts and recovery never resend', async t => {
  const f = await mcpFixture();
  t.after(() => f.close());
  const actor = f.members[0];
  const integration = await f.connect(actor);
  const origin = f.origin(actor, 'named-task');
  const { serverIdentity } = integration;
  const policy = (await f.service.tools(f.one.id, actor, integration.id)).find(tool => tool.name === 'write');
  const tool = { name: 'write', revision: policy.discovered_revision };
  const slotId = 'writer';
  f.origins.set(origin.taskId, {
    membershipId: actor.membershipId,
    sources: [{ kind: 'private-task', taskId: origin.taskId }],
    slots: [{ slotId, serverIdentity, tools: [tool] }],
    allowedTools: [{ slotId, integrationId: integration.id, serverIdentity, ...tool }],
  });
  await f.service.approveServerDescriptor(f.one.id, actor, integration.id, serverIdentity);
  await f.service.selectFor(f.one.id, actor, {
    origin: { kind: 'task', id: origin.taskId },
    requestId: randomUUID(),
    expectedVersion: 0,
    bindings: [{ integrationId: integration.id, slotId }],
  });
  const propose = () => f.propose(integration, actor, { ...origin, stepId: randomUUID() });
  const history = f.table('tf_audit_history');
  const sql = (query, values = []) => f.db.platform.query(query, values);
  const block = action =>
    sql(`ALTER TABLE ${history} ADD CONSTRAINT reject_capture CHECK (action <> '${action}') NOT VALID`);
  const restore = () => sql(`ALTER TABLE ${history} DROP CONSTRAINT reject_capture`);
  const events = async id =>
    (
      await sql(
        `SELECT action,outcome,actor_id,correlation_id FROM ${history} WHERE target_id=$1 ORDER BY occurred_at`,
        [id],
      )
    ).rows;
  const received = [];
  let loseReply = false;
  const receiver = createServer((req, res) => {
    received.push(req.url);
    if (loseReply) res.destroy();
    else res.end();
  });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => receiver.close(resolve)));
  f.setCall(async ({ requestId }) => {
    await new Promise((resolve, reject) => {
      const req = request(
        { hostname: '127.0.0.1', port: receiver.address().port, method: 'POST', path: `/${requestId}` },
        res => res.resume().on('end', resolve),
      );
      req.on('error', reject);
      req.end();
    });
    return { content: [{ type: 'text', text: 'private provider response' }] };
  });
  const send = action => f.make().dispatch(f.one.id, action.id);
  const first = await propose();
  await block('approval.mcp');
  await assert.rejects(f.approve(first), { code: '23514' });
  assert.equal((await sql(`SELECT 1 FROM ${f.table('decisions')} WHERE action_id=$1`, [first.id])).rowCount, 0);
  await assert.rejects(send(first), /approval-required/);
  await restore();
  await f.approve(first);
  await block('agent.mcp.claim');
  await assert.rejects(send(first), { code: '23514' });
  assert.equal((await sql(`SELECT 1 FROM ${f.table('claims')} WHERE action_id=$1`, [first.id])).rowCount, 0);
  assert.equal(f.calls.length, 0);
  await restore();
  assert.equal((await send(first)).status, 'succeeded');
  const event = (action, outcome, actorId = 'system') => ({
    action,
    outcome,
    actor_id: actorId,
    correlation_id: origin.taskId,
  });
  const approved = event('approval.mcp', 'approve', actor.membershipId);
  const claimed = event('agent.mcp.claim', 'claimed');
  const unknown = event('agent.mcp.receipt', 'outcome-unknown');
  assert.deepEqual(await events(first.id), [approved, claimed, event('agent.mcp.receipt', 'succeeded')]);
  const unrecorded = await propose();
  await f.approve(unrecorded);
  await sql(`DELETE FROM ${history} WHERE target_id=$1`, [unrecorded.id]);
  assert.equal((await send(unrecorded)).status, 'succeeded');
  const lost = await propose();
  await f.approve(lost);
  loseReply = true;
  assert.equal((await send(lost)).status, 'outcome-unknown');
  assert.deepEqual(await events(lost.id), [approved, claimed, unknown]);
  await f.service.reconcile(f.one.id, actor, lost.id, { observation: 'completed', notes: 'private evidence' });
  assert.equal((await send(lost)).status, 'outcome-unknown');
  assert.deepEqual(await events(lost.id), [
    approved,
    claimed,
    unknown,
    event('agent.mcp.reconcile', 'completed', actor.membershipId),
  ]);
  const interrupted = await propose();
  await f.approve(interrupted);
  loseReply = false;
  await block('agent.mcp.receipt');
  await assert.rejects(send(interrupted), { code: '23514' });
  assert.deepEqual(await events(interrupted.id), [approved, claimed]);
  await sql(`UPDATE ${f.table('claims')} SET deadline=clock_timestamp()-interval '1 second' WHERE action_id=$1`, [
    interrupted.id,
  ]);
  await assert.rejects(f.service.recover(f.one.id), { code: '23514' });
  await restore();
  assert.equal((await f.make().recover(f.one.id)).recovered, 1);
  assert.equal((await send(interrupted)).status, 'outcome-unknown');
  assert.deepEqual(await events(interrupted.id), [approved, claimed, unknown]);
  assert.deepEqual(
    received,
    [first, unrecorded, lost, interrupted].map(action => `/${action.id}`),
  );
});

test('named tasks require approved descriptors, exact tool revisions, private bindings, and current origin authority', async () => {
  const f = await mcpFixture();
  try {
    const integrations = await Promise.all(f.members.map(member => f.connect(member)));
    const review = `"${f.one.names.schema}".tf_action_review`;
    const setMode = mode =>
      f.db.platform.query(
        `UPDATE ${review} SET mode=$1, rule=$2, interpretation=$2, actions=$3 WHERE id=1`,
        mode === 'ask' ? [mode, 'Ask first', ['create-table']] : [mode, null, []],
      );
    const taskOrigins = f.members.map(member => f.origin(member, 'named-task'));
    const policy = (await f.service.tools(f.one.id, f.members[0], integrations[0].id)).find(
      tool => tool.name === 'read',
    );
    for (let index = 0; index < f.members.length; index++) {
      const member = f.members[index],
        integration = integrations[index],
        origin = taskOrigins[index];
      const tableId = randomUUID();
      f.sources.add(tableId);
      const slots = [
        {
          slotId: 'reader',
          serverIdentity: integration.serverIdentity,
          tools: [{ name: 'read', revision: policy.discovered_revision }],
        },
      ];
      f.origins.set(origin.taskId, {
        membershipId: member.membershipId,
        sources: [{ kind: 'table', tableId }],
        slots,
        allowedTools: [
          {
            slotId: 'reader',
            integrationId: integration.id,
            serverIdentity: integration.serverIdentity,
            name: 'read',
            revision: policy.discovered_revision,
          },
        ],
      });
      await setMode('ask');
      await assert.rejects(
        f.service.selectFor(f.one.id, member, {
          origin: { kind: 'task', id: origin.taskId },
          requestId: randomUUID(),
          expectedVersion: 0,
          bindings: [{ integrationId: integration.id, slotId: 'reader' }],
        }),
        /Resource not found/,
      );
      const offered = async () => (await f.service.reviewedDescriptors(f.one.id, member)).length;
      assert.equal(await offered(), 0);
      if (index === 0)
        await f.service.approveServerDescriptor(f.one.id, member, integration.id, integration.serverIdentity);
      await setMode('auto');
      assert.equal(await offered(), 1);
      await f.service.selectFor(f.one.id, member, {
        origin: { kind: 'task', id: origin.taskId },
        requestId: randomUUID(),
        expectedVersion: 0,
        bindings: [{ integrationId: integration.id, slotId: 'reader' }],
      });
      await setMode('ask');
      assert.equal(await offered(), 1);
      const catalog = await f.service.catalog(f.one.id, member, origin);
      assert.deepEqual(
        catalog.tools.map(tool => tool.tool.name),
        ['read'],
      );
      const action = await f.propose(integration, member, origin, 'read');
      assert.equal(action.requiresConsent, true);
      await f.approve(action, member);
      assert.equal((await f.service.dispatch(f.one.id, action.id)).status, 'succeeded');
      await assert.rejects(f.service.action(f.one.id, f.members[1 - index], action.id), /Resource not found/);
    }
    await setMode('auto');
    const unasked = await f.propose(
      integrations[0],
      f.members[0],
      { ...taskOrigins[0], stepId: randomUUID() },
      'read',
      { preApproved: true },
    );
    assert.equal(unasked.requiresConsent, false);
    assert.equal((await f.service.dispatch(f.one.id, unasked.id)).status, 'succeeded');
    assert.equal((await f.service.dispatch(f.one.id, unasked.id)).status, 'succeeded');
    const switched = await f.propose(
      integrations[0],
      f.members[0],
      { ...taskOrigins[0], stepId: randomUUID() },
      'read',
      { preApproved: true },
    );
    assert.equal(switched.requiresConsent, false);
    await setMode('ask');
    const asked = await f.propose(integrations[0], f.members[0], { ...taskOrigins[0], stepId: randomUUID() }, 'read', {
      preApproved: true,
    });
    assert.equal(asked.requiresConsent, true);
    await assert.rejects(f.service.dispatch(f.one.id, asked.id), /approval-required|approval required/i);
    assert.equal(f.calls.length, 3);
    await assert.rejects(f.service.dispatch(f.one.id, switched.id), /approval-required|approval required/i);
    const held = await f.service.action(f.one.id, f.members[0], switched.id);
    assert.equal(held.status, 'awaiting-approval');
    assert.equal(f.calls.length, 3);
    await f.approve(held, f.members[0]);
    assert.equal((await f.service.dispatch(f.one.id, switched.id)).status, 'succeeded');
    assert.equal(f.calls.length, 4);
    assert.notEqual(f.calls[0].requestId, f.calls[1].requestId);
    const origin = f.origin();
    await f.select(integrations[0], f.members[0], origin);
    const action = await f.propose(integrations[0], f.members[0], origin);
    await f.approve(action);
    f.origins.get(origin.conversationId).revoked = true;
    await assert.rejects(f.service.dispatch(f.one.id, action.id), /origin denied/);
    assert.equal(f.calls.length, 4);
  } finally {
    await f.close();
  }
});

test('disabled admission and dispatch, selection conflicts, limits, failures and reflected results fail closed', async () => {
  const f = await mcpFixture();
  try {
    const disabled = f.make({ admissionEnabled: false, dispatchEnabled: false });
    await assert.rejects(
      disabled.create(f.one.id, f.members[0], {
        name: 'disabled',
        ownership: 'personal',
        endpoint: 'https://example.com',
        credential: { kind: 'none' },
      }),
      /disabled/,
    );
    const integration = await f.connect();
    const origin = await f.select(integration);
    const taskOrigin = f.origin(f.members[0], 'named-task'),
      taskTable = randomUUID();
    f.sources.add(taskTable);
    f.origins.set(taskOrigin.taskId, {
      membershipId: f.members[0].membershipId,
      sources: [{ kind: 'table', tableId: taskTable }],
      allowedTools: [],
    });
    await f.select(integration, f.members[0], taskOrigin);
    await assert.rejects(
      f.service.setSelection(f.one.id, f.members[0], { origin: taskOrigin, expectedVersion: 0, integrationIds: [] }),
      /conflict/,
    );
    const catalog = await f.service.catalog(f.one.id, f.members[0], origin);
    await assert.rejects(
      f.service.propose(f.one.id, f.members[0], {
        id: randomUUID(),
        origin,
        handle: catalog.tools.find(tool => tool.tool.name === 'write').handle,
        arguments: { text: 'x'.repeat(128 * 1024) },
      }),
      /limit/,
    );
    const action = await f.propose(integration);
    await f.approve(action);
    await assert.rejects(disabled.dispatch(f.one.id, action.id), /disabled/);
    f.setDiscover(async () => {
      throw new Error('synthetic-private-mcp-secret');
    });
    await assert.rejects(
      f.service.dispatch(f.one.id, action.id),
      error => error.code === 'discovery-failed' && !error.message.includes('synthetic-private-mcp-secret'),
    );
    assert.equal(f.calls.length, 0);
    assert.ok((await f.service.tools(f.one.id, f.members[0], integration.id)).every(tool => tool.enabled_revision));
    f.setDiscover(async () => ({ tools: f.getTools() }));
    f.setCall(async () => ({ content: [{ type: 'text', text: 'synthetic-private-mcp-secret' }] }));
    assert.equal((await f.service.dispatch(f.one.id, action.id)).status, 'outcome-unknown');
    assert.equal((await f.service.action(f.one.id, f.members[0], action.id)).receipt.result, null);
    await f.service.reconcile(f.one.id, f.members[0], action.id, {
      observation: 'not-performed',
      notes: 'Provider log checked',
    });
    f.setDiscover(async () => ({
      tools: Array.from({ length: 201 }, (_, index) => ({ ...f.getTools()[0], name: `tool-${index}` })),
    }));
    await assert.rejects(f.service.discover(f.one.id, f.members[0], integration.id), /discovery-failed/);
    assert.ok((await f.service.tools(f.one.id, f.members[0], integration.id)).every(tool => tool.enabled_revision));
  } finally {
    await f.close();
  }
});

test('durable request IDs preserve results and optimistic mutations reject stale writes', async () => {
  const f = await mcpFixture();
  try {
    const input = {
      requestId: randomUUID(),
      name: 'Idempotent setup',
      ownership: 'personal',
      endpoint: 'https://mcp.example.com/tools',
      credential: { kind: 'none' },
    };
    const results = await Promise.all([
      f.service.create(f.one.id, f.members[0], input),
      f.make().create(f.one.id, f.members[0], input),
    ]);
    assert.deepEqual(results[0], results[1]);
    await assert.rejects(f.service.create(f.one.id, f.members[0], { ...input, name: 'Changed request' }), /conflict/);
    const integration = results[0];
    const discovery = { requestId: randomUUID(), expectedVersion: integration.version };
    const tools = await f.service.discover(f.one.id, f.members[0], integration.id, discovery);
    assert.deepEqual(await f.make().discover(f.one.id, f.members[0], integration.id, discovery), tools);
    const review = {
      requestId: randomUUID(),
      expectedVersion: (await f.service.status(f.one.id, f.members[0], integration.id)).version,
      tools: tools.map(tool => ({
        name: tool.name,
        revision: tool.discovered_revision,
        enabled: true,
        standingException: false,
      })),
    };
    const reviewed = await f.service.reviewTools(f.one.id, f.members[0], integration.id, review);
    assert.deepEqual(await f.make().reviewTools(f.one.id, f.members[0], integration.id, review), reviewed);
    await assert.rejects(
      f.service.reviewTools(f.one.id, f.members[0], integration.id, { ...review, requestId: randomUUID() }),
      /conflict/,
    );
    const context = f.origin();
    const subject = { kind: 'chat', id: context.conversationId };
    const selection = {
      origin: subject,
      requestId: randomUUID(),
      expectedVersion: 0,
      bindings: [{ integrationId: integration.id, slotId: null }],
    };
    const selected = await f.service.selectFor(f.one.id, f.members[0], selection);
    assert.deepEqual(await f.make().selectFor(f.one.id, f.members[0], selection), selected);
    assert.equal((await f.service.selectionFor(f.one.id, f.members[0], subject)).version, 1);
    await assert.rejects(f.service.selectionFor(f.one.id, f.members[1], subject), /selection denied/);
    const action = await f.propose(integration, f.members[0], context);
    const decision = { requestId: randomUUID(), digest: action.digest, decision: 'approve' };
    await f.service.decide(f.one.id, f.members[0], action.id, decision);
    assert.equal((await f.service.actionForOrigin(f.one.id, f.members[0], context)).id, action.id);
    assert.equal(
      (await f.service.actions(f.one.id, f.members[0], { kind: 'chat', originId: context.conversationId })).actions[0]
        .action.id,
      action.id,
    );
    f.setCall(async () => {
      throw new Error('unknown');
    });
    await f.service.dispatch(f.one.id, action.id);
    assert.equal((await f.service.decide(f.one.id, f.members[0], action.id, decision)).status, 'outcome-unknown');
    const reconciliation = {
      requestId: randomUUID(),
      digest: action.digest,
      observation: 'not-performed',
      notes: 'Checked provider audit',
    };
    const observed = await f.service.reconcile(f.one.id, f.members[0], action.id, reconciliation);
    assert.deepEqual(await f.make().reconcile(f.one.id, f.members[0], action.id, reconciliation), observed);
    await assert.rejects(
      f.service.reconcile(f.one.id, f.members[0], action.id, { ...reconciliation, notes: 'Changed evidence' }),
      /conflict/,
    );
    const lifecycle = {
      requestId: randomUUID(),
      expectedVersion: (await f.service.status(f.one.id, f.members[0], integration.id)).version,
      operation: 'disable',
    };
    const disabled = await f.service.setLifecycle(f.one.id, f.members[0], integration.id, lifecycle);
    assert.deepEqual(await f.make().setLifecycle(f.one.id, f.members[0], integration.id, lifecycle), disabled);
    await assert.rejects(
      f.service.setLifecycle(f.one.id, f.members[0], integration.id, { ...lifecycle, requestId: randomUUID() }),
      /conflict/,
    );
  } finally {
    await f.close();
  }
});

test('task draft claim commits with task creation, rolls back on failure, and cannot be reused', async () => {
  const f = await mcpFixture();
  try {
    const actor = f.members[0];
    const integration = await f.connect(actor);
    await f.service.approveServerDescriptor(f.one.id, actor, integration.id, integration.serverIdentity);
    const policy = (await f.service.tools(f.one.id, actor, integration.id)).find(tool => tool.name === 'read');
    const agentId = randomUUID(),
      activationId = randomUUID(),
      revision = 'a'.repeat(64),
      selectionId = randomUUID(),
      taskId = randomUUID();
    const slots = [
      {
        slotId: 'private-account',
        serverIdentity: integration.serverIdentity,
        tools: [{ name: 'read', revision: policy.discovered_revision }],
      },
    ];
    f.origins.set(selectionId, { membershipId: actor.membershipId, slots });
    f.origins.set(taskId, { membershipId: actor.membershipId, slots });
    await f.db.platform.query(`INSERT INTO ${f.table('tf_agents')} (id) VALUES ($1)`, [agentId]);
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_agent_definitions')} (agent_id,revision,definition) VALUES ($1,$2,'{}')`,
      [agentId, revision],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_agent_activations')} (id,agent_id,definition_revision,scope) VALUES ($1,$2,$3,'[]')`,
      [activationId, agentId, revision],
    );
    const selected = await f.service.selectFor(f.one.id, actor, {
      origin: { kind: 'task-draft', id: selectionId, agentId },
      requestId: randomUUID(),
      expectedVersion: 0,
      bindings: [{ integrationId: integration.id, slotId: 'private-account' }],
    });
    const create = async (tx, rollback) => {
      await tx.client.query(
        `INSERT INTO ${f.table('tf_agent_tasks')} (id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id) VALUES ($1,$2,$3,$4,$5,$6,'[]','[]','{}',$7)`,
        [taskId, actor.userId, actor.membershipId, agentId, activationId, revision, randomUUID()],
      );
      const claimed = await f.service.claimTaskSelection(tx, actor, {
        selectionId,
        version: selected.version,
        taskId,
        agentId,
      });
      if (rollback) throw new Error('task start failed');
      return claimed;
    };
    await assert.rejects(
      f.runtime.transaction(f.one.id, commonCompatibility, tx => create(tx, true)),
      /task start failed/,
    );
    assert.equal(
      (await f.db.platform.query(`SELECT 1 FROM ${f.table('tf_agent_tasks')} WHERE id=$1`, [taskId])).rowCount,
      0,
    );
    assert.equal(
      (await f.service.selectionFor(f.one.id, actor, { kind: 'task-draft', id: selectionId, agentId })).claimedTaskId,
      null,
    );
    const claimed = await f.runtime.transaction(f.one.id, commonCompatibility, tx => create(tx, false));
    assert.equal(claimed.bindings[0].integrationId, integration.id);
    assert.equal(
      (await f.service.selectionFor(f.one.id, actor, { kind: 'task', id: taskId })).bindings[0].slotId,
      'private-account',
    );
    await assert.rejects(
      f.runtime.transaction(f.one.id, commonCompatibility, tx =>
        f.service.claimTaskSelection(tx, actor, {
          selectionId,
          version: selected.version,
          taskId: randomUUID(),
          agentId,
        }),
      ),
      /conflict/,
    );
  } finally {
    await f.close();
  }
});

test('same-server task slots cannot lend write authority to the read-only bound account', async () => {
  const f = await mcpFixture();
  try {
    const actor = f.members[0],
      readAccount = await f.connect(actor),
      writeAccount = await f.connect(actor);
    for (const integration of [readAccount, writeAccount])
      await f.service.approveServerDescriptor(f.one.id, actor, integration.id, integration.serverIdentity);
    const policies = await f.service.tools(f.one.id, actor, readAccount.id);
    const read = policies.find(tool => tool.name === 'read'),
      write = policies.find(tool => tool.name === 'write');
    const origin = f.origin(actor, 'named-task');
    const slots = [
      {
        slotId: 'reader',
        serverIdentity: readAccount.serverIdentity,
        tools: [{ name: 'read', revision: read.discovered_revision }],
      },
      {
        slotId: 'writer',
        serverIdentity: readAccount.serverIdentity,
        tools: [{ name: 'write', revision: write.discovered_revision }],
      },
    ];
    const authority = {
      membershipId: actor.membershipId,
      sources: [{ kind: 'private-task', taskId: origin.taskId }],
      slots,
      allowedTools: slots.flatMap(slot =>
        slot.tools.map(tool => ({ ...tool, slotId: slot.slotId, serverIdentity: slot.serverIdentity })),
      ),
    };
    f.origins.set(origin.taskId, authority);
    await f.service.selectFor(f.one.id, actor, {
      origin: { kind: 'task', id: origin.taskId },
      requestId: randomUUID(),
      expectedVersion: 0,
      bindings: [
        { integrationId: readAccount.id, slotId: 'reader' },
        { integrationId: writeAccount.id, slotId: 'writer' },
      ],
    });
    const catalog = await f.service.catalog(f.one.id, actor, origin);
    assert.deepEqual(
      catalog.tools.map(tool => [tool.integrationId, tool.tool.name]),
      [
        [readAccount.id, 'read'],
        [writeAccount.id, 'write'],
      ],
    );
    const writer = catalog.tools.find(tool => tool.integrationId === writeAccount.id);
    const action = await f.service.propose(f.one.id, actor, {
      id: randomUUID(),
      origin,
      handle: writer.handle,
      arguments: { text: 'write only on selected writer' },
    });
    await f.approve(action);
    authority.allowedTools = authority.allowedTools.map(tool => ({ ...tool, slotId: 'reader' }));
    await assert.rejects(f.service.dispatch(f.one.id, action.id), /Resource not found/);
    assert.equal(f.calls.length, 0);
    authority.allowedTools = slots.flatMap(slot =>
      slot.tools.map(tool => ({ ...tool, slotId: slot.slotId, serverIdentity: slot.serverIdentity })),
    );
    assert.equal((await f.service.dispatch(f.one.id, action.id)).status, 'succeeded');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].requestId, action.id);
  } finally {
    await f.close();
  }
});

test('team removal voids old approvals but keeps the app tools on', async () => {
  const f = await mcpFixture();
  try {
    const actor = f.members[0],
      teamId = randomUUID(),
      integration = await f.connect(f.admin, 'shared');
    await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')} (id,name) VALUES ($1,'Revocable MCP team')`, [
      teamId,
    ]);
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2),($3,$2)`,
      [actor.membershipId, teamId, f.admin.membershipId],
    );
    await f.service.setGrants(f.one.id, f.admin, integration.id, {
      expectedVersion: 1,
      memberIds: [],
      teamIds: [teamId],
    });
    const review = async () =>
      f.service.reviewTools(
        f.one.id,
        f.admin,
        integration.id,
        (await f.service.tools(f.one.id, f.admin, integration.id)).map(tool => ({
          name: tool.name,
          revision: tool.discovered_revision,
          enabled: true,
          standingException: true,
        })),
      );
    await review();
    const action = await f.propose(integration);
    await f.approve(action);
    const before = await f.service.status(f.one.id, actor, integration.id);
    await f.runtime.transaction(f.one.id, commonCompatibility, async tx => {
      await tx.client.query(`DELETE FROM ${f.table('tf_member_teams')} WHERE membership_id=$1 AND team_id=$2`, [
        actor.membershipId,
        teamId,
      ]);
      await tx.client.query(`INSERT INTO ${f.table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2)`, [
        actor.membershipId,
        teamId,
      ]);
    });
    const after = await f.service.status(f.one.id, actor, integration.id);
    assert.ok(after.authorizationEpoch > before.authorizationEpoch);
    const on = async () =>
      (await f.service.tools(f.one.id, f.admin, integration.id)).every(
        tool => tool.enabled_revision === tool.discovered_revision,
      );
    assert.ok(await on(), 'leaving a team keeps the app tools on for everyone');
    await assert.rejects(f.service.dispatch(f.one.id, action.id), /Resource not found/);
    assert.deepEqual((await f.service.catalog(f.one.id, actor, action.origin)).sources, [
      { kind: 'mcp-integration', integrationId: integration.id, authorizationEpoch: after.authorizationEpoch },
    ]);
    await f.select(integration, actor, action.origin);
    await assert.rejects(f.service.dispatch(f.one.id, action.id), /Resource not found/);
    const fresh = await f.propose(integration);
    await f.approve(fresh);
    assert.equal((await f.service.dispatch(f.one.id, fresh.id)).status, 'succeeded');
    assert.equal(f.calls.length, 1);
    await f.service.setGrants(f.one.id, f.admin, integration.id, {
      expectedVersion: (await f.service.status(f.one.id, f.admin, integration.id)).grantsVersion,
      memberIds: [],
      teamIds: [],
    });
    assert.ok(await on(), 'removing a team grant keeps the app tools on');
  } finally {
    await f.close();
  }
});

test('requester metadata status conceals successful results and retained notes after disconnect', async () => {
  const f = await mcpFixture();
  try {
    const integration = await f.connect();
    const action = await f.propose(integration);
    await f.approve(action);
    f.setCall(async () => ({ content: [{ type: 'text', text: 'private successful result' }] }));
    assert.equal((await f.service.dispatch(f.one.id, action.id)).status, 'succeeded');
    await f.service.setLifecycle(f.one.id, f.members[0], integration.id, 'disconnected');
    const status = await f.service.actionStatus(f.one.id, f.members[0], action.id);
    assert.equal(status.kind, 'requester-metadata');
    assert.equal(status.status, 'succeeded');
    assert.equal(status.canReconcile, false);
    assert.equal(status.digest, action.digest);
    assert.equal(JSON.stringify(status).includes('private'), false);
    await assert.rejects(f.service.action(f.one.id, f.members[0], action.id), /integration-unavailable/);
    await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET removed_at=clock_timestamp() WHERE id=$1`, [
      f.members[0].membershipId,
    ]);
    const replacement = { ...f.members[0], membershipId: randomUUID() };
    await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      replacement.membershipId,
      replacement.userId,
    ]);
    await assert.rejects(f.service.actionStatus(f.one.id, replacement, action.id));
    assert.deepEqual(
      (await f.service.actions(f.one.id, replacement, { kind: 'integration', originId: integration.id })).actions,
      [],
    );
  } finally {
    await f.close();
  }
});

test('expired claims recover with dispatch off after requester removal without exposing or delegating recovery to an admin', async () => {
  const f = await mcpFixture();
  try {
    const integration = await f.connect(f.admin, 'shared');
    await f.service.setGrants(f.one.id, f.admin, integration.id, {
      expectedVersion: 1,
      memberIds: [f.members[0].membershipId],
      teamIds: [],
    });
    await f.service.reviewTools(
      f.one.id,
      f.admin,
      integration.id,
      (await f.service.tools(f.one.id, f.admin, integration.id)).map(tool => ({
        name: tool.name,
        revision: tool.discovered_revision,
        enabled: true,
        standingException: false,
      })),
    );
    const action = await f.propose(integration);
    await f.approve(action);
    await f.runtime.transaction(f.one.id, commonCompatibility, tx =>
      tx.client.query(
        `INSERT INTO ${f.table('claims')} (action_id,integration_id,token,deadline) VALUES ($1,$2,$3,clock_timestamp()-interval '1 second')`,
        [action.id, integration.id, randomUUID()],
      ),
    );
    await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET removed_at=clock_timestamp() WHERE id=$1`, [
      f.members[0].membershipId,
    ]);
    await f.service.setLifecycle(f.one.id, f.admin, integration.id, 'disconnected');
    const recovery = f.make({
      dispatchEnabled: false,
      authorizeOrigin: async () => {
        throw new Error('publication denied');
      },
      authorizeSources: async () => {
        throw new Error('publication denied');
      },
    });
    await assert.rejects(recovery.recoverAction(f.one.id, f.admin, action.id), /Resource not found/);
    await assert.rejects(recovery.actionStatus(f.one.id, f.admin, action.id), /Resource not found/);
    await assert.rejects(
      recovery.reconcile(f.one.id, f.admin, action.id, {
        requestId: randomUUID(),
        digest: action.digest,
        observation: 'not-performed',
        notes: 'Externally verified',
      }),
      /Resource not found/,
    );
    await recovery.recover(f.one.id);
    assert.deepEqual(
      (await f.db.platform.query(`SELECT status FROM ${f.table('receipts')} WHERE action_id=$1`, [action.id])).rows,
      [{ status: 'outcome-unknown' }],
    );
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('tool review accepts every discovered entry and can turn them all on', async () => {
  const f = await mcpFixture();
  try {
    const actor = f.members[0];
    f.setTools(
      Array.from({ length: 200 }, (_, index) => ({
        name: `tool-${String(index).padStart(3, '0')}`,
        description: 'Read a record',
        inputSchema: { type: 'object', additionalProperties: false },
      })),
    );
    const integration = await f.service.create(f.one.id, actor, {
      name: 'Large catalog',
      endpoint: 'https://mcp.example.com/tools',
      ownership: 'personal',
      credential: { kind: 'none' },
    });
    const discovered = await f.service.discover(f.one.id, actor, integration.id);
    const review = async (entries, enabled) =>
      f.service.reviewTools(f.one.id, actor, integration.id, {
        requestId: randomUUID(),
        expectedVersion: (await f.service.status(f.one.id, actor, integration.id)).version,
        tools: discovered.slice(0, entries).map((tool, index) => ({
          name: tool.name,
          revision: tool.discovered_revision,
          enabled: index < enabled,
          standingException: false,
        })),
      });
    const enabledNames = policies => policies.filter(policy => policy.enabled_revision).map(policy => policy.name);
    assert.equal(enabledNames(discovered).length, 200, 'discovery turns every compatible tool on');
    assert.deepEqual(enabledNames(await review(200, 0)), []);
    assert.deepEqual(enabledNames(await review(101, 1)), ['tool-000']);
    assert.deepEqual(enabledNames(await review(200, 2)), ['tool-000', 'tool-001']);
    assert.equal(enabledNames(await review(200, 200)).length, 200);
    await assert.rejects(
      async () =>
        f.service.reviewTools(
          f.one.id,
          actor,
          integration.id,
          [...discovered, discovered[0]].map(tool => ({
            name: tool.name,
            revision: tool.discovered_revision,
            enabled: false,
            standingException: false,
          })),
        ),
      /too_big|Too big/,
    );
  } finally {
    await f.close();
  }
});

test('authority changes during refresh rotation require reconnection instead of reusing the submitted refresh token', async () => {
  const f = await mcpFixture();
  try {
    const teamId = randomUUID();
    const oauth = token => ({
      kind: 'oauth',
      accessToken: `${token}-access`,
      refreshToken: `${token}-refresh`,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      issuer: 'https://auth.example.com/',
      resource: 'https://mcp.example.com/tools',
      clientId: 'client',
      authMethod: 'none',
      scopes: ['read'],
      accountId: 'account-one',
    });
    const integration = await f.service.create(f.one.id, f.admin, {
      name: 'Shared OAuth',
      endpoint: 'https://mcp.example.com/tools',
      ownership: 'shared',
      credential: oauth('first'),
    });
    await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')} (id,name) VALUES ($1,'Rotating team')`, [teamId]);
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2),($3,$2)`,
      [f.members[1].membershipId, teamId, f.admin.membershipId],
    );
    const status = () => f.service.status(f.one.id, f.admin, integration.id);
    const replace = async token =>
      f.service.replaceCredential(f.one.id, f.admin, integration.id, {
        credential: oauth(token),
        expectedSecretVersion: (await status()).secretVersion,
      });

    const grantClaim = await f.service.claimRefresh(f.one.id, f.admin, integration.id);
    assert.equal(grantClaim.credential.refreshToken, 'first-refresh');
    await f.service.setGrants(f.one.id, f.admin, integration.id, {
      expectedVersion: (await status()).grantsVersion,
      memberIds: [f.admin.membershipId, f.members[0].membershipId],
      teamIds: [teamId],
    });
    await assert.rejects(
      f.service.completeRefresh(f.one.id, f.admin, integration.id, grantClaim, oauth('rotated')),
      /oauth-conflict/,
    );
    assert.deepEqual(await f.service.failRefresh(f.one.id, f.admin, integration.id, grantClaim), {
      integrationId: integration.id,
    });
    assert.equal((await status()).lifecycle, 'reconnect-required');
    await assert.rejects(f.service.claimRefresh(f.one.id, f.admin, integration.id), /integration-unavailable/);

    await replace('second');
    const teamClaim = await f.service.claimRefresh(f.one.id, f.admin, integration.id);
    assert.equal(teamClaim.credential.refreshToken, 'second-refresh');
    await f.db.platform.query(`DELETE FROM ${f.table('tf_member_teams')} WHERE membership_id=$1 AND team_id=$2`, [
      f.members[1].membershipId,
      teamId,
    ]);
    assert.deepEqual(await f.service.failRefresh(f.one.id, f.admin, integration.id, teamClaim), {
      integrationId: integration.id,
    });
    assert.equal((await status()).lifecycle, 'reconnect-required');
    await assert.rejects(f.service.claimRefresh(f.one.id, f.admin, integration.id), /integration-unavailable/);

    await replace('third');
    const replacedClaim = await f.service.claimRefresh(f.one.id, f.admin, integration.id);
    await replace('fourth');
    await assert.rejects(
      f.service.completeRefresh(f.one.id, f.admin, integration.id, replacedClaim, oauth('stale')),
      /oauth-conflict/,
    );
    assert.deepEqual(await f.service.failRefresh(f.one.id, f.admin, integration.id, replacedClaim), {
      integrationId: integration.id,
    });
    assert.equal((await status()).lifecycle, 'active');
    const current = await f.service.claimRefresh(f.one.id, f.admin, integration.id);
    assert.equal(current.credential.refreshToken, 'fourth-refresh');
    const completed = await f.service.completeRefresh(f.one.id, f.admin, integration.id, current, oauth('fifth'));
    assert.equal(completed.lifecycle, 'active');
    assert.equal(completed.secretVersion, current.secretVersion + 1);
  } finally {
    await f.close();
  }
});

test('expired unclaimed actions are terminal, never dispatch, and leave room for a fresh proposal', async () => {
  const f = await mcpFixture();
  try {
    const actor = f.members[0];
    const integration = await f.connect();
    const origin = await f.select(integration);
    const waiting = await f.propose(integration, actor, origin);
    assert.equal(waiting.status, 'awaiting-approval');
    const expire = id =>
      f.db.platform.query(
        `UPDATE ${f.table('actions')} SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`,
        [id],
      );
    await expire(waiting.id);
    assert.equal((await f.service.action(f.one.id, actor, waiting.id)).status, 'expired');
    assert.equal((await f.service.actionStatus(f.one.id, actor, waiting.id, true)).status, 'expired');
    await assert.rejects(f.approve(waiting), /expired/);
    await assert.rejects(f.service.dispatch(f.one.id, waiting.id), /expired/);
    assert.equal(f.calls.length, 0);
    const fresh = await f.propose(integration, actor, { ...origin, stepId: randomUUID() });
    assert.notEqual(fresh.id, waiting.id);
    assert.equal(fresh.status, 'awaiting-approval');
    await f.approve(fresh);
    assert.equal((await f.service.dispatch(f.one.id, fresh.id)).status, 'succeeded');
    await expire(fresh.id);
    assert.equal((await f.service.action(f.one.id, actor, fresh.id)).status, 'succeeded');
    const cancelled = await f.propose(integration, actor, { ...origin, stepId: randomUUID() });
    await expire(cancelled.id);
    assert.equal((await f.service.cancel(f.one.id, actor, cancelled.id)).status, 'cancelled-before-dispatch');
    assert.equal((await f.service.action(f.one.id, actor, cancelled.id)).status, 'cancelled-before-dispatch');
    assert.equal(f.calls.length, 1);
  } finally {
    await f.close();
  }
});

test('a stale draft selection returns its version for explicit reselection without authorizing the old binding', async () => {
  const f = await mcpFixture();
  try {
    await f.db.platform.query(
      `UPDATE "${f.one.names.schema}".tf_action_review SET mode='ask', rule='Ask first', interpretation='Ask first', actions=ARRAY['create-table'] WHERE id=1`,
    );
    const actor = f.members[0];
    const integration = await f.connect(actor);
    await f.service.approveServerDescriptor(f.one.id, actor, integration.id, integration.serverIdentity);
    const policy = (await f.service.tools(f.one.id, actor, integration.id)).find(tool => tool.name === 'read');
    const agentId = randomUUID(),
      selectionId = randomUUID();
    const subject = { kind: 'task-draft', id: selectionId, agentId };
    f.origins.set(selectionId, {
      membershipId: actor.membershipId,
      slots: [
        {
          slotId: 'private-account',
          serverIdentity: integration.serverIdentity,
          tools: [{ name: 'read', revision: policy.discovered_revision }],
        },
      ],
    });
    const selected = await f.service.selectFor(f.one.id, actor, {
      origin: subject,
      requestId: randomUUID(),
      expectedVersion: 0,
      bindings: [{ integrationId: integration.id, slotId: 'private-account' }],
    });
    assert.equal((await f.service.selectionFor(f.one.id, actor, subject)).stale, false);
    const before = await f.service.status(f.one.id, actor, integration.id);
    await f.service.replaceCredential(f.one.id, actor, integration.id, {
      credential: { kind: 'bearer', token: 'replacement-private-secret' },
      expectedSecretVersion: before.secretVersion,
    });
    await assert.rejects(
      f.service.selectFor(f.one.id, actor, {
        origin: subject,
        requestId: randomUUID(),
        expectedVersion: selected.version,
        bindings: [{ integrationId: integration.id, slotId: 'private-account' }],
      }),
      /Resource not found/,
    );
    const discovered = await f.service.discover(f.one.id, actor, integration.id);
    await f.service.reviewTools(
      f.one.id,
      actor,
      integration.id,
      discovered.map(tool => ({
        name: tool.name,
        revision: tool.discovered_revision,
        enabled: true,
        standingException: false,
      })),
    );
    await f.service.approveServerDescriptor(f.one.id, actor, integration.id, integration.serverIdentity);
    const stale = await f.service.selectionFor(f.one.id, actor, subject);
    assert.deepEqual(stale, {
      version: 1,
      bindings: [
        { integrationId: integration.id, slotId: 'private-account', authorizationEpoch: before.authorizationEpoch },
      ],
      claimedTaskId: null,
      stale: true,
    });
    await assert.rejects(f.service.selectionFor(f.one.id, f.members[1], subject), /selection denied/);
    const repaired = await f.service.selectFor(f.one.id, actor, {
      origin: subject,
      requestId: randomUUID(),
      expectedVersion: stale.version,
      bindings: [{ integrationId: integration.id, slotId: 'private-account' }],
    });
    assert.deepEqual(repaired, {
      version: 2,
      bindings: [
        { integrationId: integration.id, slotId: 'private-account', authorizationEpoch: before.authorizationEpoch + 1 },
      ],
    });
    assert.equal((await f.service.selectionFor(f.one.id, actor, subject)).stale, false);
  } finally {
    await f.close();
  }
});

test('saved secrets bind for every user, resolve only at send, pin proposal versions and surface revocation', async () => {
  const f = await mcpFixture();
  try {
    const value = 'synthetic-saved-mcp-secret';
    const good = randomUUID(),
      denied = randomUUID();
    const saved = new Map([[good, { version: 1, policyVersion: 1, usable: true }]]);
    for (const [index, id] of [good, denied].entries())
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_secrets')} (id,owner_membership_id,name,variable_name,kind,placement,placement_source,lifetime,credential,status)
         VALUES ($1,$2,'Saved',$3,'api-key','{"kind":"bearer"}','member','saved','{}','active')`,
        [id, f.members[0].membershipId, `SAVED_${index}_KEY`],
      );
    const binds = [],
      uses = [];
    const versions = ids =>
      ids.map(secretId => {
        const secret = saved.get(secretId);
        if (!secret?.usable) throw new Error(`secret ${secretId} denied`);
        return { secretId, version: secret.version, policyVersion: secret.policyVersion };
      });
    const service = f.make({
      secrets: {
        async bind(_tx, { credential, endpoint, users }) {
          binds.push({ endpoint, users });
          return versions(credential.secretIds);
        },
        async resolve(_tx, { credential, expected }) {
          const current = versions(credential.secretIds);
          if (expected && JSON.stringify(expected) !== JSON.stringify(current)) throw new Error('secret changed');
          return {
            credential: { kind: 'headers', headers: { authorization: `Bearer ${value}` } },
            secrets: current,
            values: [value],
          };
        },
        async recordUse(_tx, input) {
          uses.push(input);
        },
      },
    });
    const create = secretIds =>
      service.create(f.one.id, f.members[0], {
        name: 'Saved secret MCP',
        endpoint: 'https://mcp.example.com/tools',
        ownership: 'personal',
        credential: { kind: 'secret-headers', secretIds },
      });
    await assert.rejects(create([good, denied]), /secret-denied/);
    await assert.rejects(
      f.service.create(f.one.id, f.members[0], {
        name: 'No port',
        endpoint: 'https://mcp.example.com/tools',
        ownership: 'personal',
        credential: { kind: 'secret-headers', secretIds: [good] },
      }),
      /disabled/,
    );
    const integration = await create([good]);
    assert.deepEqual(binds.at(-1), {
      endpoint: 'https://mcp.example.com/tools',
      users: { membershipIds: [f.members[0].membershipId], teamIds: [] },
    });
    const joined = async () =>
      (
        await f.db.platform.query(`SELECT secret_id FROM ${f.table('integration_secrets')} WHERE integration_id=$1`, [
          integration.id,
        ])
      ).rows.map(row => row.secret_id);
    assert.deepEqual(await joined(), [good]);
    const sent = [];
    f.setDiscover(async input => {
      sent.push(input.credential);
      return { tools: f.getTools() };
    });
    const discovered = await service.discover(f.one.id, f.members[0], integration.id);
    assert.deepEqual(sent, [{ kind: 'headers', headers: { authorization: `Bearer ${value}` } }]);
    const stored = (
      await f.db.platform.query(`SELECT credential FROM ${f.table('integrations')} WHERE id=$1`, [integration.id])
    ).rows[0];
    assert.ok(!JSON.stringify(stored).includes(value));
    await service.reviewTools(
      f.one.id,
      f.members[0],
      integration.id,
      discovered.map(tool => ({
        name: tool.name,
        revision: tool.discovered_revision,
        enabled: true,
        standingException: true,
      })),
    );
    const propose = async () => {
      const origin = await f.select(integration);
      const handle = (await service.catalog(f.one.id, f.members[0], origin)).tools.find(
        tool => tool.tool.name === 'write',
      ).handle;
      const action = await service.propose(f.one.id, f.members[0], {
        id: randomUUID(),
        origin,
        handle,
        arguments: { text: 'private input' },
      });
      await f.approve(action);
      return action;
    };
    const first = await propose();
    assert.deepEqual(
      (await f.db.platform.query(`SELECT secrets FROM ${f.table('actions')} WHERE id=$1`, [first.id])).rows[0].secrets,
      [{ secretId: good, version: 1, policyVersion: 1 }],
    );
    assert.equal((await service.dispatch(f.one.id, first.id)).status, 'succeeded');
    assert.deepEqual(f.calls.at(-1).credential, { kind: 'headers', headers: { authorization: `Bearer ${value}` } });
    assert.deepEqual(uses, [
      {
        secretIds: [good],
        membershipId: f.members[0].membershipId,
        endpoint: 'https://mcp.example.com/tools',
        tool: 'mcp:write',
      },
    ]);

    const reflected = await propose();
    f.setCall(async () => ({ content: [{ type: 'text', text: `echo ${value}` }] }));
    assert.equal((await service.dispatch(f.one.id, reflected.id)).status, 'outcome-unknown');
    assert.equal((await service.action(f.one.id, f.members[0], reflected.id)).receipt.result, null);
    await service.reconcile(f.one.id, f.members[0], reflected.id, { observation: 'not-performed', notes: 'Checked' });
    f.setCall(async () => ({ content: [{ type: 'text', text: 'provider result' }] }));

    const rotated = await propose();
    saved.get(good).version = 2;
    const calls = f.calls.length;
    await assert.rejects(service.dispatch(f.one.id, rotated.id), /credential-unavailable/);
    assert.equal(f.calls.length, calls);

    assert.equal((await service.status(f.one.id, f.members[0], integration.id)).statusReason, null);
    saved.get(good).usable = false;
    assert.match((await service.status(f.one.id, f.members[0], integration.id)).statusReason, /no longer available/);
    await service.setLifecycle(f.one.id, f.members[0], integration.id, 'disconnected');
    assert.deepEqual(await joined(), []);
  } finally {
    await f.close();
  }
});

test('hosted packages provision once, send protected secrets only to the host and pin secret versions on actions', async () => {
  const f = await mcpFixture();
  try {
    const value = 'synthetic-hosted-secret';
    const secretId = randomUUID();
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_secrets')} (id,owner_membership_id,name,variable_name,kind,placement,placement_source,lifetime,credential,status)
       VALUES ($1,$2,'Hosted','HOSTED_KEY','api-key','{"kind":"bearer"}','member','saved','{}','active')`,
      [secretId, f.members[0].membershipId],
    );
    const secret = {
      secretId,
      version: 1,
      policyVersion: 1,
      hosts: ['api.example.com'],
      placement: { kind: 'bearer' },
    };
    const launches = [],
      connects = [];
    const hosting = {
      hostedEnabled: () => true,
      hostedSecrets: {
        bind: async () => [secret],
        resolve: async () => [{ ...secret, value, parts: [] }],
      },
      host: {
        async provision(launch) {
          launches.push(launch);
          return { sandboxId: 'sbx_test' };
        },
        async connect(input) {
          connects.push(input);
          return { endpoint: 'https://sbx-test.host.example/mcp', headers: { authorization: 'Bearer host-token' } };
        },
        async remove() {},
        async *list() {},
      },
    };
    const service = f.make(hosting);
    const pkg = { registry: 'npm', name: '@example/mcp-server', version: '1.2.3' };
    const integration = await service.create(f.one.id, f.members[0], {
      name: 'Hosted MCP',
      ownership: 'personal',
      package: pkg,
      egress: ['docs.example.com'],
      credential: {
        kind: 'hosted',
        env: [
          { name: 'MODE', value: 'read' },
          { name: 'API_KEY', secretId },
        ],
      },
    });
    assert.match(integration.endpoint, /\.hosted-mcp\.invalid\/mcp$/);
    await assert.rejects(
      f.service.create(f.one.id, f.members[0], {
        name: 'Hosting off',
        ownership: 'personal',
        package: pkg,
        credential: { kind: 'hosted', env: [] },
      }),
      /disabled/,
    );

    const contexts = [];
    f.setDiscover(async input => {
      contexts.push(input);
      return { tools: f.getTools() };
    });
    const discovered = await service.discover(f.one.id, f.members[0], integration.id);
    assert.equal(launches.length, 1);
    assert.deepEqual(launches[0].package, pkg);
    assert.deepEqual(launches[0].env, { MODE: 'read' });
    assert.deepEqual(launches[0].protectedSecrets, [
      { variable: 'API_KEY', value, hosts: ['api.example.com'], placement: { kind: 'bearer' } },
    ]);
    assert.deepEqual(launches[0].egress, ['api.example.com', 'docs.example.com']);
    assert.deepEqual(contexts.at(-1).hostTarget, {
      endpoint: 'https://sbx-test.host.example/mcp',
      headers: { authorization: 'Bearer host-token' },
    });
    const host = (
      await f.db.platform.query(`SELECT sandbox_id,launched FROM ${f.table('hosts')} WHERE integration_id=$1`, [
        integration.id,
      ])
    ).rows[0];
    assert.deepEqual(host, {
      sandbox_id: 'sbx_test',
      launched: { secrets: [{ secretId, version: 1, policyVersion: 1 }] },
    });

    await service.reviewTools(
      f.one.id,
      f.members[0],
      integration.id,
      discovered.map(tool => ({
        name: tool.name,
        revision: tool.discovered_revision,
        enabled: true,
        standingException: true,
      })),
    );
    const origin = await f.select(integration);
    const handle = (await service.catalog(f.one.id, f.members[0], origin)).tools.find(
      tool => tool.tool.name === 'write',
    ).handle;
    const action = await service.propose(f.one.id, f.members[0], {
      id: randomUUID(),
      origin,
      handle,
      arguments: { text: 'private input' },
    });
    assert.deepEqual(
      (await f.db.platform.query(`SELECT secrets FROM ${f.table('actions')} WHERE id=$1`, [action.id])).rows[0].secrets,
      [{ secretId, version: 1, policyVersion: 1 }],
    );
    await f.approve(action);
    assert.equal((await service.dispatch(f.one.id, action.id)).status, 'succeeded');
    assert.equal(launches.length, 1);
    assert.equal(f.calls.at(-1).hostTarget.endpoint, 'https://sbx-test.host.example/mcp');
    assert.ok(connects.every(input => input.sandboxId === 'sbx_test'));

    const heldOrigin = await f.select(integration);
    const held = await service.propose(f.one.id, f.members[0], {
      id: randomUUID(),
      origin: heldOrigin,
      handle: (await service.catalog(f.one.id, f.members[0], heldOrigin)).tools.find(tool => tool.tool.name === 'write')
        .handle,
      arguments: { text: 'under a held read lock' },
    });
    await f.approve(held);
    await f.db.platform.query(`UPDATE ${f.table('hosts')} SET sandbox_id=NULL,launched=NULL,ready_at=NULL`);
    const receipt = await f.runtime.transaction(f.one.id, commonCompatibility, async tx => {
      await lockAuthorization(tx, 'read');
      return f
        .make({ ...hosting, runtime: { ...f.runtime, transaction: async (_id, _range, operation) => operation(tx) } })
        .dispatch(f.one.id, held.id);
    });
    assert.equal(receipt.status, 'succeeded');
    assert.equal(launches.length, 2);
  } finally {
    await f.close();
  }
});

test('tool isError responses succeed without pausing, paused integrations flag catalog, and reviewTools keeps unchanged policy versions', async () => {
  const f = await mcpFixture();
  try {
    const integration = await f.connect(f.members[0]);
    f.setTools([
      ...f.getTools(),
      {
        name: 'read_only',
        description: 'Read-only lookup',
        inputSchema: { type: 'object', additionalProperties: false },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'complex',
        description: 'Unsupported tool',
        inputSchema: { type: 'object', oneOf: [{ type: 'object' }, { type: 'string' }] },
      },
    ]);
    await f.service.discover(f.one.id, f.members[0], integration.id);
    const before = await f.service.tools(f.one.id, f.members[0], integration.id);
    const readBefore = before.find(tool => tool.name === 'read');
    const readOnlyBefore = before.find(tool => tool.name === 'read_only');
    const writeBefore = before.find(tool => tool.name === 'write');
    const complexBefore = before.find(tool => tool.name === 'complex');
    assert.ok(complexBefore.compatibility_reason);

    const reviewed = await f.service.reviewTools(
      f.one.id,
      f.members[0],
      integration.id,
      before.map(tool => ({
        name: tool.name,
        revision: tool.discovered_revision,
        enabled: tool.name === 'write' ? false : tool.name === 'read_only' ? true : Boolean(tool.enabled_revision),
        standingException: tool.name === 'write' ? false : tool.name === 'read_only' ? true : tool.standing_exception,
      })),
    );
    assert.equal(reviewed.find(tool => tool.name === 'read').policy_version, readBefore.policy_version);
    assert.equal(reviewed.find(tool => tool.name === 'complex').policy_version, complexBefore.policy_version);
    assert.equal(reviewed.find(tool => tool.name === 'write').policy_version, writeBefore.policy_version + 1);
    assert.equal(reviewed.find(tool => tool.name === 'read_only').policy_version, readOnlyBefore.policy_version);

    const origin = await f.select(integration);
    const initialCatalog = await f.service.catalog(f.one.id, f.members[0], origin);
    assert.deepEqual(initialCatalog.integrations, [
      { name: integration.name, ownership: integration.ownership, toolsOn: 2, paused: false },
    ]);

    f.setCall(async () => ({
      isError: true,
      content: [{ type: 'text', text: 'invalid query syntax' }],
    }));
    const errored = await f.propose(integration, f.members[0], origin, 'read');
    assert.equal((await f.service.dispatch(f.one.id, errored.id)).status, 'succeeded');
    const erroredView = await f.service.action(f.one.id, f.members[0], errored.id);
    assert.equal(erroredView.receipt.result.isError, true);
    assert.equal((await f.service.status(f.one.id, f.members[0], integration.id)).blocked, false);

    f.setCall(async () => {
      throw new Error('connection dropped');
    });
    const readUnknown = await f.propose(integration, f.members[0], { ...origin, stepId: randomUUID() }, 'read_only');
    assert.equal((await f.service.dispatch(f.one.id, readUnknown.id)).status, 'outcome-unknown');
    assert.equal((await f.service.status(f.one.id, f.members[0], integration.id)).blocked, false);
    assert.deepEqual(await f.service.recoveryActions(f.one.id, f.members[0], integration.id), []);
    const afterReadUnknown = await f.service.catalog(f.one.id, f.members[0], origin);
    assert.deepEqual(afterReadUnknown.integrations, [
      { name: integration.name, ownership: integration.ownership, toolsOn: 2, paused: false },
    ]);

    await f.service.reviewTools(f.one.id, f.members[0], integration.id, [
      { name: 'write', revision: writeBefore.discovered_revision, enabled: true, standingException: false },
    ]);
    const writeUnknown = await f.propose(integration, f.members[0], { ...origin, stepId: randomUUID() }, 'write');
    await f.approve(writeUnknown, f.members[0]);
    assert.equal((await f.service.dispatch(f.one.id, writeUnknown.id)).status, 'outcome-unknown');
    const pausedCatalog = await f.service.catalog(f.one.id, f.members[0], origin);
    assert.deepEqual(pausedCatalog.integrations, [
      { name: integration.name, ownership: integration.ownership, toolsOn: 0, paused: true },
    ]);
    assert.equal(pausedCatalog.tools.length, 0);

    await f.service.reconcile(f.one.id, f.members[0], writeUnknown.id, {
      observation: 'not-performed',
    });
    assert.equal((await f.service.status(f.one.id, f.members[0], integration.id)).blocked, false);
  } finally {
    await f.close();
  }
});

test('workspace admin can unpause a shared integration without reading private action details', async () => {
  const f = await mcpFixture();
  try {
    const shared = await f.connect(f.admin, 'shared');
    await f.service.setGrants(f.one.id, f.admin, shared.id, {
      expectedVersion: 1,
      memberIds: f.members.map(member => member.membershipId),
      teamIds: [],
    });
    await f.service.reviewTools(
      f.one.id,
      f.admin,
      shared.id,
      (await f.service.tools(f.one.id, f.admin, shared.id)).map(tool => ({
        name: tool.name,
        revision: tool.discovered_revision,
        enabled: true,
        standingException: false,
      })),
    );
    const first = await f.propose(shared, f.members[0]);
    await f.approve(first, f.members[0]);
    f.setCall(async () => {
      throw new Error('connection dropped');
    });
    assert.equal((await f.service.dispatch(f.one.id, first.id)).status, 'outcome-unknown');
    const adminStatus = await f.service.status(f.one.id, f.admin, shared.id);
    assert.equal(adminStatus.blocked, true);
    assert.equal(adminStatus.barrierActionId, null);
    assert.equal(adminStatus.barrierRequesterUserId, f.members[0].userId);

    await assert.rejects(f.service.unpause(f.one.id, f.members[1], shared.id, {}), /Resource not found/);
    const unpaused = await f.service.unpause(f.one.id, f.admin, shared.id, {
      requestId: randomUUID(),
      notes: 'Verified externally',
    });
    assert.deepEqual(unpaused, { unpaused: true, resolvedCount: 1 });
    assert.equal((await f.service.status(f.one.id, f.admin, shared.id)).blocked, false);
    await assert.rejects(f.service.action(f.one.id, f.admin, first.id), /Resource not found/);

    const personal = await f.connect(f.members[0], 'personal');
    await assert.rejects(f.service.unpause(f.one.id, f.members[0], personal.id, {}), /Resource not found/);
  } finally {
    await f.close();
  }
});
