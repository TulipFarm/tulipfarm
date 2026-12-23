import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied, resolveHuman } from '../../../access/src/index.ts';
import { protectedSourceClosure } from '../../../access/src/mcp-provenance.ts';
import { requireTulipFarmFileReference } from '../../../access/src/protected-source.ts';
import { planDocumentObjectPath } from '@tulipfarm/plan-documents';
import { commonCompatibility, createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import { fixture, loadPlatformBaseline } from '../../../workspace-storage/test/integration/fixture.ts';
import { workspaceTableMigrations } from '../../../workspaces/src/table-migrations.ts';
import { createFiles } from '../../../files/src/index.ts';
import { createConversationErasure } from '../../src/erasure.ts';
import { createAttachments } from '../../src/attachments.ts';
import { projectFileIds } from '../../src/project-file-sources.ts';
import { createConversations } from '../../src/index.ts';

const escapeLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`;
const secret = 'zebra-secret';
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

async function setup(t) {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await loadPlatformBaseline(db.platform);
  const w = await db.create(await workspaceTableMigrations());
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  const table = (name: string) => qualified(w.names.schema, name);
  const query = async (sql: string, values: unknown[] = []) => (await db.platform.query(sql, values)).rows;
  const insert = async (name: string, row: Record<string, unknown>) => {
    const keys = Object.keys(row);
    await query(
      `INSERT INTO ${table(name)} (${keys.join(',')}) VALUES (${keys.map((_, index) => `$${index + 1}`).join(',')})`,
      Object.values(row).map(value =>
        value !== null && typeof value === 'object' && !(value instanceof Date) ? JSON.stringify(value) : value,
      ),
    );
  };
  const insertUnlinked = async (name: string, row: Record<string, unknown>) => {
    const values = Object.values(row).map(value =>
      escapeLiteral(typeof value === 'object' ? JSON.stringify(value) : String(value)),
    );
    await db.databaseAdmin.query(
      `BEGIN;SET LOCAL session_replication_role=replica;INSERT INTO ${table(name)} (${Object.keys(row).join(',')}) VALUES (${values.join(',')});COMMIT`,
    );
  };
  const codeSession = async (chatId: string, stage: string, row: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await insertUnlinked('tf_code_sessions', {
      id,
      owner_membership_id: w.membershipId,
      origin_conversation_id: chatId,
      title: secret,
      request: secret,
      agent: 'codex',
      repository: 'example/repo',
      base_branch: 'main',
      session_branch: 'code/session',
      pull_request_url: 'https://github.com/example/repo/pull/1',
      stage,
      summary: secret,
      plan_markdown: secret,
      error_message: secret,
      updated_at: new Date(Date.now() - 2 * 86_400_000),
      ...row,
    });
    await insert('tf_code_session_steps', {
      id: randomUUID(),
      session_id: id,
      stage: 'code',
      agent: 'codex',
      outcome: 'done',
      final_message: secret,
    });
    await insert('tf_code_session_requests', {
      id: randomUUID(),
      session_id: id,
      kind: 'merge-approval',
      payload: { kind: 'merge-approval', summary: secret },
      decision_digest: hash(id),
    });
    await insert('tf_code_session_terminal_chunks', { session_id: id, stage: 'code', stream: 'prompt', chunk: secret });
    return id;
  };
  const objects = new Map<string, Buffer>();
  const bytes = {
    putIfAbsent: async (key: string, body: Uint8Array) => {
      if (!objects.has(key)) objects.set(key, Buffer.from(body));
    },
    read: async (key: string) => {
      const body = objects.get(key);
      if (!body) throw new Error('missing');
      return Buffer.from(body);
    },
    remove: async (key: string) => {
      objects.delete(key);
    },
    retireExecutionChunk: async (key: string) => {
      objects.set(key, Buffer.alloc(0));
    },
  };
  const files = createFiles(runtime, bytes);
  const attachments = createAttachments(runtime, bytes, { files });
  const store = createConversations(runtime);

  async function attach(chat: string, content: string) {
    const id = randomUUID();
    const body = Buffer.from(content);
    await attachments.reserve(w.id, w.userId, chat, id, {
      filename: `${secret}.txt`,
      mediaType: 'text/plain',
      size: body.length,
      sha256: hash(body),
    });
    await attachments.upload(w.id, w.userId, chat, id, body);
    return id;
  }

  async function chat() {
    const id = randomUUID();
    await store.create(w.id, w.userId, { chatId: id, commandId: randomUUID() });
    const plain = await attach(id, `${secret} plain`);
    const saved = await attach(id, `${secret} saved`);
    const row = await attach(id, `${secret} row`);
    await store.send(w.id, w.userId, id, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [
        { kind: 'text', text: `${secret} question` },
        ...[plain, saved, row].map(attachmentId => ({ kind: 'attachment', attachmentId })),
      ],
    });
    for (const attachmentId of [plain, saved, row]) await files.publishAttachment(w.id, w.userId, attachmentId);
    const [turn] = await query(`SELECT id FROM ${table('tf_conversation_turns')} WHERE conversation_id=$1`, [id]);
    const turnId = turn.id;
    const [source] = await query(
      `SELECT object_key,size,sha256 FROM ${table('tf_conversation_attachments')} WHERE id=$1`,
      [row],
    );
    const rowAttachment = randomUUID();
    await insertUnlinked('tf_row_attachments', {
      id: rowAttachment,
      table_id: randomUUID(),
      row_id: randomUUID(),
      object_key: source.object_key,
      chat_attachment_id: row,
      filename: 'Kept.txt',
      media_type: 'text/plain',
      size: source.size,
      sha256: source.sha256,
      creator_membership_id: w.membershipId,
    });
    const tables = {
      result: randomUUID(),
      step: randomUUID(),
      output: randomUUID(),
      action: randomUUID(),
      draft: randomUUID(),
    };
    const answer = randomUUID();
    await insert('tf_conversation_messages', {
      id: answer,
      conversation_id: id,
      sequence: 2,
      author_kind: 'assistant',
    });
    await insert('tf_conversation_parts', {
      conversation_id: id,
      message_id: answer,
      ordinal: 0,
      kind: 'text',
      text: secret,
    });
    await insert('tf_conversation_results', {
      conversation_id: id,
      turn_id: turnId,
      message_id: answer,
      sources: [
        { kind: 'public-web', url: `https://example.test/${secret}` },
        { kind: 'table', tableId: tables.result },
      ],
    });
    await insert('tf_conversation_model_sources', {
      turn_id: turnId,
      epoch: 0,
      step: 1,
      sources: [
        { kind: 'attachment', conversationId: id, attachmentId: plain },
        {
          kind: 'tulipfarm-file',
          fileId: saved,
          conversationId: id,
          membershipId: w.membershipId,
          read: { readAt: new Date().toISOString(), sha256: hash('read'), representation: 'text' },
        },
      ],
    });

    const planId = randomUUID();
    const attemptId = randomUUID();
    const document = randomUUID();
    await insert('tf_agent_plans', {
      id: planId,
      conversation_id: id,
      starter_user_id: w.userId,
      starter_membership_id: w.membershipId,
      source_turn_id: turnId,
      title: secret,
      budget: {},
    });
    await insert('tf_agent_plan_tasks', {
      id: randomUUID(),
      plan_id: planId,
      key: 'lead',
      position: 0,
      kind: 'work',
      order_mode: 'serial',
      title: secret,
      created_version: 0,
      coordinator: true,
    });
    await insert('tf_agent_plan_attempts', {
      id: attemptId,
      plan_id: planId,
      task_key: 'lead',
      generation: 0,
      coordinator: true,
      status: 'completed',
      settled_at: new Date(),
      turn_id: turnId,
      result: secret,
    });
    await insert('tf_agent_plan_revisions', {
      plan_id: planId,
      revision: 1,
      snapshot: { secret },
      digest: hash('plan'),
      change_kind: 'starter',
    });
    await insert('tf_agent_plan_documents', {
      plan_id: planId,
      revision: 1,
      generation: 0,
      status: 'ready',
      html_object_key: document,
      html_size: secret.length,
      html_digest: hash(secret),
    });
    objects.set(planDocumentObjectPath(w.id, document), Buffer.from(secret));
    await insert('tf_credit_usage', {
      id: `usage-${id}`,
      flow_id: id,
      model_id: 'model',
      activity: 'chat',
      reserved: 3,
      charged: 2,
      pricing_revision: '1',
      plan_attempt_id: attemptId,
    });

    const compaction = randomUUID();
    await insert('tf_conversation_compactions', {
      id: compaction,
      conversation_id: id,
      turn_id: turnId,
      trigger: 'manual',
      state: 'compacted',
      covered_through: 1,
      policy_revision: 0,
      trigger_percent: 80,
      target_percent: 40,
    });
    await insert('tf_conversation_working_summaries', {
      compaction_id: compaction,
      conversation_id: id,
      revision: 1,
      covered_through: 1,
      summary: { secret },
      sources: [],
      active: true,
    });
    await insert('tf_conversation_handoffs', {
      compaction_id: compaction,
      conversation_id: id,
      status: 'completed',
      text: secret,
    });

    const calls: Record<string, string> = {};
    let sequence = 0;
    for (const tool of [
      'api.request',
      'coding.run',
      'slack.send',
      'agents.draft',
      'workflows.draft',
      'google.write',
      'atlassian.write',
    ]) {
      calls[tool] = randomUUID();
      await insert('tf_conversation_tool_calls', {
        id: calls[tool],
        conversation_id: id,
        turn_id: turnId,
        sequence: ++sequence,
        tool,
        status: 'completed',
        activity: secret,
        narration: secret,
        plan_attempt_id: attemptId,
      });
      await insert('tf_conversation_execution_steps', {
        call_id: calls[tool],
        turn_id: turnId,
        call: { secret },
        sources: [{ kind: 'table', tableId: tables.step }],
        output: { secret, sources: [{ kind: 'table', tableId: tables.output }] },
        plan_attempt_id: attemptId,
      });
    }
    await insert('tf_slack_conversation_actions', {
      id: calls['slack.send'],
      conversation_id: id,
      turn_id: turnId,
      action: { text: secret },
      sources: [secret],
    });
    await insert('tf_chat_authoring_drafts', {
      id: calls['agents.draft'],
      conversation_id: id,
      turn_id: turnId,
      membership_id: w.membershipId,
      user_id: w.userId,
      proposal: { secret },
      digest: hash('draft'),
      sources: [],
    });
    const workflowId = randomUUID();
    const revision = randomUUID();
    await insert('tf_chat_authoring_drafts', {
      id: calls['workflows.draft'],
      conversation_id: id,
      turn_id: turnId,
      membership_id: w.membershipId,
      user_id: w.userId,
      proposal: { kind: 'workflow', targetId: workflowId, secret },
      digest: hash('saved draft'),
      sources: [
        { kind: 'public-web', url: `https://example.test/${secret}` },
        { kind: 'table', tableId: tables.draft },
      ],
    });
    await insert('tf_chat_authoring_decisions', {
      draft_id: calls['workflows.draft'],
      membership_id: w.membershipId,
      command_id: randomUUID(),
      input: { secret },
      outcome: { kind: 'workflow', workflowId, revision, name: secret },
    });
    for (const provider of ['google', 'atlassian']) {
      const proposal = randomUUID();
      await insertUnlinked(`tf_${provider}_proposals`, {
        id: proposal,
        membership_id: w.membershipId,
        command_id: calls[`${provider}.write`],
        operation: { kind: 'sheets.spreadsheets.create', title: secret },
        digest: hash(proposal),
        ...(provider === 'google'
          ? {
              user_id: w.userId,
              integration_id: randomUUID(),
              account_id: 'account',
              generation: 1,
              scopes: '{scope}',
              required_scopes: '{scope}',
            }
          : { source_id: randomUUID(), account_generation: 1, grants_version: 1, configuration_digest: hash('c') }),
      });
      await insert(`tf_${provider}_receipts`, { proposal_id: proposal });
      await query(`UPDATE ${table(`tf_${provider}_receipts`)} SET status='succeeded',result=$2 WHERE proposal_id=$1`, [
        proposal,
        JSON.stringify({ data: { spreadsheetId: 'sheet-1', title: secret } }),
      ]);
    }
    const action = randomUUID();
    await insertUnlinked('tf_mcp_actions', {
      id: action,
      requester: { membershipId: w.membershipId },
      origin: { kind: 'private-chat', conversationId: id, callId: action },
      integration_id: randomUUID(),
      authorization_epoch: 1,
      selection_version: 1,
      tool_name: 'write',
      tool_revision: '1',
      policy_version: 1,
      arguments: { secret },
      sources: [{ kind: 'table', tableId: tables.action }],
      digest: hash('action'),
      requires_consent: true,
    });
    await insertUnlinked('tf_mcp_receipts', {
      action_id: action,
      status: 'succeeded',
      result: { secret },
      sources: [{ kind: 'public-web', url: `https://example.test/${secret}` }],
    });
    await insertUnlinked('tf_mcp_reconciliations', {
      id: randomUUID(),
      action_id: action,
      membership_id: w.membershipId,
      observation: 'completed',
      administrative: false,
      notes: secret,
    });
    await insert('tf_secret_requests', {
      id: randomUUID(),
      membership_id: w.membershipId,
      origin: { kind: 'chat', conversationId: id },
      purpose: secret,
      fields: [{ label: secret }],
      destinations: [secret],
      status: 'declined',
      decline_reason: secret,
      expires_at: new Date(),
      settled_at: new Date(),
    });
    await insertUnlinked('tf_skill_invocations', {
      id: randomUUID(),
      membership_id: w.membershipId,
      skill_id: randomUUID(),
      revision: hash('skill'),
      request: { secret },
      sources: [],
      scope: { kind: 'conversation', id },
      result: { secret },
    });
    await insert('tf_api_calls', {
      id: calls['api.request'],
      membership_id: w.membershipId,
      origin_kind: 'chat',
      conversation_id: id,
      turn_id: turnId,
      generation: 0,
      method: 'GET',
      redacted_url: `https://api.example.test/search?q=${secret}`,
      host: 'api.example.test',
      request: { secret },
      purpose: secret,
      timeout_ms: 1000,
      status: 'sending',
      deadline_at: new Date(),
    });
    await query(
      `UPDATE ${table('tf_api_calls')} SET status='sent',response_status=200,completed_at=now() WHERE id=$1`,
      [calls['api.request']],
    );
    await insert('tf_coding_runs', {
      id: calls['coding.run'],
      membership_id: w.membershipId,
      user_id: w.userId,
      conversation_id: id,
      turn_id: turnId,
      generation: 0,
      agent: 'codex',
      repository: 'example/repo',
      task: secret,
      plan_owner_membership_id: w.membershipId,
      digest: hash('run'),
      decision: 'approved',
      decision_command_id: randomUUID(),
      decided_at: new Date(),
      status: 'finished',
      expires_at: new Date(),
      started_at: new Date(),
      deadline_at: new Date(),
      result: { status: 'completed', message: secret },
      pull_request: true,
      pr_title: secret,
    });
    const session = await codeSession(id, 'awaiting-merge-approval');
    const batch = randomUUID();
    await insertUnlinked('tf_github_batches', {
      id: batch,
      membership_id: w.membershipId,
      command_id: randomUUID(),
      account_id: randomUUID(),
      conversation_id: id,
      snapshot: { secret },
      digest: hash('batch'),
      expires_at: new Date(),
    });
    await insert('tf_github_action_receipts', {
      batch_id: batch,
      ordinal: 0,
      status: 'succeeded',
      result: { secret },
      reconciliation: { secret },
    });
    await insertUnlinked('tf_image_generations', {
      id: randomUUID(),
      origin_kind: 'turn',
      origin_id: turnId,
      conversation_id: id,
      call_hash: hash('image'),
      ordinal: 0,
      creator_membership_id: w.membershipId,
      state: 'saved',
      prompt: secret,
      image_model_id: 'image',
      sources: [{ kind: 'attachment', conversationId: id, attachmentId: plain }],
      usage_id: `usage-${id}`,
    });
    await insert('tf_table_blocked_reports', {
      id: randomUUID(),
      conversation_id: id,
      turn_id: turnId,
      membership_id: w.membershipId,
      user_id: w.userId,
      input_digest: hash('report'),
      report: { secret },
      sources: [],
    });
    await insert('tf_action_review_receipts', {
      call_id: randomUUID(),
      conversation_id: id,
      turn_id: turnId,
      action: 'create-row',
      revision: 0,
      result: { secret },
      input_digest: hash('review'),
    });
    const followUp = randomUUID();
    await insert('tf_follow_ups', {
      id: followUp,
      membership_id: w.membershipId,
      user_id: w.userId,
      surface: 'chat',
      origin: 'chat',
      conversation_id: id,
      origin_turn_id: turnId,
      instruction: secret,
      due_at: new Date(),
      timezone: 'UTC',
      status: 'cancelled',
      chain_root_id: followUp,
      chain_depth: 1,
      chain_started_at: new Date(),
      browser_reminder: secret,
      sources: [secret],
    });

    const area = randomUUID();
    const object = randomUUID();
    await insert('tf_execution_areas', {
      id: area,
      conversation_id: id,
      profile: { id: 'default', resources: { kind: 'shared' } },
      policy_revision: hash('p'),
      scope_revision: hash('s'),
      base_revision: hash('b'),
    });
    await insert('tf_execution_objects', {
      id: object,
      area_id: area,
      generation: 1,
      state: 'ready',
      size: secret.length,
      sha256: hash(secret),
      sources: [],
      expires_at: new Date(),
    });
    objects.set(`execution/v1/${w.id}/${area}/${object}/0`, Buffer.from(secret));
    await query(
      `UPDATE ${table('tf_conversation_turns')} SET status='completed',response_message_id=$2,plan_id=$3,project_context=$4,streamed=$4,lease_until=NULL WHERE id=$1`,
      [turnId, answer, planId, JSON.stringify({ secret })],
    );
    await query(`UPDATE ${table('tf_conversations')} SET title=$2 WHERE id=$1`, [id, secret]);
    return {
      session,
      id,
      turnId,
      saved,
      rowAttachment,
      rowDigest: source.sha256,
      calls,
      batch,
      plain,
      tables,
      workflowId,
      revision,
    };
  }
  async function sentFile() {
    const id = randomUUID();
    await store.create(w.id, w.userId, { chatId: id, commandId: randomUUID() });
    const fileId = await attach(id, `${secret} ${id}`);
    await store.send(w.id, w.userId, id, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'attachment', attachmentId: fileId }],
    });
    await files.publishAttachment(w.id, w.userId, fileId);
    return { id, fileId };
  }

  async function remove(id: string, days: number) {
    await store.remove(w.id, w.userId, id, { commandId: randomUUID() });
    await query(`UPDATE ${table('tf_conversations')} SET deleted_at=now()-make_interval(hours=>$2) WHERE id=$1`, [
      id,
      days * 24,
    ]);
  }
  async function textLeft() {
    const found: string[] = [];
    for (const { relname } of await query(
      `SELECT relname FROM pg_class WHERE relnamespace=$1::regnamespace AND relkind='r' ORDER BY 1`,
      [w.names.schema],
    ))
      if ((await query(`SELECT 1 FROM ${table(relname)} r WHERE r::text LIKE $1 LIMIT 1`, [`%${secret}%`])).length)
        found.push(relname);
    return found;
  }
  const count = async (name: string, id: string) =>
    (await query(`SELECT count(*)::int AS count FROM ${table(name)} WHERE conversation_id=$1`, [id]))[0].count;
  const snapshot = async () =>
    JSON.stringify([
      await Promise.all(
        [
          'tf_conversations',
          'tf_conversation_messages',
          'tf_conversation_parts',
          'tf_conversation_attachments',
          'tf_api_calls',
        ].map(name => query(`SELECT r::text FROM ${table(name)} r ORDER BY 1`)),
      ),
      [...objects.keys()].sort(),
    ]);
  return {
    db,
    w,
    runtime,
    table,
    query,
    objects,
    bytes,
    files,
    store,
    chat,
    codeSession,
    insert,
    insertUnlinked,
    sentFile,
    remove,
    textLeft,
    count,
    snapshot,
    erasure: createConversationErasure(runtime, bytes),
  };
}

