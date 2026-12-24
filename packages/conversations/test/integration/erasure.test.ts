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
import { applyCommonMigrations, inTransaction } from '@tulipfarm/workspace-storage/provisioning';
import { createFiles, ensureSystemFolder } from '../../../files/src/index.ts';
import { slackCredentialCipher } from '../../../slack/src/credentials.ts';
import { createSlackDirectMessages } from '../../../slack/src/direct-messages.ts';
import { createSlackInbox } from '../../../slack/src/inbox.ts';
import { createConversationErasure } from '../../src/erasure.ts';
import { createAttachments } from '../../src/attachments.ts';
import { createFileOutput, createProgramOutput } from '../../src/file-outputs.ts';
import { projectFileIds } from '../../src/project-file-sources.ts';
import { createConversations } from '../../src/index.ts';

const escapeLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`;
const secret = 'zebra-secret';
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

async function setup(t, before?: string) {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await loadPlatformBaseline(db.platform);
  const migrations = await workspaceTableMigrations();
  const end = before ? migrations.findIndex(item => item.name === before) : migrations.length;
  assert.ok(end > 0);
  const w = await db.create(migrations.slice(0, end));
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
    upgrade: () => inTransaction(db.platform, client => applyCommonMigrations(client, w.id, migrations)),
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

const skillFileId = (invocationId: string, path: string) => {
  const hex = hash(JSON.stringify(['skill-output-v1', invocationId, path]));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

function madeFiles(f: Awaited<ReturnType<typeof setup>>) {
  const { w } = f;
  const actor = { kind: 'human' as const, userId: w.userId, membershipId: w.membershipId };
  async function start() {
    const id = randomUUID();
    await f.store.create(w.id, w.userId, { chatId: id, commandId: randomUUID() });
    await f.store.send(w.id, w.userId, id, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'Make a file' }],
    });
    const [turn] = await f.query(`SELECT id FROM ${f.table('tf_conversation_turns')} WHERE conversation_id=$1`, [id]);
    return { id, turnId: turn.id as string };
  }
  type Chat = Awaited<ReturnType<typeof start>>;
  let sequence = 0;
  async function record(
    chat: Chat,
    tool: string,
    call: Record<string, unknown>,
    result: unknown,
    { callId = randomUUID(), at = new Date(Date.now() - 60_000), sources = [] as unknown[] } = {},
  ) {
    await f.insert('tf_conversation_tool_calls', {
      id: callId,
      conversation_id: chat.id,
      turn_id: chat.turnId,
      sequence: ++sequence,
      tool,
      status: 'completed',
      created_at: at,
    });
    await f.insert('tf_conversation_execution_steps', {
      call_id: callId,
      turn_id: chat.turnId,
      call: { tool, ...call },
      sources: [],
      output: { result, sources },
    });
  }
  async function folder(shared = false) {
    const id = randomUUID();
    await f.files.createFolder(w.id, w.userId, id, { name: `Folder ${id}`, parentId: null });
    if (shared)
      await f.insert('tf_file_grants', {
        item_id: id,
        subject_kind: 'individual',
        subject_id: randomUUID(),
        role: 'viewer',
      });
    return id;
  }
  const context = (chat: Chat) => ({
    workspaceId: w.id,
    actor,
    autonomous: false,
    origin: { turnId: chat.turnId },
  });
  async function written(chat: Chat, folderId?: string, content = chat.id) {
    const call = { tool: 'files.create' as const, name: 'Notes', format: 'md' as const, content, folderId };
    const result = await createFileOutput(f.files, context(chat), call);
    assert.ok('file' in result);
    await record(chat, 'files.create', call, result);
    return result.file.id;
  }
  async function program(
    chat: Chat,
    tool: string,
    name: string,
    call: { folderId?: string; folderName?: string } = {},
  ) {
    const callId = randomUUID();
    const bytes = Buffer.from(chat.id);
    const path = tool === 'execution.run' ? `outputs/${name}` : `browser/${hash(bytes)}/${name}`;
    const saved = await createProgramOutput(
      f.files,
      { ...context(chat), callId, inputs: [] },
      { path, bytes, folderId: call.folderId },
    );
    assert.ok('file' in saved);
    const { id } = saved.file;
    await record(
      chat,
      tool,
      tool === 'browser.act' && call.folderName ? { folderName: call.folderName } : call,
      { files: [{ id, name, ...(tool === 'execution.run' ? { path } : { size: bytes.length }) }] },
      { callId },
    );
    return id;
  }
  async function codingRun(chat: Chat, runId: string, diffFile: unknown) {
    const at = new Date(Date.now() - 60_000);
    await f.insert('tf_coding_runs', {
      id: runId,
      membership_id: w.membershipId,
      user_id: w.userId,
      conversation_id: chat.id,
      turn_id: chat.turnId,
      generation: 0,
      agent: 'codex',
      repository: 'example/repo',
      task: 'Change it',
      plan_owner_membership_id: w.membershipId,
      digest: hash(runId),
      decision: 'approved',
      decision_command_id: randomUUID(),
      decided_at: at,
      status: 'finished',
      expires_at: at,
      started_at: at,
      deadline_at: at,
      result: { status: 'completed', diffFile },
    });
  }
  async function diff(chat: Chat) {
    const runId = randomUUID();
    const saved = await createFileOutput(f.files, context(chat), {
      tool: 'files.create',
      name: `example-repo-diff-${runId.slice(0, 8)}`,
      format: 'txt',
      content: chat.id,
    });
    assert.ok('file' in saved);
    await codingRun(chat, runId, saved.file);
    return saved.file.id;
  }
  const derived = (
    id: string,
    name: string,
    content: string,
    { parentId = null, mediaType = 'text/plain' }: { parentId?: string | null; mediaType?: string } = {},
  ) => f.files.createDerived(w.id, w.userId, id, { name, parentId, mediaType }, Buffer.from(content));
  async function skill(chat: Chat, official: boolean, path?: string) {
    const callId = randomUUID();
    const id = skillFileId(callId, 'out/report.txt');
    await derived(id, 'report.txt', chat.id);
    if (!official) await f.insertUnlinked('tf_file_skill_sources', { file_id: id, invocation_id: callId, sources: [] });
    await record(
      chat,
      'skills.execute',
      {},
      { status: 'completed', files: [{ id, name: 'report.txt', path }] },
      { callId },
    );
    return id;
  }
  const generation = (chatId: string, row: Record<string, unknown> = {}) =>
    f.insertUnlinked('tf_image_generations', {
      id: randomUUID(),
      origin_kind: 'turn',
      origin_id: randomUUID(),
      conversation_id: chatId,
      call_hash: hash(randomUUID()),
      ordinal: 0,
      creator_membership_id: w.membershipId,
      state: 'saved',
      prompt: 'A tulip',
      image_model_id: 'image',
      sources: [],
      ...row,
    });
  async function image(chat: Chat, row: Record<string, unknown> = {}) {
    const id = randomUUID();
    await derived(id, 'tulip.png', chat.id);
    await generation(chat.id, { id, origin_id: chat.turnId, ...row });
    await record(
      chat,
      'images.generate',
      {},
      { images: [{ state: 'saved', file: { id, name: 'tulip.png', parentId: null } }] },
    );
    return id;
  }
  async function plan(chat: Chat) {
    const planId = randomUUID();
    const fileId = randomUUID();
    const parentId = await f.runtime.transaction(w.id, commonCompatibility, tx =>
      ensureSystemFolder(tx, actor, 'plans'),
    );
    await derived(fileId, 'Launch.pdf', `${chat.id} first`, { parentId, mediaType: 'application/pdf' });
    await f.insert('tf_agent_plans', {
      id: planId,
      conversation_id: chat.id,
      starter_user_id: w.userId,
      starter_membership_id: w.membershipId,
      source_turn_id: chat.turnId,
      title: 'Spring launch',
      budget: {},
      document_file_id: fileId,
      document_file_named_from: 'Spring launch.pdf',
    });
    await f.files.addVersion(
      w.id,
      { kind: 'file-owner' },
      fileId,
      { mediaType: 'application/pdf', content: Buffer.from(`${chat.id} second`) },
      'plan-document',
    );
    await f.files.rename(w.id, w.userId, fileId, 'Spring launch.pdf');
    for (const revision of [1, 2]) {
      await f.insert('tf_agent_plan_revisions', {
        plan_id: planId,
        revision,
        snapshot: {},
        digest: hash(`${planId} ${revision}`),
        change_kind: 'starter',
      });
      await f.insert('tf_agent_plan_documents', {
        plan_id: planId,
        revision,
        generation: 0,
        status: 'ready',
        html_object_key: randomUUID(),
        html_size: 1,
        html_digest: hash('html'),
        pdf_file_id: fileId,
        pdf_file_version: revision,
      });
    }
    return { planId, fileId };
  }
  async function sweep(chats: readonly string[], deleted: () => Promise<unknown> = async () => {}) {
    for (const chat of chats) await f.remove(chat, 31);
    await deleted();
    let total = 0;
    for (let pass = 0; pass <= chats.length / 5; pass++) total += await f.erasure.sweep(w.id);
    assert.equal(total, chats.length);
    for (let attempted = 1; attempted;) {
      const swept = await f.files.sweepDeletions(w.id);
      assert.equal(swept.failed, 0);
      attempted = swept.attempted;
    }
    const left = new Set((await f.query(`SELECT id FROM ${f.table('tf_files')}`)).map(row => row.id as string));
    const stored = [...f.objects.values()].map(body => body.toString());
    return (chat: string, fileId: string) => [left.has(fileId), stored.some(body => body.includes(chat))];
  }
  const kinds: Record<string, (chat: Chat) => Promise<string>> = {
    'files.create': chat => written(chat),
    'files.create in a folder': async chat => written(chat, await folder()),
    'files.create with unusual text': chat =>
      written(chat, undefined, `${chat.id} "quoted" \\ / <b>\n\r\t\b\f\u0001\u007f é 😀 \u2028`),
    'execution.run': chat => program(chat, 'execution.run', 'chart "é".csv'),
    'browser.act': chat => program(chat, 'browser.act', 'invoice.pdf'),
    'browser.signIn': chat => program(chat, 'browser.signIn', 'invoice.pdf'),
    'coding.run diff': diff,
    'workspace skill': chat => skill(chat, false),
    'official skill': chat => skill(chat, true, 'out/report.txt'),
    'official skill checked again later': async chat => {
      const invocationId = randomUUID();
      const id = skillFileId(invocationId, 'out/report.txt');
      await record(chat, 'skills.execute', {}, { status: 'pending', files: [] }, { callId: invocationId });
      await derived(id, 'report.txt', chat.id);
      const files = [{ id, name: 'report.txt', path: 'out/report.txt' }];
      await record(chat, 'skills.execute', { invocationId }, { status: 'completed', files });
      return id;
    },
    'images.generate': chat => image(chat),
    'plan PDF': async chat => (await plan(chat)).fileId,
  };
  const move = async (id: string, to: string | null) => {
    const { fingerprint } = await f.files.previewMove(w.id, w.userId, id, to);
    await f.files.move(w.id, w.userId, id, to, fingerprint);
  };
  const librarySource = (id: string, read: boolean) => ({
    kind: 'library-file',
    fileId: id,
    membershipId: w.membershipId,
    read: read ? { readAt: '2026-01-01T00:00:00.000Z', sha256: hash('read'), representation: 'extracted' } : null,
  });
  return {
    actor,
    start,
    record,
    folder,
    written,
    program,
    codingRun,
    derived,
    generation,
    skill,
    image,
    plan,
    sweep,
    kinds,
    move,
    librarySource,
  };
}

test('files made in a chat leave Files with it unless someone changed, shared or used them', async t => {
  const f = await setup(t);
  const { w } = f;
  const made = madeFiles(f);
  const later = await made.start();
  type Chat = typeof later;
  const uses: Record<string, [boolean, (id: string, chat: Chat) => Promise<unknown>]> = {
    untouched: [false, async () => {}],
    opened: [false, id => f.files.recordRecentUse(w.id, w.userId, id)],
    trashed: [false, id => f.files.trash(w.id, w.userId, id, true)],
    listed: [
      false,
      (id, chat) => made.record(chat, 'files.list', {}, {}, { sources: [made.librarySource(id, false)] }),
    ],
    renamed: [true, id => f.files.rename(w.id, w.userId, id, 'Mine.txt')],
    moved: [true, async id => made.move(id, await made.folder())],
    edited: [
      true,
      async id => {
        const [file] = await f.query(`SELECT media_type FROM ${f.table('tf_files')} WHERE id=$1`, [id]);
        await f.files.addVersion(
          w.id,
          { kind: 'user', userId: w.userId },
          id,
          { mediaType: file.media_type, content: Buffer.from('changed') },
          'upload',
        );
      },
    ],
    shared: [
      true,
      id =>
        f.insert('tf_file_grants', {
          item_id: id,
          subject_kind: 'individual',
          subject_id: randomUUID(),
          role: 'viewer',
        }),
    ],
    'read later in the chat': [
      true,
      (id, chat) => made.record(chat, 'files.read', {}, {}, { sources: [made.librarySource(id, true)] }),
    ],
    'picked in another chat': [
      true,
      id =>
        f.insertUnlinked('tf_conversation_parts', {
          conversation_id: later.id,
          message_id: randomUUID(),
          ordinal: 0,
          kind: 'file',
          file_id: id,
        }),
    ],
    'the source of an image in another chat': [
      true,
      id => made.generation(later.id, { sources: [{ kind: 'file', id, sha256: hash('image') }] }),
    ],
  };
  const cases: { name: string; keep: boolean; chat: string; fileId: string }[] = [];
  for (const [kind, make] of Object.entries(made.kinds))
    for (const [use, [keep, touch]] of Object.entries(uses)) {
      const chat = await made.start();
      const fileId = await make(chat);
      await touch(fileId, chat);
      cases.push({ name: `${kind}, ${use}`, keep, chat: chat.id, fileId });
    }
  const outcome = await made.sweep(cases.map(item => item.chat));
  assert.deepEqual(
    cases.map(({ name, chat, fileId }) => [name, ...outcome(chat, fileId)]),
    cases.map(({ name, keep }) => [name, keep, keep]),
  );
});

test('a made file is kept when its folder, its plan or its origin leaves any doubt', async t => {
  const f = await setup(t);
  const { w } = f;
  const made = madeFiles(f);
  const later = await made.start();
  type Chat = typeof later;
  const archived: string[] = [];
  const inProject = async (chat: Chat, archive: boolean) => {
    const project = randomUUID();
    await f.insert('tf_projects', { id: project, name: 'Launch', creator_membership_id: w.membershipId });
    await f.insert('tf_project_members', { project_id: project, membership_id: w.membershipId, role: 'manager' });
    await f.query(`UPDATE ${f.table('tf_conversations')} SET project_id=$2 WHERE id=$1`, [chat.id, project]);
    if (archive) archived.push(project);
  };
  const plan =
    (use: (made: { planId: string; fileId: string }, chat: Chat) => Promise<unknown>) => async (chat: Chat) => {
      const created = await made.plan(chat);
      await use(created, chat);
      return created.fileId;
    };
  const planGrant = (origin: string) => (created: { planId: string; fileId: string }) =>
    f.insert('tf_file_grants', {
      item_id: created.fileId,
      subject_kind: 'individual',
      subject_id: randomUUID(),
      role: 'viewer',
      origin: `plan-project:${origin || created.planId}`,
    });
  const cases: Record<string, [boolean, (chat: Chat) => Promise<string>]> = {
    'in a shared folder': [true, async chat => made.written(chat, await made.folder(true))],
    'taken out of the folder it was made in': [
      true,
      async chat => {
        const id = await made.written(chat, await made.folder());
        await made.move(id, null);
        return id;
      },
    ],
    'downloaded to a folder known only by name, then moved': [
      true,
      async chat => {
        const id = await made.program(chat, 'browser.act', 'invoice.pdf', {
          folderId: await made.folder(),
          folderName: 'Invoices',
        });
        await made.move(id, null);
        return id;
      },
    ],
    'an official skill output saved before its path was recorded': [true, chat => made.skill(chat, true)],
    'an image sent to Slack': [true, chat => made.image(chat, { slack_action_id: randomUUID() })],
    'an image no answer names': [
      true,
      async chat => {
        const id = await made.image(chat);
        await f.query(`UPDATE ${f.table('tf_conversation_execution_steps')} SET output=NULL WHERE turn_id=$1`, [
          chat.turnId,
        ]);
        return id;
      },
    ],
    'a plan PDF that was detached': [
      true,
      plan(({ planId }) =>
        f.query(`UPDATE ${f.table('tf_agent_plans')} SET document_file_detached=true WHERE id=$1`, [planId]),
      ),
    ],
    'an older PDF of a plan that has a new one': [
      true,
      plan(({ planId }) =>
        f.query(`UPDATE ${f.table('tf_agent_plans')} SET document_file_id=NULL WHERE id=$1`, [planId]),
      ),
    ],
    'a plan on a card in another chat': [
      true,
      plan(({ planId }) =>
        f.insertUnlinked('tf_conversation_parts', {
          conversation_id: later.id,
          message_id: randomUUID(),
          ordinal: 0,
          kind: 'layout',
          text: '[plan]',
          layout: { messages: [{ component: 'Embed', ref: { kind: 'plan', planId } }] },
        }),
      ),
    ],
    'a plan a tool in another chat used': [
      true,
      plan(({ planId }) => made.record(later, 'plans.read', { planId }, {})),
    ],
    'a plan given to a task': [
      true,
      plan(({ planId }) =>
        f.insertUnlinked('tf_agent_task_messages', {
          task_id: randomUUID(),
          sequence: 0,
          generation: 0,
          role: 'owner',
          text: `Continue plan ${planId}`,
          sources: [],
        }),
      ),
    ],
    'a plan in a project': [true, plan((_, chat) => inProject(chat, false))],
    'a plan in an archived project': [false, plan((_, chat) => inProject(chat, true))],
    'a plan shared by its own project only': [false, plan(planGrant(''))],
    'a plan shared by something else': [true, plan(planGrant(randomUUID()))],
    'a plan on a card in its own chat': [
      false,
      plan(({ planId }, chat) =>
        f.insertUnlinked('tf_conversation_parts', {
          conversation_id: chat.id,
          message_id: randomUUID(),
          ordinal: 0,
          kind: 'layout',
          text: '[plan]',
          layout: { messages: [{ component: 'Embed', ref: { kind: 'plan', planId } }] },
        }),
      ),
    ],
  };
  const placed: { name: string; keep: boolean; chat: string; fileId: string }[] = [];
  for (const [name, [keep, make]] of Object.entries(cases)) {
    const chat = await made.start();
    placed.push({ name, keep, chat: chat.id, fileId: await make(chat) });
  }
  const outcome = await made.sweep(
    placed.map(item => item.chat),
    () => f.query(`UPDATE ${f.table('tf_projects')} SET archived_at=now() WHERE id=ANY($1)`, [archived]),
  );
  assert.deepEqual(
    placed.map(({ name, chat, fileId }) => [name, ...outcome(chat, fileId)]),
    placed.map(({ name, keep }) => [name, keep, keep]),
  );
});

test('a file that a tool result only names is never erased with the chat', async t => {
  const f = await setup(t);
  const { w } = f;
  const made = madeFiles(f);
  const upload = async () => {
    const id = randomUUID();
    await f.files.upload(
      w.id,
      w.userId,
      id,
      { name: 'Mine.txt', parentId: null, mediaType: 'text/plain' },
      Buffer.from(id),
    );
    return id;
  };
  type Chat = Awaited<ReturnType<typeof made.start>>;
  const names: Record<string, (chat: Chat, id: string) => Promise<unknown>> = {
    'files.create': (chat, id) =>
      made.record(
        chat,
        'files.create',
        { name: 'Mine', format: 'txt', content: id },
        { file: { id, name: 'Mine.txt', parentId: null } },
      ),
    'execution.run': (chat, id) =>
      made.record(chat, 'execution.run', {}, { files: [{ id, name: 'Mine.txt', path: 'Mine.txt' }] }),
    'browser.act': (chat, id) => made.record(chat, 'browser.act', {}, { files: [{ id, name: 'Mine.txt', size: 1 }] }),
    'skills.execute': (chat, id) => made.record(chat, 'skills.execute', {}, { files: [{ id, name: 'Mine.txt' }] }),
    'images.generate': (chat, id) =>
      made.record(chat, 'images.generate', {}, { images: [{ file: { id, name: 'Mine.txt', parentId: null } }] }),
    'coding.run': (chat, id) => made.codingRun(chat, randomUUID(), { id, name: 'Mine.txt', parentId: null }),
    'files.list': (chat, id) => made.record(chat, 'files.list', {}, { files: [{ id, name: 'Mine.txt' }] }),
  };
  const cases: { name: string; chat: string; fileId: string }[] = [];
  for (const [name, use] of Object.entries(names)) {
    const chat = await made.start();
    const fileId = await upload();
    await use(chat, fileId);
    cases.push({ name, chat: chat.id, fileId });
  }
  for (const [name, make] of Object.entries(made.kinds)) {
    if (name.startsWith('plan')) continue;
    const owner = await made.start();
    const fileId = await make(owner);
    const chat = await made.start();
    const [file] = await f.query(`SELECT name,parent_id FROM ${f.table('tf_files')} WHERE id=$1`, [fileId]);
    const named = { id: fileId, name: file.name, parentId: file.parent_id, path: `outputs/${file.name}` };
    const call = { folderId: file.parent_id ?? undefined };
    for (const tool of ['files.create', 'execution.run', 'browser.act', 'skills.execute', 'images.generate'])
      await made.record(chat, tool, call, { file: named, files: [named], images: [{ file: named }] });
    await made.codingRun(chat, randomUUID(), named);
    cases.push({ name: `made in another chat by ${name}`, chat: chat.id, fileId });
  }
  const other = async (name: string) => {
    const id = skillFileId(randomUUID(), `out/${name}`);
    await made.derived(id, name, id);
    return id;
  };
  const after: Record<string, (chat: Chat) => Promise<string>> = {
    'an official skill result': async chat => {
      const id = await other('report.txt');
      await made.record(chat, 'skills.execute', {}, { files: [{ id, name: 'report.txt' }] });
      return id;
    },
    'an official skill result with a path': async chat => {
      const id = await other('report.txt');
      await made.record(chat, 'skills.execute', {}, { files: [{ id, name: 'report.txt', path: 'out/report.txt' }] });
      return id;
    },
    'a skill result fetched again from another chat': async chat => {
      const invocationId = randomUUID();
      const id = skillFileId(invocationId, 'out/report.txt');
      await made.derived(id, 'report.txt', id);
      await made.record(
        chat,
        'skills.execute',
        { invocationId },
        { files: [{ id, name: 'report.txt', path: 'out/report.txt' }] },
      );
      return id;
    },
  };
  for (const [name, make] of Object.entries(after)) {
    const chat = await made.start();
    cases.push({ name: `made after the call and named by ${name}`, chat: chat.id, fileId: await make(chat) });
  }
  await made.sweep(cases.map(item => item.chat));
  const left = new Set((await f.query(`SELECT id FROM ${f.table('tf_files')}`)).map(row => row.id));
  assert.deepEqual(
    cases.map(({ name, fileId }) => [name, left.has(fileId)]),
    cases.map(({ name }) => [name, true]),
  );
});

test('upgrading leaves the files of chats that were already erased', async t => {
  const f = await setup(t, '0186_erase_remaining_chat_data.sql');
  const made = madeFiles(f);
  const files: string[] = [];
  for (const make of Object.values(made.kinds)) {
    const chat = await made.start();
    files.push(await make(chat));
    await f.remove(chat.id, 31);
    await f.query(`SELECT ${f.table('tf_erase_conversation_files')}($1,'{}')`, [chat.id]);
    await f.query(`SELECT ${f.table('tf_erase_conversation')}($1)`, [chat.id]);
  }
  await f.upgrade();
  assert.equal(await f.erasure.sweep(f.w.id), 0);
  await f.files.sweepDeletions(f.w.id);
  const left = (await f.query(`SELECT id FROM ${f.table('tf_files')} WHERE kind='file' AND deleting_at IS NULL`)).map(
    row => row.id,
  );
  assert.deepEqual(left.sort(), files.sort());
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

async function slackSetup(f: Awaited<ReturnType<typeof setup>>) {
  const { w, insert, query, table } = f;
  const installationId = randomUUID();
  const identityId = randomUUID();
  const cipher = slackCredentialCipher({ activeKeyId: 'test', keys: { test: 'ab'.repeat(32) } });
  const owner = { workspaceId: w.id, installationId, generation: 1 };
  await insert('tf_slack_installations', {
    id: installationId,
    app_id: 'ATEST',
    team_id: 'TONE',
    bot_user_id: 'UBOT',
    generation: 1,
    state: 'active',
    scopes: '{chat:write}',
    bot_credential: cipher.encrypt({ ...owner, kind: 'bot' }, 'synthetic-bot-token'),
    accepts_events_after: 0,
  });
  await insert('tf_slack_identities', {
    id: identityId,
    installation_id: installationId,
    generation: 1,
    slack_user_id: 'UPERSON',
    user_id: w.userId,
    membership_id: w.membershipId,
    state: 'authorized',
    credential: cipher.encrypt(
      { ...owner, kind: 'user', identityId, membershipId: w.membershipId, slackUserId: 'UPERSON' },
      'synthetic-user-token',
    ),
    scopes: '{im:history}',
  });
  await query(
    `INSERT INTO ${table('tf_slack_installation_grants')} (installation_id,membership_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
    [installationId, w.membershipId],
  );
  const posts: string[] = [];
  const direct = createSlackDirectMessages({
    runtime: f.runtime,
    appId: 'ATEST',
    cipher,
    fetcher: async (url, init) => {
      posts.push(`${url} ${init?.body}`);
      return Response.json({ ok: true, channel: 'DONE', ts: '900.000001' });
    },
  });
  const inbox = createSlackInbox(f.runtime);
  const accept = (eventId: string, event: { type: string } & Record<string, unknown>) =>
    inbox.accept(owner, {
      type: 'event_callback',
      api_app_id: 'ATEST',
      team_id: 'TONE',
      event_id: eventId,
      event_time: 123,
      event,
    });
  const eventRow = async (eventId: string) =>
    (await query(`SELECT * FROM ${table('tf_slack_events')} WHERE event_id=$1`, [eventId]))[0];
  const message = (channel: string, ts: string, text: string, thread?: string) => ({
    type: 'message',
    user: 'UPERSON',
    channel,
    ts,
    text,
    ...(thread ? { thread_ts: thread } : {}),
  });
  const edit = (channel: string, ts: string, text: string, thread?: string) => ({
    type: 'message',
    subtype: 'message_changed',
    channel,
    event_ts: '800.000001',
    message: { user: 'UPERSON', ts, text, ...(thread ? { thread_ts: thread } : {}) },
  });
  const rootId = randomUUID();
  const branchId = randomUUID();
  await insert('tf_slack_channel_roots', {
    id: rootId,
    installation_id: installationId,
    generation: 1,
    channel: 'CROOM',
    root_ts: '10.000001',
  });
  await insert('tf_slack_agent_branches', {
    id: branchId,
    root_id: rootId,
    identity_id: identityId,
    dm_channel: 'DBRANCH',
  });
  async function mention(ts: string, history: string[] = []) {
    const eventId = `mention-${ts}`;
    const request = message('CROOM', ts, `${secret} <@UBOT> ${ts}`, '10.000001');
    await accept(eventId, request);
    const { id } = await eventRow(eventId);
    await insert('tf_slack_channel_invocations', { event_id: id, root_id: rootId });
    const chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: `${secret} ${ts}` }],
    });
    await insert('tf_slack_default_turns', {
      event_id: id,
      branch_id: branchId,
      conversation_id: chatId,
      turn_id: sent.turnId,
      thread_snapshot: [request],
      request_snapshot: request,
      history_event_ids: `{${history.join(',')}}`,
      context_kind: 'channel',
      state: 'sent',
      delivered_ts: `${ts}1`,
      delivered_channel: 'CROOM',
    });
    await insert('tf_slack_publications', {
      installation_id: installationId,
      generation: 1,
      channel: 'CROOM',
      message_ts: `${ts}1`,
      event_id: id,
      text: `${secret} answer`,
    });
    return { id, eventId, chatId, turnId: sent.turnId as string, request };
  }
  async function eraseMention(chatId: string) {
    await query(`UPDATE ${table('tf_conversations')} SET deleted_at=now()-interval '31 days' WHERE id=$1`, [chatId]);
    assert.equal(await f.erasure.sweep(w.id), 1);
  }
  const secretEvents = async () =>
    (
      await query(`SELECT event_id FROM ${table('tf_slack_events')} WHERE payload::text LIKE $1 ORDER BY 1`, [
        `%${secret}%`,
      ])
    ).map(row => row.event_id);
  return { accept, eventRow, message, edit, mention, eraseMention, secretEvents, direct, posts, identityId };
}

