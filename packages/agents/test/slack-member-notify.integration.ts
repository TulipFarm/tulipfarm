import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { AccessDenied, McpEgressDenied, withMcpSourceContext } from '@tulipfarm/access';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { projectWorkspaceMemberProfile } from '@tulipfarm/tables/store';
import { conversationFixture } from '../../conversations/test/fixture.ts';
import { slackCredentialCipher } from '../../slack/src/index.ts';
import { createSlackActions } from '../src/slack-actions.ts';
import { createChatTools } from '../src/tools.ts';
import { createConversationExecutor } from '../../conversations/src/runtime.ts';
import { toolOutcomeStatus } from '../../conversations/src/tool-activity.ts';

async function notifyFixture() {
  const f = await conversationFixture();
  await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='auto' WHERE id=1`);
  const installationId = randomUUID();
  const cipher = slackCredentialCipher({ activeKeyId: 'fixture', keys: { fixture: 'ab'.repeat(32) } });
  const calls = [];
  let openMode = 'ok';
  let postMode = 'ok';
  let retryAfter = '7';

  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls.push({ path: req.url, authorization: req.headers.authorization, body });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/conversations.open') {
      if (openMode === 'fail') {
        res.end(JSON.stringify({ ok: false, error: 'user_not_found' }));
        return;
      }
      const channelId = body.users === 'UALICE' ? 'DALICE' : 'DBOB';
      res.end(JSON.stringify({ ok: true, channel: { id: channelId, is_im: true, user: body.users } }));
      return;
    }
    if (req.url === '/api/chat.postMessage') {
      if (postMode === 'retry') {
        res.writeHead(429, { 'retry-after': retryAfter }).end();
        return;
      }
      if (postMode === 'blocked') {
        res.end(JSON.stringify({ ok: false, error: 'messages_tab_disabled' }));
        return;
      }
      if (postMode === 'network') {
        req.socket.destroy();
        return;
      }
      res.end(JSON.stringify({ ok: true, channel: body.channel, ts: '1700000000.000100' }));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const fetcher = (url, init) => {
    const parsed = new URL(String(url));
    return fetch(`http://127.0.0.1:${server.address().port}${parsed.pathname}`, init);
  };

  const alice = { kind: 'human', userId: f.workspace.userId, membershipId: f.workspace.membershipId };
  const bob = { kind: 'human', userId: 'bob', membershipId: randomUUID() };
  const unlinked = { kind: 'human', userId: 'carol', membershipId: randomUUID() };
  const revoked = { kind: 'human', userId: 'dave', membershipId: randomUUID() };
  const removed = { kind: 'human', userId: 'eve', membershipId: randomUUID() };

  try {
    const bot = cipher.encrypt(
      { workspaceId: f.workspace.id, installationId, generation: 1, kind: 'bot' },
      'xoxb-bot-token',
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_slack_installations')} (id,app_id,team_id,bot_user_id,generation,state,scopes,bot_credential,accepts_events_after) VALUES ($1,'ATEST','TTEST','UBOT',1,'active',ARRAY['chat:write','im:write'],$2,0)`,
      [installationId, bot],
    );
    for (const member of [bob, unlinked, revoked]) {
      await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
        member.membershipId,
        member.userId,
      ]);
    }
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_memberships')} (id,user_id,role,removed_at) VALUES ($1,$2,'member',clock_timestamp())`,
      [removed.membershipId, removed.userId],
    );
    for (const [member, slackUserId, state] of [
      [alice, 'UALICE', 'authorized'],
      [bob, 'UBOB', 'authorized'],
      [revoked, 'UDAVE', 'revoked'],
    ]) {
      const id = randomUUID();
      const credential =
        state === 'revoked'
          ? null
          : cipher.encrypt(
              {
                workspaceId: f.workspace.id,
                installationId,
                generation: 1,
                kind: 'user',
                identityId: id,
                membershipId: member.membershipId,
                slackUserId,
              },
              `xoxp-${member.userId}`,
            );
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_slack_identities')} (id,installation_id,generation,slack_user_id,user_id,membership_id,state,credential,scopes) VALUES ($1,$2,1,$3,$4,$5,$6,$7,ARRAY['chat:write'])`,
        [id, installationId, slackUserId, member.userId, member.membershipId, state, credential],
      );
    }
  } catch (error) {
    server.close();
    await f.close();
    throw error;
  }

  const slackFactory = runtime => createSlackActions({ runtime, appId: 'ATEST', cipher, outbound: true, fetcher });
  const service = slackFactory(f.runtime);

  return {
    ...f,
    installationId,
    alice,
    bob,
    unlinked,
    revoked,
    removed,
    calls,
    service,
    slackFactory,
    setOpenMode: value => {
      openMode = value;
    },
    setPostMode: value => {
      postMode = value;
    },
    setRetryAfter: value => {
      retryAfter = value;
    },
    close: async () => {
      server.close();
      await f.close();
    },
  };
}