test('a chat deleted over 30 days ago loses its content and keeps only records and used files', async t => {
  const f = await setup(t);
  const chat = await f.chat();
  await f.remove(chat.id, 31);
  assert.equal(await f.erasure.sweep(f.w.id), 1);

  for (const name of [
    'tf_conversation_messages',
    'tf_conversation_parts',
    'tf_conversation_attachments',
    'tf_conversation_compactions',
    'tf_conversation_working_summaries',
    'tf_conversation_commands',
    'tf_agent_plans',
    'tf_execution_areas',
  ])
    assert.equal(await f.count(name, chat.id), 0, name);
  assert.deepEqual(await f.files.sweepDeletions(f.w.id), { attempted: 2, failed: 0 });
  assert.deepEqual(await f.query(`SELECT id FROM ${f.table('tf_files')}`), [{ id: chat.saved }]);
  assert.deepEqual(await f.textLeft(), ['tf_files'], 'only the used file keeps its own name');

  const [shell] = await f.query(`SELECT * FROM ${f.table('tf_conversations')} WHERE id=$1`, [chat.id]);
  assert.equal(shell.owner_membership_id, f.w.membershipId);
  assert.equal(shell.title, 'Deleted chat');
  assert.ok(shell.erased_at);

  const [call] = await f.query(`SELECT * FROM ${f.table('tf_api_calls')} WHERE id=$1`, [chat.calls['api.request']]);
  assert.deepEqual(
    [call.status, call.method, call.redacted_url, call.response_status, call.purpose, call.request],
    ['sent', 'GET', 'https://api.example.test/search', 200, null, null],
  );
  const [run] = await f.query(`SELECT * FROM ${f.table('tf_coding_runs')} WHERE id=$1`, [chat.calls['coding.run']]);
  assert.deepEqual([run.repository, run.status, run.decision], ['example/repo', 'finished', 'approved']);
  const [session] = await f.query(`SELECT * FROM ${f.table('tf_code_sessions')} WHERE id=$1`, [chat.session]);
  assert.deepEqual(
    [session.repository, session.session_branch, session.pull_request_url, session.stage, session.title],
    ['example/repo', 'code/session', 'https://github.com/example/repo/pull/1', 'stopped', 'Deleted chat'],
  );
  const [receipt] = await f.query(`SELECT * FROM ${f.table('tf_github_action_receipts')} WHERE batch_id=$1`, [
    chat.batch,
  ]);
  assert.equal(receipt.status, 'succeeded');
  assert.equal(await f.count('tf_slack_conversation_actions', chat.id), 1);
  const [usage] = await f.query(`SELECT * FROM ${f.table('tf_credit_usage')} WHERE flow_id=$1`, [chat.id]);
  assert.equal(Number(usage.charged), 2);

  const [created] = await f.query(
    `SELECT p.operation,r.status,r.result FROM ${f.table('tf_google_proposals')} p JOIN ${f.table('tf_google_receipts')} r ON r.proposal_id=p.id`,
  );
  assert.deepEqual(created, {
    operation: { kind: 'sheets.spreadsheets.create', erased: true },
    status: 'succeeded',
    result: { data: { spreadsheetId: 'sheet-1' } },
  });

  const file = await f.files.download(f.w.id, f.w.userId, chat.saved);
  assert.equal(Buffer.from(file.bytes).toString(), `${secret} saved`);
  const [row] = await f.query(`SELECT * FROM ${f.table('tf_row_attachments')} WHERE id=$1`, [chat.rowAttachment]);
  assert.equal(row.chat_attachment_id, null);
  assert.equal(hash(f.objects.get(`${f.w.id}/${row.object_key}`)!), chat.rowDigest);
  assert.equal(
    [...f.objects.values()].filter(body => body.length).length,
    2,
    'only the saved file and the row file remain',
  );

  await f.files.trash(f.w.id, f.w.userId, chat.saved, true);
  await f.files.deleteForever(f.w.id, f.w.userId, chat.saved);
  assert.equal(
    [...f.objects.values()].filter(body => body.length).length,
    1,
    'the saved file can still be deleted later',
  );
});

