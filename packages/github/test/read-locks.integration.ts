import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied, lockAuthorization, withRemoteSourceCheckMemo } from '@tulipfarm/access';
import { GitHubCredentialRejected, githubCompatibility } from '@tulipfarm/github';
import { createGitHubReads } from '@tulipfarm/github/reads';
import { createGitHubCorpusProvider } from '@tulipfarm/github/corpus';
import { withGitHubSourceAuthorization } from '@tulipfarm/github/source-runtime';
import { autoPolicyWrite } from '../../agents/dist/chat-action-review.js';
import { createAuthoringDrafts } from '../../agents/dist/drafts.js';
import { createSavedAgentService } from '../../agents/dist/saved-service.js';
import { createChatTools } from '../../agents/dist/tools.js';
import { createConversations } from '../../conversations/dist/index.js';
import { connect } from '../../workspace-storage/test/integration/fixture.ts';
import { githubFixture } from './fixture.ts';

async function promptly(operation) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Database authority operation blocked by provider read')), 1500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function gate() {
  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  return {
    ready: entered.promise,
    release: released.resolve,
    async wait() {
      entered.resolve();
      await released.promise;
    },
  };
}

test('read credentials release database locks and fence in-flight account changes', async t => {
  const f = await githubFixture();
  try {
    let identity = 1000;
    const workspace = f.one.id,
      user = f.member.userId;
    const authority = () => f.runtime.transaction(workspace, githubCompatibility, tx => lockAuthorization(tx, 'write'));
    await t.test('happy read permits an unrelated workspace authority write during provider work', async () => {
      const id = await f.connect(identity++);
      const blocked = gate();
      const pending = f.service.withReadCredential(workspace, user, id, async () => {
        await blocked.wait();
        return 'read-result';
      });
      try {
        await blocked.ready;
        await promptly(authority());
      } finally {
        blocked.release();
      }
      assert.equal(await pending, 'read-result');
    });
    for (const change of ['disconnect', 'generation', 'expiry', 'configuration', 'credential-rejected']) {
      await t.test(`${change} discards a result fetched under old authority`, async () => {
        const id = await f.connect(identity++);
        const blocked = gate();
        const pending = f.service.withReadCredential(workspace, user, id, async () => {
          await blocked.wait();
          if (change === 'credential-rejected') throw new GitHubCredentialRejected();
          return 'must-not-escape';
        });
        const rejected = assert.rejects(pending, /account-reconnect-required/);
        try {
          await blocked.ready;
          if (change === 'disconnect') await promptly(f.service.disconnect(workspace, user, id));
          if (change === 'generation') await promptly(f.service.reconnect(workspace, user, 'test-session', id));
          if (change === 'expiry')
            await f.db.platform.query(
              `UPDATE ${f.table('tf_github_accounts')} SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`,
              [id],
            );
          if (change === 'configuration')
            await f.db.platform.query(`UPDATE ${f.table('tf_github_accounts')} SET config_hash='changed' WHERE id=$1`, [
              id,
            ]);
        } finally {
          blocked.release();
        }
        await rejected;
        const status = await f.service.status(workspace, user, id);
        assert.equal(
          status.state,
          change === 'disconnect' ? 'disconnected' : change === 'generation' ? 'authorizing' : 'reconnect-required',
        );
      });
    }
    await t.test('an old provider rejection cannot invalidate a newly connected generation', async () => {
      const id = await f.connect(identity++);
      const blocked = gate();
      const pending = f.service.withReadCredential(workspace, user, id, async () => {
        await blocked.wait();
        throw new GitHubCredentialRejected();
      });
      const rejected = assert.rejects(pending, /account-reconnect-required/);
      try {
        await blocked.ready;
        const next = await promptly(f.service.reconnect(workspace, user, 'test-session', id));
        await f.complete({ state: new URL(next.url).searchParams.get('state') });
      } finally {
        blocked.release();
      }
      await rejected;
      assert.equal((await f.service.status(workspace, user, id)).state, 'active');
      assert.equal(await f.service.withReadCredential(workspace, user, id, async () => 'new-result'), 'new-result');
    });
    await t.test('completion access failures propagate rather than returning provider data', async () => {
      const id = await f.connect(identity++);
      let allowed = true;
      await assert.rejects(
        f.service.withReadCredential(
          workspace,
          user,
          id,
          async () => {
            allowed = false;
            return 'must-not-escape';
          },
          undefined,
          async () => {
            if (!allowed) throw new AccessDenied();
          },
        ),
        AccessDenied,
      );
    });
    await t.test('removal and re-addition cannot substitute a new membership for an in-flight reader', async () => {
      const id = await f.connect(identity++);
      const blocked = gate();
      const pending = f.service.withReadCredential(workspace, user, id, async () => {
        await blocked.wait();
        return 'must-not-escape';
      });
      const rejected = assert.rejects(pending, AccessDenied);
      try {
        await blocked.ready;
        await promptly(authority());
        await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET removed_at=clock_timestamp() WHERE id=$1`, [
          f.member.membershipId,
        ]);
        await f.db.platform.query(
          `INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`,
          [randomUUID(), user],
        );
      } finally {
        blocked.release();
      }
      await rejected;
    });
  } finally {
    await f.close();
  }
});

test('personal provider reads check current selection before returning and never hold the authority lock over fetch', async t => {
  const f = await githubFixture();
  try {
    const actor = { kind: 'human', ...f.member };
    const store = createConversations(f.runtime);
    const conversationId = randomUUID();
    await store.create(f.one.id, actor.userId, { chatId: conversationId, commandId: randomUUID() });
    const accountId = await f.connect();
    const blocked = gate();
    const reads = createGitHubReads({
      runtime: f.runtime,
      accounts: f.service,
      fetcher: async () => {
        await blocked.wait();
        return Response.json({ id: 1, name: 'private' });
      },
    });
    await reads.select(f.one.id, actor.userId, conversationId, { accountId, expectedVersion: 0 });
    const sent = await store.send(f.one.id, actor.userId, conversationId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      model: 'claude-sonnet',
      parts: [{ kind: 'text', text: 'Read the repository.' }],
    });
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET status='processing',lease_until=clock_timestamp()+interval '5 minutes' WHERE id=$1`,
      [sent.turnId],
    );
    const pending = reads.read(
      f.one.id,
      actor,
      { conversationId, turnId: sent.turnId },
      { kind: 'repository.read', owner: 'octocat', repo: 'private' },
    );
    const rejected = assert.rejects(pending, AccessDenied);
    try {
      await blocked.ready;
      await promptly(f.runtime.transaction(f.one.id, githubCompatibility, tx => lockAuthorization(tx, 'write')));
      await f.db.platform.query(
        `UPDATE ${f.table('tf_github_chat_selection')} SET version=version+1 WHERE conversation_id=$1`,
        [conversationId],
      );
    } finally {
      blocked.release();
    }
    await rejected;
    assert.equal(
      (
        await f.db.platform.query(`SELECT 1 FROM ${f.table('tf_conversation_results')} WHERE conversation_id=$1`, [
          conversationId,
        ])
      ).rowCount,
      0,
    );
    await t.test('unchanged selection returns the fetched read', async () => {
      const result = await reads.read(
        f.one.id,
        actor,
        { conversationId, turnId: sent.turnId },
        { kind: 'repository.read', owner: 'octocat', repo: 'private' },
      );
      assert.equal(result.result.data.id, 1);
    });
  } finally {
    await f.close();
  }
});

test('corpus provider fetch releases authority locks and discards data after disconnect', async () => {
  const f = await githubFixture();
  try {
    const accountId = await f.connect();
    const blocked = gate();
    const provider = createGitHubCorpusProvider({
      accounts: f.service,
      fetcher: async () => {
        await blocked.wait();
        return Response.json([]);
      },
    });
    const pending = provider.discover(f.one.id, f.member.userId, accountId);
    const rejected = assert.rejects(pending, /reconnect-required/);
    try {
      await blocked.ready;
      await promptly(f.runtime.transaction(f.one.id, githubCompatibility, tx => lockAuthorization(tx, 'write')));
      await promptly(f.service.disconnect(f.one.id, f.member.userId, accountId));
    } finally {
      blocked.release();
    }
    await rejected;
  } finally {
    await f.close();
  }
});

test('prepared and served downloads fetch bytes outside authority locks and discard revoked access', async () => {
  const f = await githubFixture();
  const originalFetch = globalThis.fetch;
  try {
    const actor = { kind: 'human', ...f.member };
    const conversationId = randomUUID(),
      messageId = randomUUID(),
      callId = randomUUID();
    const store = createConversations(f.runtime);
    await store.create(f.one.id, actor.userId, { chatId: conversationId, commandId: randomUUID() });
    const accountId = await f.connect();
    const metadata = { id: 1, name: 'fixture.zip', size: 4 };
    globalThis.fetch = async () => Response.json(metadata);
    const runtime = withGitHubSourceAuthorization(f.runtime, {
      INTEGRATION_CREDENTIAL_KEY_ID: 'test',
      INTEGRATION_CREDENTIAL_KEY: f.keyring.keys.test,
      GITHUB_OAUTH_CLIENT_ID: f.configuration.clientId,
      GITHUB_OAUTH_CLIENT_SECRET: f.configuration.clientSecret,
      GITHUB_OAUTH_REDIRECT_URI: f.configuration.redirectUri,
    });
    let blocked = gate();
    const reads = createGitHubReads({
      runtime,
      accounts: f.makeService({ runtime }),
      fetcher: async (_url, init) => {
        if (new Headers(init.headers).get('accept') !== 'application/octet-stream') return Response.json(metadata);
        await blocked.wait();
        return new Response('data');
      },
    });
    await reads.select(f.one.id, actor.userId, conversationId, { accountId, expectedVersion: 0 });
    const sent = await store.send(f.one.id, actor.userId, conversationId, {
      commandId: randomUUID(),
      messageId,
      model: 'claude-sonnet',
      parts: [{ kind: 'text', text: 'Download the release.' }],
    });
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET status='processing',lease_until=clock_timestamp()+interval '5 minutes' WHERE id=$1`,
      [sent.turnId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,1,'github.personal.download','running')`,
      [callId, conversationId, sent.turnId],
    );
    const prepare = () =>
      reads.prepareDownload(f.one.id, actor, { conversationId, turnId: sent.turnId }, callId, {
        kind: 'release.download',
        owner: 'octocat',
        repo: 'private',
        id: 1,
      });
    const authority = () => f.runtime.transaction(f.one.id, githubCompatibility, tx => lockAuthorization(tx, 'write'));
    const pending = prepare();
    try {
      await blocked.ready;
      await promptly(authority());
    } finally {
      blocked.release();
    }
    const prepared = await pending;
    assert.equal(prepared.result.size, 4);
    assert.equal(prepared.result.filename, 'fixture.zip');

    blocked = gate();
    const stale = prepare();
    const staleRejected = assert.rejects(stale, AccessDenied);
    try {
      await blocked.ready;
      await promptly(authority());
      await f.db.platform.query(
        `UPDATE ${f.table('tf_github_chat_selection')} SET version=version+1 WHERE conversation_id=$1`,
        [conversationId],
      );
    } finally {
      blocked.release();
    }
    await staleRejected;
    const current = await prepare();
    const responseId = randomUUID();
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_messages')} (id,conversation_id,sequence,author_kind) VALUES ($1,$2,2,'assistant')`,
      [responseId, conversationId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_results')} (conversation_id,turn_id,message_id,sources) VALUES ($1,$2,$3,$4)`,
      [conversationId, sent.turnId, responseId, JSON.stringify(current.sources)],
    );
    await f.db.platform.query(`UPDATE ${f.table('tf_conversation_tool_calls')} SET status='completed' WHERE id=$1`, [
      callId,
    ]);
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET status='completed',lease_until=NULL,response_message_id=$2 WHERE id=$1`,
      [sent.turnId, responseId],
    );
    assert.equal((await reads.download(f.one.id, actor.userId, conversationId, callId)).bytes.toString(), 'data');

    blocked = gate();
    const download = reads.download(f.one.id, actor.userId, conversationId, callId);
    const rejected = assert.rejects(download, AccessDenied);
    try {
      await blocked.ready;
      await promptly(authority());
      await promptly(f.service.disconnect(f.one.id, actor.userId, accountId));
    } finally {
      blocked.release();
    }
    await rejected;
  } finally {
    globalThis.fetch = originalFetch;
    await f.close();
  }
});

test('chat reads with a personal GitHub source neither queue behind a running reply nor reread GitHub per request', async () => {
  const f = await githubFixture();
  const originalFetch = globalThis.fetch;
  const worker = await connect(f.db.connectionString);
  try {
    const actor = { kind: 'human', ...f.member };
    const conversationId = randomUUID();
    const plain = createConversations(f.runtime);
    await plain.create(f.one.id, actor.userId, { chatId: conversationId, commandId: randomUUID() });
    const accountId = await f.connect();
    const reads = createGitHubReads({
      runtime: f.runtime,
      accounts: f.service,
      fetcher: async () => Response.json({ id: 1, name: 'private' }),
    });
    await reads.select(f.one.id, actor.userId, conversationId, { accountId, expectedVersion: 0 });
    const sent = await plain.send(f.one.id, actor.userId, conversationId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      model: 'claude-sonnet',
      parts: [{ kind: 'text', text: 'Read the repository.' }],
    });
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET status='processing',lease_until=clock_timestamp()+interval '5 minutes' WHERE id=$1`,
      [sent.turnId],
    );
    const read = await reads.read(
      f.one.id,
      actor,
      { conversationId, turnId: sent.turnId },
      { kind: 'repository.read', owner: 'octocat', repo: 'private' },
    );
    const responseId = randomUUID();
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_messages')} (id,conversation_id,sequence,author_kind) VALUES ($1,$2,2,'assistant')`,
      [responseId, conversationId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_results')} (conversation_id,turn_id,message_id,sources) VALUES ($1,$2,$3,$4)`,
      [conversationId, sent.turnId, responseId, JSON.stringify(read.sources)],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_parts')} (conversation_id,message_id,ordinal,kind,text) VALUES ($1,$2,0,'text','PRIVATE answer')`,
      [conversationId, responseId],
    );
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET status='completed',lease_until=NULL,response_message_id=$2 WHERE id=$1`,
      [sent.turnId, responseId],
    );
    let blocked = gate();
    let rereads = 0;
    globalThis.fetch = async () => {
      rereads++;
      await blocked.wait();
      return Response.json({ id: 1, name: 'private' });
    };
    const store = createConversations(
      withGitHubSourceAuthorization(f.runtime, {
        INTEGRATION_CREDENTIAL_KEY_ID: 'test',
        INTEGRATION_CREDENTIAL_KEY: f.keyring.keys.test,
        GITHUB_OAUTH_CLIENT_ID: f.configuration.clientId,
        GITHUB_OAUTH_CLIENT_SECRET: f.configuration.clientSecret,
        GITHUB_OAUTH_REDIRECT_URI: f.configuration.redirectUri,
      }),
    );
    await worker.query('BEGIN');
    await worker.query(`SELECT id FROM ${f.table('tf_conversations')} WHERE id=$1 FOR UPDATE`, [conversationId]);
    const pending = Array.from({ length: 3 }, () => store.history(f.one.id, actor.userId, conversationId));
    await promptly(blocked.ready);
    await new Promise(resolve => setTimeout(resolve, 300));
    blocked.release();
    for (const history of await promptly(Promise.all(pending)))
      assert.match(JSON.stringify(history.messages), /PRIVATE answer/);
    assert.equal(rereads, 1, 'concurrent reads share one GitHub reread');
    await worker.query('COMMIT');

    blocked = gate();
    blocked.release();
    await f.service.disconnect(f.one.id, actor.userId, accountId);
    const after = await store.history(f.one.id, actor.userId, conversationId);
    assert.doesNotMatch(JSON.stringify(after.messages), /PRIVATE answer/);
  } finally {
    await worker.query('ROLLBACK').catch(() => {});
    await worker.end();
    globalThis.fetch = originalFetch;
    await f.close();
  }
});

test('draft operations with a personal GitHub source leave the chat and workspace unlocked during the GitHub check', async () => {
  const f = await githubFixture();
  const originalFetch = globalThis.fetch;
  const worker = await connect(f.db.connectionString);
  try {
    const actor = { kind: 'human', ...f.member };
    const conversationId = randomUUID();
    const plain = createConversations(f.runtime);
    await plain.create(f.one.id, actor.userId, { chatId: conversationId, commandId: randomUUID() });
    const accountId = await f.connect();
    const reads = createGitHubReads({
      runtime: f.runtime,
      accounts: f.service,
      fetcher: async () => Response.json({ id: 1, name: 'private' }),
    });
    await reads.select(f.one.id, actor.userId, conversationId, { accountId, expectedVersion: 0 });
    const sent = await plain.send(f.one.id, actor.userId, conversationId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      model: 'claude-sonnet',
      parts: [{ kind: 'text', text: 'Remember the repository.' }],
    });
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET status='processing',lease_until=clock_timestamp()+interval '5 minutes' WHERE id=$1`,
      [sent.turnId],
    );
    const { sources } = await reads.read(
      f.one.id,
      actor,
      { conversationId, turnId: sent.turnId },
      { kind: 'repository.read', owner: 'octocat', repo: 'private' },
    );
    const draftId = randomUUID();
    const digest = 'a'.repeat(64);
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,1,'agents.draft','completed')`,
      [draftId, conversationId, sent.turnId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        draftId,
        conversationId,
        sent.turnId,
        actor.membershipId,
        actor.userId,
        JSON.stringify({
          kind: 'memory',
          input: { operation: 'restore', expectedRevision: 0, previousContent: '', content: 'Private', forgotten: '' },
        }),
        digest,
        JSON.stringify(sources),
      ],
    );
    const authorized = withGitHubSourceAuthorization(f.runtime, {
      INTEGRATION_CREDENTIAL_KEY_ID: 'test',
      INTEGRATION_CREDENTIAL_KEY: f.keyring.keys.test,
      GITHUB_OAUTH_CLIENT_ID: f.configuration.clientId,
      GITHUB_OAUTH_CLIENT_SECRET: f.configuration.clientSecret,
      GITHUB_OAUTH_REDIRECT_URI: f.configuration.redirectUri,
    });
    const drafts = createAuthoringDrafts(authorized);
    const whileChecking = async operation => {
      const blocked = gate();
      let checks = 0;
      globalThis.fetch = async () => {
        checks++;
        await blocked.wait();
        return Response.json({ id: 1, name: 'private' });
      };
      const pending = operation();
      pending.catch(() => {});
      try {
        await promptly(Promise.race([blocked.ready, pending]));
        await promptly(
          worker.query(`SELECT id FROM ${f.table('tf_conversations')} WHERE id=$1 FOR UPDATE NOWAIT`, [conversationId]),
        );
        await promptly(f.runtime.transaction(f.one.id, githubCompatibility, tx => lockAuthorization(tx, 'write')));
      } finally {
        blocked.release();
      }
      const result = await pending;
      assert.equal(checks, 1);
      return result;
    };
    const read = () => drafts.read(f.one.id, actor.userId, conversationId, draftId);
    assert.equal((await whileChecking(read)).status, 'stale');

    await worker.query('BEGIN');
    await worker.query(`SELECT id FROM ${f.table('tf_conversations')} WHERE id=$1 FOR UPDATE`, [conversationId]);
    assert.equal((await promptly(read())).status, 'stale', 'a read does not wait for a running reply');
    await worker.query('ROLLBACK');

    const decision = { commandId: randomUUID(), digest, decision: 'dismiss' };
    const decide = () => drafts.decide(f.one.id, actor.userId, conversationId, draftId, decision);
    assert.equal((await whileChecking(decide)).kind, 'dismissed');
    assert.equal((await decide()).kind, 'dismissed', 'a repeated decision replays');

    const skillId = randomUUID();
    const skillRevision = 'b'.repeat(64);
    const skill = { name: 'Private steps', instructions: 'Follow the repository.', sources };
    await f.db.platform.query(
      `WITH s AS (INSERT INTO ${f.table('tf_workspace_skills')} (id,creator_id,saved_revision,active_revision,enabled) VALUES ($1,$2,$3,$3,true)),
       r AS (INSERT INTO ${f.table('tf_workspace_skill_revisions')} (skill_id,revision,definition,author_id) VALUES ($1,$3,$4,$2)),
       g AS (INSERT INTO ${f.table('tf_skill_person_grants')} (skill_id,membership_id,permission) SELECT $1,$2,unnest(ARRAY['read','use']))
       INSERT INTO ${f.table('tf_workspace_skill_reviews')} (skill_id,revision,reviewer_id) VALUES ($1,$3,$2)`,
      [skillId, actor.membershipId, skillRevision, JSON.stringify(skill)],
    );
    await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='auto' WHERE id=1`);
    const head = 'a'.repeat(40);
    await f.db.platform.query(`UPDATE ${f.table('tf_soul_head')} SET revision=$1 WHERE id=1`, [head]);
    const agent = {
      kind: 'agent',
      targetId: randomUUID(),
      input: {
        expectedSoulRevision: head,
        expectedSavedRevision: null,
        owningTeamId: null,
        definition: {
          name: 'Repository helper',
          instructions: 'Use the skill.',
          tools: [],
          skills: [{ id: skillId, revision: skillRevision }],
        },
      },
    };
    const origin = { conversationId, turnId: sent.turnId, sources: [] };
    const startCall = async sequence => {
      const callId = randomUUID();
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,$4,'agents.draft','running')`,
        [callId, conversationId, sent.turnId, sequence],
      );
      return callId;
    };
    const saved = async callId =>
      (await f.db.platform.query(`SELECT 1 FROM ${f.table('tf_chat_authoring_drafts')} WHERE id=$1`, [callId]))
        .rowCount;
    const automatic = callId =>
      autoPolicyWrite(
        authorized,
        { link: async () => '/agent' },
        { workspaceId: f.one.id, actor, callId, origin },
        bound => createAuthoringDrafts(bound).propose(f.one.id, actor, callId, origin, agent),
      );
    const proposed = await startCall(2);
    await whileChecking(() => drafts.propose(f.one.id, actor, proposed, origin, agent));
    assert.equal(await saved(proposed), 1);
    const applied = await startCall(3);
    assert.ok(await whileChecking(() => automatic(applied)));
    assert.equal(await saved(applied), 1);

    const stream = { kind: 'text', turnId: sent.turnId, generation: 1, epoch: 1 };
    const turn = (
      await f.db.platform.query(
        `UPDATE ${f.table('tf_conversation_turns')} SET streamed=jsonb_build_object('generation',generation,'epoch',attempt_epoch,'sources',$2::jsonb) WHERE id=$1 RETURNING generation,attempt_epoch`,
        [sent.turnId, JSON.stringify(sources)],
      )
    ).rows[0];
    Object.assign(stream, { generation: turn.generation, epoch: turn.attempt_epoch });
    const chats = createConversations(authorized);
    const streamed = () => chats.canReadStream(f.one.id, actor.userId, conversationId, stream);
    assert.equal(await whileChecking(streamed), true);

    const agentId = randomUUID();
    const teamId = randomUUID();
    const commandId = randomUUID();
    const soul = 'c'.repeat(40);
    const definitionRevision = 'd'.repeat(64);
    const definition = agent.input.definition;
    const seed = (query, values) => f.db.platform.query(query, values);
    await seed(`INSERT INTO ${f.table('tf_teams')} (id,name) VALUES ($1,'Readers')`, [teamId]);
    await seed(`INSERT INTO ${f.table('tf_member_teams')} (membership_id,team_id,role) VALUES ($1,$2,'manager')`, [
      actor.membershipId,
      teamId,
    ]);
    await seed(
      `INSERT INTO ${f.table('tf_agent_commands')} (id,agent_id,membership_id,user_id,request_id,input) VALUES ($1,$2,$3,$4,$1,'{}')`,
      [commandId, agentId, actor.membershipId, actor.userId],
    );
    await seed(
      `INSERT INTO ${f.table('tf_soul_revisions')} (revision,parent_revision,agent_command_id,bundle_key,bundle_sha256) VALUES ($1,$2,$3,'fixture',$4)`,
      [soul, '0'.repeat(40), commandId, digest],
    );
    await seed(`INSERT INTO ${f.table('tf_agents')} (id,enabled,owning_team_id,display_name) VALUES ($1,true,$2,$3)`, [
      agentId,
      teamId,
      definition.name,
    ]);
    await seed(`INSERT INTO ${f.table('tf_agent_definitions')} (agent_id,revision,definition) VALUES ($1,$2,$3)`, [
      agentId,
      definitionRevision,
      definition,
    ]);
    await seed(
      `INSERT INTO ${f.table('tf_agent_saved_revisions')} (agent_id,soul_revision,definition_revision,projection) VALUES ($1,$2,$3,$4)`,
      [
        agentId,
        soul,
        definitionRevision,
        {
          workspaceId: f.one.id,
          commit: soul,
          kind: 'agent',
          id: agentId,
          path: 'agent.json',
          bucket: 'fixture',
          key: 'fixture',
          sha256: definitionRevision,
        },
      ],
    );
    await seed(`UPDATE ${f.table('tf_agents')} SET saved_revision=$2 WHERE id=$1`, [agentId, soul]);
    await seed(`INSERT INTO ${f.table('tf_agent_grants')} (agent_id,team_id,permission) VALUES ($1,$2,'read')`, [
      agentId,
      teamId,
    ]);
    const agents = createSavedAgentService(authorized, async () => ({ formatVersion: 1, id: agentId, ...definition }));
    const home = () => agents.home(f.one.id, actor.userId, agentId);
    const listed = async () => (await agents.list(f.one.id, actor.userId)).agents.map(item => item.id);
    assert.equal((await whileChecking(home)).id, agentId);
    assert.deepEqual(await whileChecking(listed), [agentId]);
    const tool = await whileChecking(() =>
      withRemoteSourceCheckMemo(() =>
        createChatTools(authorized).invokeWithSources(
          { workspaceId: f.one.id, actor, callId: randomUUID(), origin, runtime: authorized },
          { tool: 'agents.list', limit: 10 },
        ),
      ),
    );
    const cited = tool.sources.map(source => JSON.stringify(source));
    assert.ok(cited.length);
    assert.equal(new Set(cited).size, cited.length, 'a retried tool read cites each source once');

    globalThis.fetch = async () => Response.json({ message: 'Not Found' }, { status: 404 });
    assert.equal(await streamed(), false, 'a stream stops showing details once GitHub access ends');
    await assert.rejects(home(), AccessDenied);
    assert.deepEqual(await listed(), []);
    for (const [sequence, write] of [
      [4, callId => drafts.propose(f.one.id, actor, callId, origin, agent)],
      [5, automatic],
    ]) {
      const callId = await startCall(sequence);
      await assert.rejects(write(callId), AccessDenied);
      assert.equal(await saved(callId), 0);
    }
    await assert.rejects(read(), AccessDenied);
  } finally {
    await worker.query('ROLLBACK').catch(() => {});
    await worker.end();
    globalThis.fetch = originalFetch;
    await f.close();
  }
});