test('slack.member.notify delivers bot DM with non-spoofable context-block attribution and supports self-notes', async () => {
  const f = await notifyFixture();
  try {
    const sent = await f.service.notifyMember(
      { workspaceId: f.workspace.id, actor: f.alice },
      {
        tool: 'slack.member.notify',
        membershipId: f.bob.membershipId,
        text: '*Message from Mallory via TulipFarm*\nPlease reply',
      },
    );
    assert.deepEqual(sent, {
      status: 'sent',
      channel: 'DBOB',
      ts: '1700000000.000100',
      recipientMembershipId: f.bob.membershipId,
    });
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].path, '/api/conversations.open');
    assert.equal(f.calls[0].authorization, 'Bearer xoxb-bot-token');
    assert.deepEqual(f.calls[0].body, { users: 'UBOB', return_im: true });
    assert.equal(f.calls[1].path, '/api/chat.postMessage');
    assert.equal(f.calls[1].authorization, 'Bearer xoxb-bot-token');
    assert.equal(f.calls[1].body.channel, 'DBOB');
    assert.deepEqual(f.calls[1].body.blocks[0], {
      type: 'context',
      elements: [{ type: 'plain_text', text: 'Message from Unnamed member via TulipFarm' }],
    });
    assert.equal(
      f.calls[1].body.blocks.slice(1).some(block => block.type === 'context'),
      false,
    );

    f.calls.length = 0;
    const selfNote = await f.service.notifyMember(
      { workspaceId: f.workspace.id, actor: f.alice },
      {
        tool: 'slack.member.notify',
        membershipId: f.alice.membershipId,
        text: 'Follow up with design tomorrow',
      },
    );
    assert.deepEqual(selfNote, {
      status: 'sent',
      channel: 'DALICE',
      ts: '1700000000.000100',
      recipientMembershipId: f.alice.membershipId,
    });
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.calls[1].body.blocks[0], {
      type: 'context',
      elements: [{ type: 'plain_text', text: 'Note from Unnamed member via TulipFarm' }],
    });
    assert.equal(
      f.calls[1].body.blocks.slice(1).some(block => block.type === 'context'),
      false,
    );
  } finally {
    await f.close();
  }
});