test('a sent file leaves Files with its chat unless someone used it elsewhere', async t => {
  const f = await setup(t);
  const { w } = f;
  const later = randomUUID();
  await f.store.create(w.id, w.userId, { chatId: later, commandId: randomUUID() });
  const generated = async (type: string, value: (id: string) => unknown, id: string) => {
    const name = `g_${randomUUID().replaceAll('-', '')}`;
    await f.db.databaseAdmin.query(
      `CREATE TABLE ${f.table(name)} (id uuid PRIMARY KEY,token uuid NOT NULL,f_file ${type},f_other uuid[])`,
    );
    await f.db.databaseAdmin.query(`INSERT INTO ${f.table(name)} VALUES ($1,$1,$2,NULL)`, [randomUUID(), value(id)]);
    await f.db.databaseAdmin.query(`ALTER TABLE ${f.table(name)} OWNER TO ${w.names.customOwner}`);
    await f.insertUnlinked('tf_table_generations', {
      id: randomUUID(),
      table_id: randomUUID(),
      revision: 'r1',
      definition: { formatVersion: 2 },
      physical_table: name,
      state: 'active',
    });
  };
  const history = (id: string, until: string) =>
    f.insertUnlinked('tf_table_row_history_data', {
      id: randomUUID(),
      table_id: randomUUID(),
      row_id: randomUUID(),
      generation_id: randomUUID(),
      token: randomUUID(),
      actor: {},
      operation: 'delete',
      field_ids: '{}',
      before_values: { field: { kind: 'file', fileIds: [id] } },
      recoverable_until: until,
    });
  const task = (id: string) =>
    f.insertUnlinked('tf_agent_task_messages', {
      task_id: randomUUID(),
      sequence: 0,
      generation: 0,
      role: 'owner',
      text: 'Read this',
      sources: [{ kind: 'file', fileId: id }],
    });
  const project = async (id: string, removed: boolean) => {
    const projectId = randomUUID();
    const { knowledgeId, revisionId } = projectFileIds(projectId, id, randomUUID());
    await f.insertUnlinked('tf_project_knowledge', {
      id: knowledgeId,
      project_id: projectId,
      title: 'Notes',
      current_revision: revisionId,
      ...(removed ? { removed_at: '2026-01-01' } : {}),
    });
  };
  const read = { readAt: '2026-01-01T00:00:00.000Z', sha256: hash('read'), representation: 'extracted' };
  const librarySource = (id: string, receipt: typeof read | null) => [
    { kind: 'library-file', fileId: id, membershipId: w.membershipId, read: receipt },
  ];
  const modelSources = (id: string, receipt: typeof read | null) =>
    f.insertUnlinked('tf_conversation_model_sources', {
      turn_id: randomUUID(),
      epoch: 0,
      step: 0,
      sources: librarySource(id, receipt),
    });
  const toolResult = (id: string, receipt: typeof read | null) =>
    f.insertUnlinked('tf_conversation_execution_steps', {
      call_id: randomUUID(),
      turn_id: randomUUID(),
      call: {},
      sources: [],
      output: { result: { items: [{ fileId: id }] }, sources: librarySource(id, receipt) },
    });
  const card = (id: string, chatId: string) =>
    f.insertUnlinked('tf_conversation_parts', {
      conversation_id: chatId,
      message_id: randomUUID(),
      ordinal: 0,
      kind: 'layout',
      text: '[workspace-file]',
      layout: {
        protocol: 'a2ui/1.0',
        placement: 'chat',
        messages: [
          { updateComponents: { components: [{ component: 'Embed', ref: { kind: 'workspace-file', fileId: id } }] } },
        ],
      },
    });
  const knowledgeDraft = (id: string, chatId: string) =>
    f.insertUnlinked('tf_chat_authoring_drafts', {
      id: randomUUID(),
      conversation_id: chatId,
      turn_id: randomUUID(),
      membership_id: w.membershipId,
      user_id: w.userId,
      proposal: {
        kind: 'knowledge',
        input: { operation: 'add', title: 'Notes', content: { kind: 'file', fileId: id, fileName: 'Notes.txt' } },
      },
      digest: hash(id),
      sources: [],
    });
  const tableChange = async (id: string, created: string, expires: string) => {
    const proposal = randomUUID();
    await f.insertUnlinked('tf_table_proposals', {
      id: proposal,
      membership_id: w.membershipId,
      user_id: w.userId,
      input_digest: hash('input'),
      digest: hash('digest'),
      manifest: {},
      created_at: created,
      expires_at: expires,
    });
    await f.insertUnlinked('tf_table_proposal_effects', {
      proposal_id: proposal,
      table_id: randomUUID(),
      ordinal: 0,
      effect: { kind: 'create', after: { values: { field: { kind: 'file', fileIds: [id] } } } },
    });
  };
  const changedAt = (id: string, value: string) =>
    f.db.databaseAdmin.query(
      `BEGIN;SET LOCAL session_replication_role=replica;UPDATE ${f.table('tf_files')} SET modified_at=${value} WHERE id='${id}';COMMIT`,
    );
  const erased: Record<string, (id: string, chatId: string) => Promise<unknown>> = {
    untouched: async () => {},
    opened: id => f.files.recordRecentUse(w.id, w.userId, id),
    'listed a moment after it was made': id => changedAt(id, `created_at + interval '40 microseconds'`),
    'listed before change times were kept': id => changedAt(id, 'NULL'),
    trashed: id => f.files.trash(w.id, w.userId, id, true),
    'in a row that can no longer be restored': id => history(id, '2026-01-01'),
    'taken out of a project': id => project(id, true),
    'only listed in another chat': id => modelSources(id, null),
    'only listed by a tool in another chat': id => toolResult(id, null),
    'on a card in its own chat': card,
    'in an unsaved draft of its own chat': knowledgeDraft,
    'in a table change that expired': id => tableChange(id, '2026-01-01T00:00Z', '2026-01-01T00:10Z'),
  };
  const kept: Record<string, (id: string, chatId: string) => Promise<unknown>> = {
    renamed: id => f.files.rename(w.id, w.userId, id, 'Plan.txt'),
    'renamed before change times were kept': async id => {
      await f.files.rename(w.id, w.userId, id, 'Plan.txt');
      await changedAt(id, 'NULL');
    },
    'renamed and renamed back': async id => {
      await f.files.rename(w.id, w.userId, id, 'Plan.txt');
      await f.files.rename(w.id, w.userId, id, `${secret}.txt`);
      await changedAt(id, `created_at + interval '1 minute'`);
    },
    moved: async id => {
      const folder = randomUUID();
      await f.files.createFolder(w.id, w.userId, folder, { name: 'Plans', parentId: null });
      const { fingerprint } = await f.files.previewMove(w.id, w.userId, id, folder);
      await f.files.move(w.id, w.userId, id, folder, fingerprint);
    },
    shared: id =>
      f.insert('tf_file_grants', { item_id: id, subject_kind: 'individual', subject_id: randomUUID(), role: 'viewer' }),
    edited: id =>
      f.files.addVersion(
        w.id,
        { kind: 'user', userId: w.userId },
        id,
        {
          mediaType: 'text/plain',
          content: Buffer.from('second version'),
        },
        'upload',
      ),
    'picked in another chat': id =>
      f.insertUnlinked('tf_conversation_parts', {
        conversation_id: later,
        message_id: randomUUID(),
        ordinal: 0,
        kind: 'file',
        file_id: id,
      }),
    'read in another chat': id => modelSources(id, read),
    'read by a tool in another chat': id => toolResult(id, read),
    'on a card in another chat': id => card(id, later),
    'in an unsaved draft of another chat': id => knowledgeDraft(id, later),
    'in a table change waiting for approval': id => tableChange(id, '2099-01-01T00:00Z', '2099-01-01T00:10Z'),
    'a source of a skill': id =>
      f.insertUnlinked('tf_workspace_skill_revisions', {
        skill_id: randomUUID(),
        revision: hash(id),
        definition: { name: 'Notes', sources: librarySource(id, read) },
        author_id: w.membershipId,
      }),
    'chosen for a package': id =>
      f.insertUnlinked('tf_system_package_installations', {
        id: randomUUID(),
        membership_id: w.membershipId,
        user_id: w.userId,
        request_id: randomUUID(),
        package_digest: hash('package'),
        input_digest: hash('input'),
        package: {},
        bindings: { logo: { kind: 'file', id } },
        identities: {},
        nodes: [],
      }),
    'given to a task': task,
    'added to Knowledge': id =>
      f.insertUnlinked('tf_knowledge_revisions', {
        id: randomUUID(),
        document_id: randomUUID(),
        source_revision: 'r1',
        title: 'Notes',
        original: { kind: 'file', fileId: id },
        original_bytes: 1,
        parser_profile: {},
        sources: [],
        fingerprint: hash(id),
      }),
    'added to a project': id => project(id, false),
    'in a social post': id =>
      f.insertUnlinked('tf_social_revisions', {
        post_id: randomUUID(),
        number: 1,
        content_digest: hash(id),
        payload: { variants: [{ media: [{ fileId: id }] }] },
        sources: [],
        mcp_derived: false,
        private_task_derived: false,
        expires_at: '2030-01-01',
      }),
    'in a table column for one file': id => generated('uuid', value => value, id),
    'in a table column for many files': id => generated('uuid[]', value => [randomUUID(), value], id),
    'in a deleted row that can be restored': id => history(id, '2099-01-01'),
  };
  const cases: { name: string; keep: boolean; id: string; fileId: string }[] = [];
  for (const [keep, uses] of [
    [false, erased],
    [true, kept],
  ] as const)
    for (const [name, use] of Object.entries(uses)) {
      const sent = await f.sentFile();
      await use(sent.fileId, sent.id);
      await f.remove(sent.id, 31);
      cases.push({ name, keep, ...sent });
    }
  let total = 0;
  for (let pass = 0; pass <= cases.length / 5; pass++) total += await f.erasure.sweep(w.id);
  assert.equal(total, cases.length);
  for (let attempted = 1; attempted;) {
    const swept = await f.files.sweepDeletions(w.id);
    assert.equal(swept.failed, 0);
    attempted = swept.attempted;
  }

  const left = new Set((await f.query(`SELECT id FROM ${f.table('tf_files')}`)).map(row => row.id));
  const stored = [...f.objects.values()].map(body => body.toString());
  assert.deepEqual(
    cases.map(({ name, id, fileId }) => [name, left.has(fileId), stored.includes(`${secret} ${id}`)]),
    cases.map(({ name, keep }) => [name, keep, keep]),
  );
});