async function directChat(f: Awaited<ReturnType<typeof setup>>, slack: Awaited<ReturnType<typeof slackSetup>>) {
  await slack.accept('first', {
    ...slack.message('DONE', '1.000001', secret),
    subtype: 'file_share',
    files: [{ id: 'F1', title: `${secret}.pdf`, mimetype: 'application/pdf' }],
  });
  await slack.accept('second', slack.message('DONE', '2.000001', `${secret} second`, '1.000001'));
  await slack.accept('other', slack.message('DONE', '3.000001', `${secret} other thread`));
  await slack.direct.admitPending(f.w.id);
  await slack.accept('edited', slack.edit('DONE', '2.000001', `${secret} edited`, '1.000001'));
  const [root] = await f.query(
    `SELECT conversation_id FROM ${f.table('tf_slack_dm_roots')} WHERE channel='DONE' AND root_ts='1.000001'`,
  );
  assert.equal(await f.count('tf_slack_dm_events', root.conversation_id), 2);
  return root.conversation_id as string;
}

test('erasing a chat from a Slack direct message removes its Slack text and nothing is handled again', async t => {
  const f = await setup(t);
  const slack = await slackSetup(f);
  const chatId = await directChat(f, slack);
  const [turn] = await f.query(
    `SELECT turn_id FROM ${f.table('tf_slack_dm_events')} WHERE conversation_id=$1 ORDER BY event_id LIMIT 1`,
    [chatId],
  );
  const followUp = randomUUID();
  await f.insertUnlinked('tf_follow_ups', {
    id: followUp,
    membership_id: f.w.membershipId,
    user_id: f.w.userId,
    surface: 'slack',
    origin: 'slack-mention',
    origin_turn_id: turn.turn_id,
    slack_installation_id: randomUUID(),
    slack_generation: 1,
    slack_channel: 'DONE',
    slack_thread_ts: '1.000001',
    instruction: secret,
    due_at: new Date().toISOString(),
    status: 'fired',
    chain_root_id: followUp,
    chain_depth: 1,
    chain_started_at: new Date().toISOString(),
    sources: [{ kind: 'public-web', url: `https://example.test/${secret}` }],
  });
  await f.query(`UPDATE ${f.table('tf_conversation_turns')} SET status='cancelled' WHERE conversation_id=$1`, [chatId]);
  assert.equal((await slack.direct.due(f.w.id)).length, 2);
  await f.remove(chatId, 31);
  await slack.accept('unanswered', slack.message('DONE', '4.000001', `${secret} too late`, '1.000001'));
  await slack.direct.admitPending(f.w.id);
  assert.equal(await f.erasure.sweep(f.w.id), 1);

  assert.deepEqual(await slack.secretEvents(), ['other']);
  assert.deepEqual(
    await f.textLeft(),
    ['tf_conversation_parts', 'tf_conversations', 'tf_slack_events'],
    'only the other thread remains',
  );
  const { payload } = await slack.eventRow('second');
  assert.deepEqual(
    [payload.type, payload.user, payload.channel, payload.ts, payload.thread_ts],
    ['message', 'UPERSON', 'DONE', '2.000001', '1.000001'],
  );
  assert.deepEqual(await slack.direct.due(f.w.id), []);
  await slack.direct.admitPending(f.w.id);
  assert.deepEqual(slack.posts, []);

  const events = async () => (await f.query(`SELECT id FROM ${f.table('tf_slack_events')}`)).length;
  const total = await events();
  const again = slack.message('DONE', '1.000001', `${secret} again`);
  assert.equal((await slack.accept('first', again)).duplicate, true);
  assert.equal((await slack.accept('redelivered', again)).duplicate, true);
  assert.equal(await events(), total);

  await slack.accept('later-edit', slack.edit('DONE', '1.000001', `${secret} edited later`));
  await slack.accept('later-reply', slack.message('DONE', '5.000001', `${secret} later`, '1.000001'));
  assert.deepEqual(await slack.secretEvents(), ['other'], 'text that arrives after erasing is not kept');
  assert.ok(!(await f.textLeft()).includes('tf_slack_message_changes'));
  await slack.direct.admitPending(f.w.id);
  assert.deepEqual(
    await f.query(
      `SELECT e.event_id FROM ${f.table('tf_slack_dm_rejections')} r JOIN ${f.table('tf_slack_events')} e ON e.id=r.event_id ORDER BY 1`,
    ),
    [{ event_id: 'later-reply' }, { event_id: 'unanswered' }],
  );
});

