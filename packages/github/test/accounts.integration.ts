import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied, GitHubChatUnsupported, lockAuthorization, requireOrdinaryGitHubChat } from '@tulipfarm/access';
import { GitHubCredentialRejected, githubCompatibility } from '@tulipfarm/github';
import { credentialCipher } from '../src/credentials.ts';
import { githubFixture } from './fixture.ts';

test('repeated cancelled first consent reuses one account instead of exhausting reservation limits', async () => {
  const f = await githubFixture();
  try {
    let accountId;
    for (let attempt = 0; attempt < 25; attempt++) {
      const started = await f.begin();
      accountId ??= started.accountId;
      assert.equal(started.accountId, accountId);
      await assert.rejects(
        f.service.complete({ state: started.state, error: 'access_denied' }, 'test-session', f.member.userId),
        /authorization-denied/,
      );
    }
    const accounts = (await f.service.list(f.one.id, f.member.userId)).accounts;
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].state, 'disconnected');
    assert.equal(f.calls.length, 0);
    const started = await f.begin();
    await f.complete(started);
    assert.equal((await f.service.status(f.one.id, f.member.userId, accountId)).state, 'active');
    await f.service.disconnect(f.one.id, f.member.userId, accountId);
    assert.notEqual((await f.begin()).accountId, accountId);
  } finally {
    await f.close();
  }
});

test("a person's own Slack chat is refused as unsupported while another person's chat stays an access denial", async () => {
  const f = await githubFixture();
  try {
    const { one, member, table } = f;
    const own = randomUUID(),
      slack = randomUUID(),
      installation = randomUUID(),
      identity = randomUUID();
    for (const id of [own, slack])
      await f.db.platform.query(
        `INSERT INTO ${table('tf_conversations')} (id,owner_user_id,owner_membership_id,kind) VALUES ($1,$2,$3,'private')`,
        [id, member.userId, member.membershipId],
      );
    await f.db.platform.query(
      `INSERT INTO ${table('tf_slack_installations')} (id,app_id,team_id,bot_user_id,generation,state,scopes,bot_credential,accepts_events_after)
       VALUES ($1,'A01TEST','T01TEST','U01BOT',1,'active',ARRAY['chat:write'],'{}',0)`,
      [installation],
    );
    await f.db.platform.query(
      `INSERT INTO ${table('tf_slack_identities')} (id,installation_id,generation,membership_id,user_id,slack_user_id,state)
       VALUES ($1,$2,1,$3,$4,'U01OWNER','consent-required')`,
      [identity, installation, member.membershipId, member.userId],
    );
    await f.db.platform.query(
      `INSERT INTO ${table('tf_slack_dm_roots')} (conversation_id,identity_id,installation_id,generation,channel,root_ts)
       VALUES ($1,$2,$3,1,'D01ORIGIN','1700000000.000100')`,
      [slack, identity, installation],
    );
    const check = (actor, conversationId) =>
      f.runtime.transaction(one.id, githubCompatibility, tx =>
        requireOrdinaryGitHubChat(tx, { kind: 'human', ...actor }, conversationId),
      );
    await check(member, own);
    await assert.rejects(check(member, slack), GitHubChatUnsupported);
    const stranger = { userId: one.userId, membershipId: one.membershipId };
    for (const id of [own, slack])
      await assert.rejects(
        check(stranger, id),
        error => error instanceof AccessDenied && !(error instanceof GitHubChatUnsupported),
      );
  } finally {
    await f.close();
  }
});

test('disconnecting an account waits for shared holders of the workspace lock', async () => {
  const f = await githubFixture();
  try {
    const started = await f.begin();
    await f.complete(started);
    let free, held;
    const locked = new Promise(resolve => (held = resolve)),
      done = new Promise(resolve => (free = resolve));
    const reader = f.runtime.transaction(f.one.id, githubCompatibility, async tx => {
      await lockAuthorization(tx, 'read');
      held();
      await done;
    });
    await locked;
    try {
      const disconnect = f.service.disconnect(f.one.id, f.member.userId, started.accountId);
      assert.equal(
        await Promise.race([disconnect, new Promise(resolve => setTimeout(resolve, 1000, 'waiting'))]),
        'waiting',
      );
      free();
      await reader;
      assert.equal((await disconnect).account.state, 'disconnected');
    } finally {
      free();
    }
  } finally {
    await f.close();
  }
});