test('a code session keeps its outcome, and one on a table row keeps its text', async t => {
  const f = await setup(t);
  const chat = await f.sentFile();
  const merged = await f.codeSession(chat.id, 'merged');
  const failed = await f.codeSession(chat.id, 'failed');
  const onRow = await f.codeSession(chat.id, 'awaiting-merge-approval', {
    table_id: randomUUID(),
    row_id: randomUUID(),
  });
  const read = async (id: string) => ({
    session: (await f.query(`SELECT * FROM ${f.table('tf_code_sessions')} WHERE id=$1`, [id]))[0],
    details: await Promise.all(
      ['tf_code_session_steps', 'tf_code_session_requests', 'tf_code_session_terminal_chunks'].map(name =>
        f.query(`SELECT * FROM ${f.table(name)} WHERE session_id=$1`, [id]),
      ),
    ),
  });
  const before = await read(onRow);
  await f.remove(chat.id, 31);
  assert.equal(await f.erasure.sweep(f.w.id), 1);

  assert.deepEqual(await read(onRow), before);
  for (const [id, stage] of [
    [merged, 'merged'],
    [failed, 'failed'],
  ] as const) {
    const { session, details } = await read(id);
    assert.deepEqual([session.stage, session.title, session.summary], [stage, 'Deleted chat', null]);
    assert.deepEqual(details, [[], [], []]);
  }
});