test('erasing a chat from a Slack channel keeps text another chat still uses and never answers again', async t => {
  const f = await setup(t);
  const slack = await slackSetup(f);
  const first = await slack.mention('11.000001');
  const second = await slack.mention('12.000001', [first.id]);
  const alone = await slack.mention('13.000001');
  await slack.accept('edit-first', slack.edit('CROOM', '11.000001', `${secret} edit`, '10.000001'));
  await slack.accept('edit-alone', slack.edit('CROOM', '13.000001', `${secret} edit`, '10.000001'));
  await slack.accept('bystander', slack.message('CROOM', '14.000001', `${secret} unrelated`, '10.000001'));
  const publications = async () =>
    (
      await f.query(
        `SELECT e.event_id FROM ${f.table('tf_slack_publications')} p JOIN ${f.table('tf_slack_events')} e ON e.id=p.event_id WHERE p.text<>'' ORDER BY 1`,
      )
    ).map(row => row.event_id);
  const answerable = () =>
    f.query(
      `SELECT e.event_id FROM ${f.table('tf_slack_events')} e JOIN ${f.table('tf_slack_channel_invocations')} i ON i.event_id=e.id
       WHERE e.disposition='held' AND NOT EXISTS (SELECT 1 FROM ${f.table('tf_slack_default_turns')} d WHERE d.event_id=e.id)
         AND NOT EXISTS (SELECT 1 FROM ${f.table('tf_slack_agent_rejections')} r WHERE r.event_id=e.id)`,
    );

  await slack.eraseMention(alone.chatId);
  assert.deepEqual(await slack.secretEvents(), ['bystander', 'edit-first', first.eventId, second.eventId]);
  assert.deepEqual(await publications(), [first.eventId, second.eventId]);
  assert.deepEqual(await answerable(), []);
  assert.equal((await slack.accept(alone.eventId, alone.request)).duplicate, true);
  assert.equal((await slack.accept('redelivered', alone.request)).duplicate, true);

  await slack.eraseMention(first.chatId);
  assert.deepEqual(
    await slack.secretEvents(),
    ['bystander', 'edit-first', first.eventId, second.eventId],
    'a live chat still uses the first mention',
  );
  assert.deepEqual(await publications(), [first.eventId, second.eventId]);
  assert.deepEqual(await answerable(), []);

  await slack.eraseMention(second.chatId);
  assert.deepEqual(await slack.secretEvents(), ['bystander']);
  assert.deepEqual(await publications(), []);
  assert.deepEqual(await answerable(), []);
  assert.deepEqual(await f.textLeft(), ['tf_slack_events'], 'only a message no chat was made from remains');
});