test('private multi-account lifecycle, consent fencing and credential access in PostgreSQL', async t => {
  const f = await githubFixture();
  const { service, one, two, member, table, db } = f;
  let first;
  try {
    await t.test('restricted SQL denies cross-workspace access and ownership rewrites', async () => {
      for (const sql of [
        `SELECT * FROM ${table('tf_github_accounts', two)}`,
        'SELECT * FROM app.accounts',
        `UPDATE ${table('tf_github_accounts')} SET owner_membership_id=gen_random_uuid()`,
        `DELETE FROM ${table('tf_github_accounts')}`,
        `ALTER TABLE ${table('tf_github_accounts')} ADD COLUMN evil text`,
      ])
        await assert.rejects(
          f.runtime.transaction(one.id, githubCompatibility, tx => tx.client.query(sql)),
          error => error.code === '42501',
        );
    });
    await t.test('consent is hashed, encrypted and consumed once by the initiating member and session', async () => {
      first = await f.begin();
      const stored = (
        await db.platform.query(`SELECT * FROM ${table('tf_github_account_attempts')} WHERE account_id=$1`, [
          first.accountId,
        ])
      ).rows[0];
      const verifier = credentialCipher(f.keyring).decrypt(
        {
          workspaceId: one.id,
          accountId: first.accountId,
          membershipId: member.membershipId,
          generation: 1,
          purpose: 'pkce',
        },
        stored.verifier,
      );
      assert.equal(
        new URL(first.url).searchParams.get('code_challenge'),
        createHash('sha256').update(verifier).digest('base64url'),
      );
      for (const secret of [first.state, 'test-session', verifier])
        assert.equal(JSON.stringify(stored).includes(secret), false);
      await assert.rejects(
        service.complete({ code: 'fixture-code', state: first.state }, 'wrong-session', member.userId),
        AccessDenied,
      );
      await assert.rejects(f.complete(first, one.userId), AccessDenied);
      await assert.rejects(f.complete({ state: first.state.replace(one.id, two.id) }), AccessDenied);
      assert.equal(f.calls.length, 0);
      const results = await Promise.allSettled([f.complete(first), f.complete(first)]);
      assert.equal(results.filter(value => value.status === 'fulfilled').length, 1);
      assert.equal(f.calls.filter(([url]) => url.endsWith('/access_token')).length, 1);
      assert.equal(new URLSearchParams(f.calls[0][1].body).get('code_verifier'), verifier);
      await assert.rejects(f.complete(first));
      assert.equal((await service.status(one.id, member.userId, first.accountId)).identity.id, '123');
      const raw = JSON.stringify((await db.platform.query(`SELECT * FROM ${table('tf_github_accounts')}`)).rows);
      assert.equal(raw.includes('synthetic-access-token'), false);
    });
    await t.test('multiple identities remain private even from administrators', async () => {
      const second = await f.connect(456);
      assert.deepEqual(
        (await service.list(one.id, member.userId)).accounts.map(account => account.identity.id),
        ['123', '456'],
      );
      assert.deepEqual((await service.list(one.id, one.userId)).accounts, []);
      for (const action of [
        () => service.status(one.id, one.userId, second),
        () => service.reconnect(one.id, one.userId, 'admin-session', second),
        () => service.disconnect(one.id, one.userId, second),
        () => service.withCredential(one.id, one.userId, second, async () => assert.fail()),
      ])
        await assert.rejects(action(), AccessDenied);
      await assert.rejects(service.status(two.id, two.userId, second), AccessDenied);
      assert.deepEqual(
        await service.withCredential(
          one.id,
          member.userId,
          second,
          async ({ accessToken, identity, generation, accountId, membershipId }) => ({
            tokenMatches: accessToken === 'synthetic-access-token',
            identity,
            generation,
            accountId,
            membershipId,
          }),
        ),
        {
          tokenMatches: true,
          identity: { id: '456', login: 'person-456' },
          generation: 1,
          accountId: second,
          membershipId: member.membershipId,
        },
      );
      await assert.rejects(f.connect(456), /reconnect-required/);
    });
    await t.test('reconnect keeps numeric identity, accepts renamed login and rejects identity switching', async () => {
      const reconnect = async () => {
        const next = await service.reconnect(one.id, member.userId, 'test-session', first.accountId);
        return { state: new URL(next.url).searchParams.get('state') };
      };
      f.setProfile({ id: 999, login: 'wrong-person' });
      await assert.rejects(f.complete(await reconnect()), /reconnect-required/);
      assert.equal((await service.status(one.id, member.userId, first.accountId)).identity.id, '123');
      f.setProfile({ id: 123, login: 'renamed-person' });
      await f.complete(await reconnect());
      const status = await service.status(one.id, member.userId, first.accountId);
      assert.deepEqual(status.identity, { id: '123', login: 'renamed-person' });
      assert.equal(status.generation, 3);
      await assert.rejects(
        service.withCredential(one.id, member.userId, first.accountId, async () => assert.fail(), 1),
        /reconnect-required/,
      );
    });
    await t.test('expiry, denial, reconnect and disconnect fence old callbacks', async () => {
      const expired = await f.begin();
      await db.platform.query(
        `UPDATE ${table('tf_github_account_attempts')} SET expires_at=clock_timestamp()-interval '1 minute' WHERE account_id=$1`,
        [expired.accountId],
      );
      await assert.rejects(f.complete(expired), AccessDenied);
      const denied = await f.begin();
      await assert.rejects(
        service.complete({ state: denied.state, error: 'access_denied' }, 'test-session', member.userId),
        /authorization-denied/,
      );
      const cancelled = await service.status(one.id, member.userId, denied.accountId);
      assert.equal(cancelled.state, 'disconnected');
      assert.equal(cancelled.identity, null);
      await assert.rejects(f.complete(denied), AccessDenied);
      const failed = await f.begin();
      f.setBehavior(async () => new Response(null, { status: 400 }));
      await assert.rejects(f.complete(failed), /reconnect-required/);
      assert.equal((await service.status(one.id, member.userId, failed.accountId)).state, 'disconnected');
      f.setBehavior(f.defaultBehavior);
      const reconnect = await service.reconnect(one.id, member.userId, 'test-session', first.accountId);
      await assert.rejects(
        service.complete(
          { state: new URL(reconnect.url).searchParams.get('state'), error: 'access_denied' },
          'test-session',
          member.userId,
        ),
        /authorization-denied/,
      );
      const interrupted = await service.status(one.id, member.userId, first.accountId);
      assert.equal(interrupted.state, 'reconnect-required');
      assert.equal(interrupted.identity.id, '123');
      const restored = await service.reconnect(one.id, member.userId, 'test-session', first.accountId);
      await f.complete({ state: new URL(restored.url).searchParams.get('state') });
      const old = await f.begin();
      const next = await service.reconnect(one.id, member.userId, 'test-session', old.accountId);
      await assert.rejects(f.complete(old), AccessDenied);
      await service.disconnect(one.id, member.userId, old.accountId);
      await assert.rejects(f.complete({ state: new URL(next.url).searchParams.get('state') }), AccessDenied);
    });
    await t.test('disconnect during token exchange cannot resurrect an account', async () => {
      const started = await f.begin();
      let release, entered;
      const ready = new Promise(resolve => {
        entered = resolve;
      });
      const blocked = new Promise(resolve => {
        release = resolve;
      });
      f.setBehavior(async (url, init) => {
        if (url.endsWith('/access_token')) {
          entered();
          await blocked;
        }
        return f.defaultBehavior(url, init);
      });
      const pending = f.complete(started);
      await ready;
      await service.disconnect(one.id, member.userId, started.accountId);
      release();
      await assert.rejects(pending, /reconnect-required/);
      assert.equal((await service.status(one.id, member.userId, started.accountId)).state, 'disconnected');
      f.setBehavior(f.defaultBehavior);
    });
    await t.test('credential revocation persists and stops subsequent provider calls; no refresh replay', async () => {
      let calls = 0;
      await assert.rejects(
        service.withCredential(one.id, member.userId, first.accountId, async () => {
          calls++;
          throw new GitHubCredentialRejected();
        }),
        /reconnect-required/,
      );
      await assert.rejects(
        service.withCredential(one.id, member.userId, first.accountId, async () => {
          calls++;
        }),
        /reconnect-required/,
      );
      assert.equal(calls, 1);
      const stored = (
        await db.platform.query(`SELECT credential,state FROM ${table('tf_github_accounts')} WHERE id=$1`, [
          first.accountId,
        ])
      ).rows[0];
      assert.deepEqual(stored, { credential: null, state: 'reconnect-required' });
      const id = await f.connect(789);
      await db.platform.query(
        `UPDATE ${table('tf_github_accounts')} SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`,
        [id],
      );
      await assert.rejects(
        service.withCredential(one.id, member.userId, id, async () => assert.fail()),
        /reconnect-required/,
      );
      assert.equal((await service.status(one.id, member.userId, id)).state, 'reconnect-required');
    });
    await t.test('a removed and re-added member cannot inherit personal accounts or consent', async () => {
      const started = await f.begin();
      await db.platform.query(`UPDATE ${table('tf_memberships')} SET removed_at=clock_timestamp() WHERE id=$1`, [
        member.membershipId,
      ]);
      await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
        randomUUID(),
        member.userId,
      ]);
      await assert.rejects(f.complete(started), AccessDenied);
      assert.deepEqual((await service.list(one.id, member.userId)).accounts, []);
    });
  } finally {
    await f.close();
  }
});