test('a chat waits while its code session is still working', async t => {
  const f = await setup(t);
  const chat = await f.sentFile();
  const session = await f.codeSession(chat.id, 'code', { updated_at: new Date(Date.now() - 8 * 3_600_000) });
  const title = async () =>
    (await f.query(`SELECT title FROM ${f.table('tf_code_sessions')} WHERE id=$1`, [session]))[0].title;
  await f.remove(chat.id, 31);
  assert.equal(await f.erasure.sweep(f.w.id), 0);
  assert.equal(await title(), secret);

  await f.query(`UPDATE ${f.table('tf_code_sessions')} SET updated_at=now()-interval '25 hours' WHERE id=$1`, [
    session,
  ]);
  const answered = (hours: number) =>
    f.query(
      `UPDATE ${f.table('tf_code_session_requests')} SET answered_at=now()-make_interval(hours => $2) WHERE session_id=$1`,
      [session, hours],
    );
  await answered(8);
  assert.equal(await f.erasure.sweep(f.w.id), 0, 'an answer sets the session working again');
  assert.equal(await title(), secret);

  await answered(25);
  assert.equal(await f.erasure.sweep(f.w.id), 1);
  assert.equal(await title(), 'Deleted chat');
});

test('live chats and chats deleted under 30 days ago are untouched', async t => {
  const f = await setup(t);
  const live = await f.chat();
  const recent = await f.chat();
  await f.remove(recent.id, 29);
  const before = await f.snapshot();
  assert.equal(await f.erasure.sweep(f.w.id), 0);
  for (const chat of [live, recent])
    await f.runtime.transaction(f.w.id, { minimum: 1, maximum: 100_000 }, async tx => {
      assert.equal(
        (await tx.client.query(`SELECT ${f.table('tf_erase_conversation')}($1) AS erased`, [chat.id])).rows[0].erased,
        false,
      );
      assert.equal(
        (await tx.client.query(`SELECT ${f.table('tf_erase_conversation_files')}($1,'{}') AS files`, [chat.id])).rows[0]
          .files,
        null,
      );
    });
  assert.equal(await f.snapshot(), before);
});