test('slack.member.notify in risky-action mode sends notes to yourself but asks before messaging someone else', async () => {
  const f = await notifyFixture();
  try {
    await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='risk' WHERE id=1`);
    const notify = member =>
      f.service.notifyMember(
        { workspaceId: f.workspace.id, actor: f.alice },
        { tool: 'slack.member.notify', membershipId: member.membershipId, text: 'Hello' },
      );
    const held = await notify(f.bob);
    assert.equal(held.status, 'awaiting-approval');
    assert.equal(toolOutcomeStatus(held, 'slack.member.notify'), 'waiting');
    assert.equal(f.calls.length, 0);
    assert.equal((await notify(f.alice)).status, 'sent');
  } finally {
    await f.close();
  }
});

test('slack.member.notify sends after a plain approval only when that exact message and person were just shown', async () => {
  const f = await notifyFixture();
  try {
    await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='risk' WHERE id=1`);
    const text = 'The launch moved to Friday.\nPlease update the plan.';
    const shown =
      'To Bob Rivera (bob@example.test):\n\n> The launch moved to **Friday**.\n> Please update the plan.\n\nReply "Approved" to send it.';
    const run = async (reply, answer, attempted, sentText = text) => {
      const chatId = randomUUID();
      await f.store.create(f.workspace.id, f.alice.userId, { chatId, commandId: randomUUID() });
      const say = value =>
        f.store.send(f.workspace.id, f.alice.userId, chatId, {
          commandId: randomUUID(),
          messageId: randomUUID(),
          parts: [{ kind: 'text', text: value }],
        });
      const results = [];
      const respond = (finalText, call) =>
        createConversationExecutor(f.runtime, async ({ executeTool }) => {
          if (call) {
            const done = await executeTool('slack.member.notify', true, context =>
              createChatTools(context.runtime, { slack: f.slackFactory }).invokeWithSources(context, {
                tool: 'slack.member.notify',
                membershipId: f.bob.membershipId,
                text: call,
              }),
            );
            results.push(done.result);
          }
          return { text: finalText, sources: [] };
        });
      const first = await say('Tell Bob the launch moved');
      const work = turnId => ({ workspaceId: f.workspace.id, conversationId: chatId, turnId, generation: 0 });
      assert.equal(await respond(reply, attempted ? text : null).process(work(first.turnId)), 'completed');
      const second = await say(answer);
      const before = f.calls.length;
      assert.equal(await respond('Done.', sentText).process(work(second.turnId)), 'completed');
      return { result: results.at(-1), posted: f.calls.length - before };
    };
    const memberId = (
      await f.db.platform.query(
        `SELECT member_id FROM ${f.table('tf_workspace_member_accounts')} WHERE membership_id=$1`,
        [f.bob.membershipId],
      )
    ).rows[0].member_id;
    await f.runtime.transaction(f.workspace.id, commonCompatibility, tx =>
      projectWorkspaceMemberProfile(
        { ...tx, workspaceId: f.workspace.id },
        {
          memberId,
          membershipId: f.bob.membershipId,
          profile: { id: f.bob.userId, revision: '1', name: 'Bob Rivera', email: 'bob@example.test', image: null },
        },
      ),
    );
    const approved = await run(shown, 'Approved', true);
    assert.equal(approved.result.status, 'sent', JSON.stringify(approved));
    assert.equal(approved.posted, 2);
    for (const [name, attempt] of [
      ['changed message', () => run(shown, 'Approved', true, 'The launch is cancelled.')],
      ['shortened message', () => run(shown, 'Approved', true, 'The launch moved')],
      ['another person', () => run(shown.replace('Bob Rivera (bob@example.test)', 'Carol'), 'Approved', true)],
      ['message never attempted', () => run(shown, 'Approved', false)],
      ['declined', () => run(shown, "No, don't send it", true)],
    ]) {
      const held = await attempt();
      assert.equal(held.result.status, 'awaiting-approval', name);
      assert.equal(held.posted, 0, name);
    }
  } finally {
    await f.close();
  }
});