test('credential calls serialize with disconnect and configuration changes fail closed', async () => {
  const f = await githubFixture();
  try {
    const id = await f.connect();
    const disabled = f.makeService({ configuration: null, keyring: null });
    assert.equal((await disabled.list(f.one.id, f.member.userId)).configured, false);
    await assert.rejects(
      disabled.withCredential(f.one.id, f.member.userId, id, async () => assert.fail()),
      /account-disabled/,
    );
    const changed = f.makeService({ configuration: { ...f.configuration, clientSecret: 'rotated-secret' } });
    assert.equal((await changed.status(f.one.id, f.member.userId, id)).state, 'reconnect-required');
    await assert.rejects(
      changed.withCredential(f.one.id, f.member.userId, id, async () => assert.fail()),
      /reconnect-required/,
    );
    const next = await f.service.reconnect(f.one.id, f.member.userId, 'test-session', id);
    await f.complete({ state: new URL(next.url).searchParams.get('state') });
    let entered, release;
    const ready = new Promise(resolve => {
      entered = resolve;
    });
    const blocked = new Promise(resolve => {
      release = resolve;
    });
    const call = f.service.withCredential(f.one.id, f.member.userId, id, async () => {
      entered();
      await blocked;
      return 'provider-result';
    });
    await ready;
    let disconnected = false;
    const disconnect = disabled.disconnect(f.one.id, f.member.userId, id).then(value => {
      disconnected = true;
      return value;
    });
    await new Promise(resolve => setTimeout(resolve, 75));
    assert.equal(disconnected, false);
    release();
    assert.equal(await call, 'provider-result');
    assert.equal((await disconnect).account.state, 'disconnected');
    await assert.rejects(
      f.service.withCredential(f.one.id, f.member.userId, id, async () => assert.fail()),
      /reconnect-required/,
    );
  } finally {
    await f.close();
  }
});