test('erasing resumes after storage fails at any step, and one stuck chat does not hold up others', async t => {
  const f = await setup(t);
  const chat = await f.chat();
  await f.remove(chat.id, 40);
  for (const step of ['read', 'putIfAbsent', 'remove', 'retireExecutionChunk'] as const) {
    const failing = createConversationErasure(f.runtime, {
      ...f.bytes,
      [step]: async () => {
        throw new Error('storage unavailable');
      },
    });
    assert.equal(await failing.sweep(f.w.id), 0, step);
    assert.equal(await f.count('tf_conversation_messages', chat.id), 2, step);
  }
  const lost = await f.chat();
  await f.remove(lost.id, 50);
  const [source] = await f.query(`SELECT object_key FROM ${f.table('tf_row_attachments')} WHERE id=$1`, [
    lost.rowAttachment,
  ]);
  f.objects.delete(`${f.w.id}/${source.object_key}`);
  await f.erasure.sweep(f.w.id);
  await f.erasure.sweep(f.w.id);
  assert.equal(await f.count('tf_conversation_messages', chat.id), 0);
  assert.equal(await f.count('tf_conversation_messages', lost.id), 2, 'a file that cannot be copied is never dropped');
  assert.equal(await f.erasure.sweep(f.w.id), 0);
});