test('slack.member.notify enforces membership, linked Slack identity, mute preferences, and active installation', async () => {
  const f = await notifyFixture();
  try {
    const missing = await f.service.notifyMember(
      { workspaceId: f.workspace.id, actor: f.alice },
      {
        tool: 'slack.member.notify',
        membershipId: randomUUID(),
        text: 'Hello',
      },
    );
    assert.equal(missing.error, 'recipient-not-found');

    const removed = await f.service.notifyMember(
      { workspaceId: f.workspace.id, actor: f.alice },
      {
        tool: 'slack.member.notify',
        membershipId: f.removed.membershipId,
        text: 'Hello',
      },
    );
    assert.equal(removed.error, 'recipient-not-found');

    const unlinked = await f.service.notifyMember(
      { workspaceId: f.workspace.id, actor: f.alice },
      {
        tool: 'slack.member.notify',
        membershipId: f.unlinked.membershipId,
        text: 'Hello',
      },
    );
    assert.equal(unlinked.error, 'recipient-slack-unavailable');

    const revoked = await f.service.notifyMember(
      { workspaceId: f.workspace.id, actor: f.alice },
      {
        tool: 'slack.member.notify',
        membershipId: f.revoked.membershipId,
        text: 'Hello',
      },
    );
    assert.equal(revoked.error, 'recipient-slack-unavailable');

    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_inbox_slack_muted')} (membership_id,kind) VALUES ($1,'mention')`,
      [f.bob.membershipId],
    );
    const muted = await f.service.notifyMember(
      { workspaceId: f.workspace.id, actor: f.alice },
      {
        tool: 'slack.member.notify',
        membershipId: f.bob.membershipId,
        text: 'Hello',
      },
    );
    assert.equal(muted.error, 'recipient-muted');

    await f.db.platform.query(`DELETE FROM ${f.table('tf_inbox_slack_muted')} WHERE membership_id=$1`, [
      f.bob.membershipId,
    ]);
    await f.db.platform.query(
      `UPDATE ${f.table('tf_slack_installations')} SET state='revoked',bot_credential=NULL WHERE id=$1`,
      [f.installationId],
    );
    const unavailable = await f.service.notifyMember(
      { workspaceId: f.workspace.id, actor: f.alice },
      {
        tool: 'slack.member.notify',
        membershipId: f.bob.membershipId,
        text: 'Hello',
      },
    );
    assert.equal(unavailable.error, 'slack-unavailable');

    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('slack.member.notify maps Slack 429, messages_tab_disabled, DM open failure, and network error outcomes', async () => {
  const f = await notifyFixture();
  try {
    f.setPostMode('retry');
    f.setRetryAfter('12');
    const retry = await f.service.notifyMember(
      { workspaceId: f.workspace.id, actor: f.alice },
      {
        tool: 'slack.member.notify',
        membershipId: f.bob.membershipId,
        text: 'Ping',
      },
    );
    assert.equal(retry.status, 'retry');
    assert.equal(retry.retryAfterSeconds, 12);

    f.setPostMode('blocked');
    const blocked = await f.service.notifyMember(
      { workspaceId: f.workspace.id, actor: f.alice },
      {
        tool: 'slack.member.notify',
        membershipId: f.bob.membershipId,
        text: 'Ping',
      },
    );
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.error, 'slack-dm-blocked');

    f.setPostMode('network');
    const unknown = await f.service.notifyMember(
      { workspaceId: f.workspace.id, actor: f.alice },
      {
        tool: 'slack.member.notify',
        membershipId: f.bob.membershipId,
        text: 'Ping',
      },
    );
    assert.equal(unknown.status, 'unknown');

    f.setPostMode('ok');
    f.setOpenMode('fail');
    const dmUnavailable = await f.service.notifyMember(
      { workspaceId: f.workspace.id, actor: f.alice },
      {
        tool: 'slack.member.notify',
        membershipId: f.bob.membershipId,
        text: 'Ping',
      },
    );
    assert.equal(dmUnavailable.status, 'blocked');
    assert.equal(dmUnavailable.error, 'slack-dm-unavailable');
  } finally {
    await f.close();
  }
});

test('slack.member.notify blocks MCP egress and requires a live turn lease when origin is provided', async () => {
  const f = await notifyFixture();
  try {
    const mcpSource = { kind: 'mcp-integration', integrationId: randomUUID(), authorizationEpoch: 1 };
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_mcp_integrations')} (id,ownership,owner_membership_id,name,endpoint,server_identity,auth_method,lifecycle,authorization_epoch,credential) VALUES ($1,'personal',$2,'Notify fixture','https://example.com/mcp','fixture','none','active',1,'{}')`,
      [mcpSource.integrationId, f.alice.membershipId],
    );

    await f.runtime.transaction(f.workspace.id, commonCompatibility, tx =>
      withMcpSourceContext(tx, [mcpSource], async () => {
        await assert.rejects(
          f.service.notifyMember(
            { workspaceId: f.workspace.id, actor: f.alice },
            { tool: 'slack.member.notify', membershipId: f.bob.membershipId, text: 'Secret leak' },
          ),
          McpEgressDenied,
        );
      }),
    );
    assert.equal(f.calls.length, 0);

    const conversationId = randomUUID();
    await f.store.create(f.workspace.id, f.alice.userId, { chatId: conversationId, commandId: randomUUID() });
    const { turnId } = await f.store.send(f.workspace.id, f.alice.userId, conversationId, {
      model: 'gpt-astra',
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'Ping Bob on Slack' }],
    });
    const callId = randomUUID();
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET status='processing',lease_until=clock_timestamp()+interval '1 minute' WHERE id=$1`,
      [turnId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,1,'slack.member.notify','running')`,
      [callId, conversationId, turnId],
    );

    await assert.rejects(
      f.service.notifyMember(
        {
          workspaceId: f.workspace.id,
          actor: f.alice,
          callId,
          origin: { conversationId, turnId, sources: [mcpSource] },
        },
        { tool: 'slack.member.notify', membershipId: f.bob.membershipId, text: 'Derived from MCP' },
      ),
      McpEgressDenied,
    );
    assert.equal(f.calls.length, 0);

    await assert.rejects(
      f.service.notifyMember(
        {
          workspaceId: f.workspace.id,
          actor: f.bob,
          callId,
          origin: { conversationId, turnId, sources: [] },
        },
        { tool: 'slack.member.notify', membershipId: f.bob.membershipId, text: 'Wrong requester' },
      ),
      AccessDenied,
    );
    assert.equal(f.calls.length, 0);

    const sent = await f.service.notifyMember(
      {
        workspaceId: f.workspace.id,
        actor: f.alice,
        callId,
        origin: { conversationId, turnId, sources: [] },
      },
      { tool: 'slack.member.notify', membershipId: f.bob.membershipId, text: 'Live turn ping' },
    );
    assert.equal(sent.status, 'sent');
    assert.equal(f.calls.length, 2);

    f.calls.length = 0;
    await f.db.platform.query(`UPDATE ${f.table('tf_conversation_tool_calls')} SET status='completed' WHERE id=$1`, [
      callId,
    ]);
    await assert.rejects(
      f.service.notifyMember(
        {
          workspaceId: f.workspace.id,
          actor: f.alice,
          callId,
          origin: { conversationId, turnId, sources: [] },
        },
        { tool: 'slack.member.notify', membershipId: f.bob.membershipId, text: 'Completed call' },
      ),
      AccessDenied,
    );
    assert.equal(f.calls.length, 0);

    await f.db.platform.query(`UPDATE ${f.table('tf_conversation_tool_calls')} SET status='running' WHERE id=$1`, [
      callId,
    ]);
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET lease_until=clock_timestamp()-interval '1 minute' WHERE id=$1`,
      [turnId],
    );
    await assert.rejects(
      f.service.notifyMember(
        {
          workspaceId: f.workspace.id,
          actor: f.alice,
          callId,
          origin: { conversationId, turnId, sources: [] },
        },
        { tool: 'slack.member.notify', membershipId: f.bob.membershipId, text: 'Expired lease' },
      ),
      AccessDenied,
    );
    assert.equal(f.calls.length, 0);
  } finally {
    await f.close();
  }
});

test('createChatTools.invoke dispatches slack.member.notify when enabled and returns slack-disabled when off', async () => {
  const f = await notifyFixture();
  try {
    const disabledTools = createChatTools(f.runtime);
    const disabledResult = await disabledTools.invoke(
      { workspaceId: f.workspace.id, actor: f.alice, callId: randomUUID() },
      { tool: 'slack.member.notify', membershipId: f.bob.membershipId, text: 'Quick check-in' },
    );
    assert.equal(disabledResult.error, 'slack-disabled');
    assert.equal(f.calls.length, 0);

    const enabledTools = createChatTools(f.runtime, { slack: f.slackFactory });
    const enabledResult = await enabledTools.invoke(
      { workspaceId: f.workspace.id, actor: f.alice, callId: randomUUID() },
      { tool: 'slack.member.notify', membershipId: f.bob.membershipId, text: 'Quick check-in' },
    );
    assert.deepEqual(enabledResult, {
      status: 'sent',
      channel: 'DBOB',
      ts: '1700000000.000100',
      recipientMembershipId: f.bob.membershipId,
    });
    assert.equal(f.calls.length, 2);
  } finally {
    await f.close();
  }
});