test('account limits serialize concurrent creation and permit recovery at capacity', async () => {
  const f = await githubFixture();
  try {
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_github_accounts')} (id,owner_membership_id,state,config_hash) SELECT gen_random_uuid(),$1,'authorizing','fixture' FROM generate_series(1,19)`,
      [f.member.membershipId],
    );
    const attempts = await Promise.allSettled([f.begin(), f.begin()]);
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'account-limit-reached');
    const started = attempts.find(result => result.status === 'fulfilled').value;
    const next = await f.service.reconnect(f.one.id, f.member.userId, 'test-session', started.accountId);
    await f.complete({ state: new URL(next.url).searchParams.get('state') });
    assert.equal((await f.service.list(f.one.id, f.member.userId)).accounts.length, 20);
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_github_accounts')} (id,owner_membership_id,state,config_hash) SELECT gen_random_uuid(),$1,'authorizing','fixture' FROM generate_series(1,80)`,
      [f.one.membershipId],
    );
    await assert.rejects(f.service.begin(f.one.id, f.one.userId, 'admin-session'), /account-limit-reached/);
  } finally {
    await f.close();
  }
});

test('logins are on or off for chats and coding, and one at a time is primary for Knowledge', async () => {
  const f = await githubFixture();
  try {
    const [first, second, third] = [await f.connect(1), await f.connect(2), await f.connect(3)];
    const uses = async () =>
      Object.fromEntries(
        (await f.service.list(f.one.id, f.member.userId)).accounts.map(account => [
          account.id,
          [account.useForChat, account.useForCoding, account.primaryForKnowledge],
        ]),
      );
    assert.deepEqual(await uses(), {
      [first]: [true, true, true],
      [second]: [true, true, false],
      [third]: [true, true, false],
    });

    await f.service.setUses(f.one.id, f.member.userId, first, { coding: false });
    await f.service.setUses(f.one.id, f.member.userId, third, { chat: false, primaryForKnowledge: true });
    assert.deepEqual(await uses(), {
      [first]: [true, false, false],
      [second]: [true, true, false],
      [third]: [false, true, true],
    });
    const coding = async login => (await f.service.codingAccount(f.one.id, f.member.userId, login))?.login ?? null;
    assert.equal(await coding(), 'person-2');
    assert.equal(await coding('person-3'), 'person-3');
    assert.equal(await coding('person-1'), null);

    await f.service.disconnect(f.one.id, f.member.userId, third);
    assert.deepEqual((await uses())[first], [true, false, true]);
    await assert.rejects(f.service.setUses(f.one.id, f.member.userId, third, { chat: true }), /reconnect-required/);
  } finally {
    await f.close();
  }
});