test('two replicas can erase the same chat', async t => {
  const f = await setup(t);
  const chat = await f.chat();
  await f.remove(chat.id, 31);
  await Promise.all([f.erasure.sweep(f.w.id), createConversationErasure(f.runtime, f.bytes).sweep(f.w.id)]);
  assert.equal(await f.count('tf_conversation_messages', chat.id), 0);
  await f.files.sweepDeletions(f.w.id);
  assert.deepEqual(await f.textLeft(), ['tf_files']);
  const [row] = await f.query(`SELECT object_key FROM ${f.table('tf_row_attachments')} WHERE id=$1`, [
    chat.rowAttachment,
  ]);
  assert.ok(f.objects.get(`${f.w.id}/${row.object_key}`));
});

test('who may see things made from an erased chat does not change', async t => {
  const f = await setup(t);
  const chat = await f.chat();
  const later = randomUUID();
  await f.store.create(f.w.id, f.w.userId, { chatId: later, commandId: randomUUID() });
  const sources = () =>
    f.runtime.transaction(f.w.id, commonCompatibility, async tx => {
      const [closure, workflow] = await Promise.all([
        protectedSourceClosure(tx, [{ kind: 'private-conversation', conversationId: chat.id }]),
        protectedSourceClosure(tx, [
          { kind: 'workflow-definition', workflowId: chat.workflowId, revision: chat.revision },
        ]),
      ]);
      return [closure, workflow].map(list =>
        list
          .filter(source => source.kind !== 'public-web')
          .map(source => JSON.stringify(source))
          .sort(),
      );
    });
  const before = await sources();
  for (const tableId of Object.values(chat.tables))
    assert.ok(
      before.flat().some(source => source.includes(tableId)),
      'every seeded source counts before erasing',
    );
  await f.remove(chat.id, 31);
  assert.equal(await f.erasure.sweep(f.w.id), 1);
  assert.deepEqual(await sources(), before);

  const reference = { kind: 'tulipfarm-file' as const, fileId: chat.saved, conversationId: chat.id };
  const check = (membershipId: string, conversationId: string) =>
    f.runtime.transaction(f.w.id, commonCompatibility, async tx => {
      const actor = await resolveHuman(tx, f.w.userId);
      const opened: string[] = [];
      await requireTulipFarmFileReference(
        Object.assign(tx, {
          requireTulipFarmFile: async (_: unknown, file: { fileId: string }) => void opened.push(file.fileId),
        }),
        { ...actor, membershipId },
        { ...reference, membershipId, conversationId },
      );
      return opened;
    });
  assert.deepEqual(await check(f.w.membershipId, chat.id), [chat.saved], 'the file itself is still checked');
  await assert.rejects(check(randomUUID(), chat.id), AccessDenied);
  await assert.rejects(check(f.w.membershipId, later), AccessDenied);
});