test('erasing a chat blanks the Slack message it sent', async t => {
  const f = await setup(t);
  const slack = await slackSetup(f);
  const chat = await f.chat();
  await f.query(`UPDATE ${f.table('tf_slack_conversation_actions')} SET action=$2 WHERE id=$1`, [
    chat.calls['slack.send'],
    { tool: 'slack.message.send', destinationId: randomUUID(), text: secret },
  ]);
  await f.insertUnlinked('tf_slack_actions', {
    id: chat.calls['slack.send'],
    run_id: chat.turnId,
    user_id: f.w.userId,
    membership_id: f.w.membershipId,
    identity_id: slack.identityId,
    destination_id: randomUUID(),
    destination_version: 1,
    agent_policy_version: 1,
    installation_id: randomUUID(),
    generation: 1,
    channel: 'CROOM',
    action: { tool: 'slack.message.send', destinationId: chat.turnId, text: secret },
    digest: hash('action'),
    provider_digest: hash('provider'),
    approval_required: false,
  });
  await f.remove(chat.id, 31);
  assert.equal(await f.erasure.sweep(f.w.id), 1);
  const [action] = await f.query(`SELECT action,channel FROM ${f.table('tf_slack_actions')}`);
  assert.deepEqual(action, {
    action: { tool: 'slack.message.send', destinationId: chat.turnId, text: 'Deleted chat' },
    channel: 'CROOM',
  });
});

test('upgrading removes the Slack text of direct message chats that were already erased', async t => {
  const f = await setup(t, '0186_erase_remaining_chat_data.sql');
  const slack = await slackSetup(f);
  const chatId = await directChat(f, slack);
  const skipped = await slack.mention('11.000001');
  await f.query(`DELETE FROM ${f.table('tf_slack_default_turns')} WHERE event_id=$1`, [skipped.id]);
  await f.remove(chatId, 31);
  await f.query(`SELECT ${f.table('tf_erase_conversation')}($1)`, [chatId]);
  assert.deepEqual(await slack.secretEvents(), ['edited', 'first', skipped.eventId, 'other', 'second']);
  await f.upgrade();
  assert.deepEqual(
    await slack.secretEvents(),
    [skipped.eventId, 'other'],
    'a mention without a chat may never have been answered, so it stays',
  );
  assert.deepEqual(await slack.direct.due(f.w.id), []);
});
