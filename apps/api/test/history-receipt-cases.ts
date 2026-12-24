import { randomUUID } from 'node:crypto';
import { escapeIdentifier, type Client } from 'pg';

type Fields = Record<string, unknown>;
export type ReceiptCase = { id: string; name: string; tool: string; expected: Fields; saved: Fields };

export const sitesDomain = 'apps.example.test';

export async function seedReceipts(
  client: Client,
  table: (name: string) => string,
  { chat, turn, member }: { chat: string; turn: string; member: { id: string; mid: string } },
) {
  const day = (hours: number) => new Date(Date.now() + hours * 3_600_000);
  const digest = 'a'.repeat(64);
  const revision = 'b'.repeat(40);
  const owner = { membership_id: member.mid, user_id: member.id };
  const place = { conversation_id: chat, turn_id: turn };
  const seed = async (relation: string, row: Fields) => {
    const keys = Object.keys(row);
    await client.query(
      `INSERT INTO ${table(relation)}(${keys.map(escapeIdentifier).join()}) VALUES(${keys.map((_, i) => `$${i + 1}`).join()})`,
      Object.values(row),
    );
  };
  const cases: ReceiptCase[] = [];
  const add = (name: string, tool: string, expected: Fields, saved: Fields = {}) => {
    const id = randomUUID();
    cases.push({ id, name, tool, expected, saved });
    return id;
  };
  const label = (value: string, brand: string | null = null) => ({ presentation: { label: value, brand } });
  const blocked = (name: string, tool: string, output: unknown, detail: RegExp, call = {}) =>
    add(name, tool, { activityStatus: 'blocked', activityDetail: detail }, { status: 'blocked', output, call });
  const plans = (...items: object[]) => ({ input: JSON.stringify({ plans: items }) });
  blocked('question', 'questions.ask', { error: 'project-audience-denied' }, /private chat outside/);
  blocked('egress', 'web.search', { result: { error: 'mcp-egress-denied' }, sources: [] }, /connected integration/);
  blocked('investigation', 'files.create', { error: 'investigation-boundary-denied' }, /read-only GitHub/);
  blocked('deny-add', 'tables.propose', {}, /Create tables/, plans({ kind: 'schema', expectedRevision: null }));
  blocked('deny-edit', 'tables.propose', {}, /Manage schema/, plans({ kind: 'archive' }));
  blocked('deny-rows', 'tables.propose', {}, /Create rows/, plans({ kind: 'records' }, { kind: 'import' }));
  add(
    'team',
    'agents.draft',
    { activityStatus: 'completed', activityDetail: /which team/ },
    {
      status: 'blocked',
      output: {
        error: 'agent-table-access-unavailable',
        repairable: true,
        details: {
          reason: 'enrolled-team-grant-incompatible',
          compatibleTeams: [{ id: randomUUID() }, { id: randomUUID() }],
        },
      },
    },
  );
  const result = (value: unknown, sources: unknown[] = []) => ({ output: { result: value, sources } });
  const workflow = { workflowId: randomUUID(), revision: randomUUID() };
  const secret = { id: randomUUID(), name: 'Private flow' };
  const refused = (error: string, detail: RegExp, extra = {}) =>
    add(error, 'tables.propose', { activityStatus: 'completed', activityDetail: detail }, result({ error, ...extra }));
  refused('table-linked', /another table links/);
  refused('invalid-transform', /row values/);
  refused('import-not-prepared', /read first/);
  refused('import-values-invalid', /^Row 3/, { reason: 'Row 3 has no date' });
  refused('invalid-arguments', /Corrected/);
  add(
    'blocking',
    'tables.propose',
    {
      activityDetail: /active workflow/,
      blockingWorkflows: [{ id: workflow.workflowId, name: 'Weekly report' }],
    },
    result({ error: 'workflow-active', workflows: [{ id: workflow.workflowId, name: 'Weekly report' }, secret] }),
  );
  const proposals: Record<string, string> = {};
  for (const [state, expected] of Object.entries({
    waiting: { activityStatus: 'waiting' },
    declined: { activityStatus: 'cancelled', activityDetail: 'Proposal declined.' },
    approved: { activityStatus: 'running' },
    stopped: { activityStatus: 'cancelled' },
    expired: { activityStatus: 'cancelled' },
    saved: { activityStatus: 'completed' },
    failed: { activityStatus: 'failed' },
    replaced: { activityStatus: 'completed', activityDetail: 'Replaced by a revision.' },
    policy: { activityStatus: 'cancelled', activityDetail: /permissions changed/ },
  })) {
    proposals[state] = randomUUID();
    add(
      `proposal-${state}`,
      'tables.propose',
      { ...expected, tableProposal: true },
      result({ id: proposals[state], status: 'pending' }),
    );
  }
  add(
    'unverified',
    'tables.propose',
    { activityStatus: 'blocked', activityDetail: /could not be verified/ },
    result({ id: randomUUID(), status: 'saving' }),
  );
  const waiting = randomUUID();
  const review = (name: string, tool: string, value: unknown, expected: Fields) =>
    add(name, tool, expected, result(value));
  review(
    'waiting-draft',
    'rows.update',
    { error: 'approval-pending', waitingDraftId: waiting, table: 'Trips' },
    {
      waitingRowDraft: { id: waiting, table: 'Trips' },
      activityDetail: /to Trips in this chat/,
    },
  );
  review(
    'waiting-again',
    'tasks.update',
    { error: 'approval-pending', waitingDraftId: waiting },
    {
      waitingRowDraft: undefined,
    },
  );
  review(
    'reviewed',
    'rows.create',
    { error: 'review-required', reason: 'table-not-named', table: 'Trips' },
    {
      activityDetail: /didn’t name Trips/,
    },
  );
  review('unreviewable', 'rows.delete', { error: 'review-unavailable' }, { activityDetail: /can’t be shown/ });
  review('batch', 'rows.create', { error: 'batch-required' }, { activityDetail: /together/ });
  review(
    'added',
    'rows.create',
    { error: 'rows-already-added', alreadyAdded: ['x', 'y'], table: 'Trips' },
    {
      activityDetail: 'Not added again: these rows are already in Trips.',
    },
  );
  review('dismissed', 'rows.create', { error: 'rows-already-added' }, { activityDetail: /dismissed/ });
  review(
    'partial',
    'rows.create.batch',
    { draftId: 'd', reason: 'too-many-rows', alreadyWritten: 1 },
    {
      activityDetail: /already added 1 row directly/,
    },
  );
  review(
    'import-file',
    'tables.import.file',
    { error: 'import-file-failed', reason: 'Bad header' },
    {
      activityStatus: 'failed',
      activityDetail: 'Bad header',
    },
  );
  review('file-trash', 'files.read', { error: 'file-trashed' }, { activityDetail: /in Trash/ });
  review('schema-miss', 'schema.inspect', { error: 'table-not-found' }, { activityStatus: 'completed' });
  review('access-denied', 'tables.list', { error: 'access-denied' }, { activityStatus: 'blocked' });
  review(
    'partly-unknown',
    'plans.run',
    { actions: [{ status: 'done' }, { status: 'unknown' }] },
    {
      activityStatus: 'unknown',
    },
  );
  const tableId = randomUUID();
  const recordId = randomUUID();
  const target = { tableId, expectedAppliedRevision: revision };
  const query = {
    version: 2,
    mode: 'rows',
    search: 'late',
    sort: [{ fieldId: tableId, direction: 'asc' }],
    select: [tableId],
    limit: 25,
    after: 'stored',
  };
  const rows = (name: string, tool: string, call: object, value: unknown, expected: Fields) =>
    add(name, tool, expected, { call, ...result(value) });
  rows(
    'list',
    'rows.list',
    { ...target, query: { version: 2, after: 'next' } },
    { version: 2, mode: 'rows', rsql: 'a==1', query: { ...query, private: 'omit' }, records: [{ id: recordId }] },
    {
      rowView: {
        tableId,
        revision,
        query: { rsql: 'a==1', options: { ...query, after: 'next' } },
      },
    },
  );
  const single = { rsql: '', options: { version: 2, mode: 'rows', sort: [], limit: 1 } };
  rows(
    'get',
    'rows.get',
    { ...target, recordId },
    { id: recordId, name: 'omit' },
    {
      rowView: { tableId, revision, recordIds: [recordId], query: single },
    },
  );
  rows('get-missing', 'rows.get', { ...target, recordId }, null, {
    rowView: { tableId, revision, recordIds: [recordId], query: single },
  });
  rows('page', 'rows.page', { tableId, revision }, [{ id: recordId, name: 'omit' }], {
    rowView: {
      tableId,
      revision,
      recordIds: [recordId],
      query: { rsql: '', options: { ...single.options, limit: 100 } },
    },
  });
  rows('page-malformed', 'rows.page', { tableId, revision }, [{ id: 'x' }], { rowView: undefined });
  rows('unreadable', 'rows.page', { tableId: randomUUID(), revision }, [], { rowView: undefined });
  rows(
    'create',
    'rows.create',
    target,
    { id: recordId, name: 'omit' },
    {
      rowChange: { tableId, revision, kind: 'created', recordIds: [recordId] },
    },
  );
  rows(
    'update',
    'rows.update.batch',
    target,
    { records: [{ id: recordId }] },
    {
      rowChange: { tableId, revision, kind: 'updated', recordIds: [recordId] },
    },
  );
  rows(
    'stale',
    'rows.update',
    { tableId, expectedAppliedRevision: 'c'.repeat(40) },
    { id: recordId },
    {
      rowChange: undefined,
    },
  );
  const definition = { name: 'Weekly report', triggers: [], steps: [] };
  review(
    'workflow',
    'workflows.read',
    { ...workflow, definition },
    { workflows: [{ ...workflow, name: definition.name }] },
  );
  review('workflow-private', 'workflows.read', { ...workflow, workflowId: secret.id, definition }, { workflows: [] });
  review('workflow-malformed', 'workflows.read', {}, { workflows: [] });
  const appId = randomUUID();
  const privateApp = randomUUID();
  const app = { slug: 'old', title: 'Old' };
  const live = { slug: 'waitlist', title: 'Waitlist', kind: 'public', published: true };
  const liveUrl = `https://fixture-waitlist.${sitesDomain}`;
  review('app', 'apps.create', { id: appId, ...app, kind: 'public' }, { apps: [{ appId, ...live, liveUrl }] });
  review(
    'app-build',
    // oxlint-disable-next-line tulipfarm/product-copy -- A tool name from the API, not user-facing copy.
    'apps.preview.build',
    { appId, ...app, buildId: digest, status: 'queued' },
    {
      apps: [{ appId, ...live, liveUrl, buildStatus: 'running' }],
    },
  );
  review(
    'app-code',
    'apps.code.run',
    { appId: privateApp, ...app, status: 'failed', published: false, liveUrl: null },
    {
      apps: [
        { appId: privateApp, slug: 'notes', title: 'Notes', kind: 'private', buildStatus: 'failed', published: false },
      ],
    },
  );
  review('app-removed', 'apps.create', { id: randomUUID(), ...app, kind: 'public' }, { apps: [] });
  review('app-malformed', 'apps.create', { id: appId }, { apps: undefined });
  const agent = {
    key: 'a1',
    kind: 'helper',
    name: 'Researcher',
    role: 'Reads',
    status: 'done',
    credits: 1.5,
    elapsedMs: 20,
    report: 'Done',
    family: 'claude-opus',
    agentId: randomUUID(),
  };
  review(
    'subagents',
    'agents.delegate',
    { agents: [agent], totalCredits: 1.5 },
    {
      subagents: { agents: [agent], totalCredits: 1.5 },
    },
  );
  review('subagents-malformed', 'agents.delegate', { agents: [], totalCredits: 0 }, { subagents: undefined });
  const labelled = (name: string, tool: string, call: object, expected: Fields, saved = {}) =>
    add(name, tool, expected, { call, ...result({}), ...saved });
  const googleId = randomUUID();
  const atlassianId = randomUUID();
  const batchId = randomUUID();
  labelled(
    'google-execute',
    'google.execute',
    { proposalId: googleId },
    {
      presentation: { label: /^Executing approved action: /, brand: 'google-sheets' },
    },
  );
  labelled(
    'google-status',
    'google.status',
    { proposalId: googleId.toUpperCase() },
    {
      presentation: { label: /^Checking approval and outcome: /, brand: 'google-sheets' },
    },
  );
  labelled('google-gone', 'google.execute', { proposalId: randomUUID() }, {});
  labelled(
    'atlassian-execute',
    'atlassian.execute',
    { proposalId: atlassianId },
    {
      presentation: { label: /^Executing approved action: /, brand: 'jira' },
    },
  );
  labelled(
    'atlassian-status',
    'atlassian.proposal',
    { proposalId: atlassianId },
    {
      presentation: { label: /^Checking approval and outcome: /, brand: 'jira' },
    },
  );
  labelled(
    'github-batch',
    'github.personal.execute',
    { batchId },
    {
      presentation: { label: /^Executing approved batch: /, brand: 'github' },
    },
  );
  labelled('mcp-search', 'mcp.search', { query: ' open \n quotes ' }, label('Finding tools: open quotes'), {
    ...result({ tools: [{ handle: 'h1', name: 'quotes.list' }] }),
  });
  labelled('mcp-describe', 'mcp.describe', { handle: 'h1' }, label('Inspecting quotes.list'));
  labelled('mcp-offered', 'mcp.call', { handle: 'h1' }, label('Calling quotes.list'));
  labelled('mcp-unoffered', 'mcp.call', { handle: 'h2' }, {});
  labelled(
    'api-label',
    'api.request',
    { method: 'POST', url: 'https://API.example.test:443/v1/%41?x=1' },
    {
      ...label('POST api.example.test/v1/%41'),
      activity: null,
    },
  );
  labelled('renamed', 'resources.v2.list', {}, { tool: 'resources.v2.list' });
  const running = { status: 'running', output: null };
  const mcp = Object.entries({
    waiting: 'waiting',
    permitted: 'queued',
    approved: 'queued',
    rejected: 'blocked',
    cancelled: 'cancelled',
    claimed: 'running',
    succeeded: 'completed',
    unresolved: 'unknown',
  }).map(([state, activityStatus]) => [
    state,
    labelled(
      `mcp-${state}`,
      'mcp.call',
      { handle: 'h1' },
      { activityStatus, ...label('Calling quotes.pay') },
      running,
    ),
  ]);
  const request = { method: 'POST', url: 'https://api.example.test/' };
  const apis = ['waiting', 'queued'].map(activityStatus =>
    labelled(`api-${activityStatus}`, 'api.request', request, { activityStatus, api: { review: true } }, running),
  );
  const coding = ['waiting', 'queued'].map(activityStatus =>
    labelled(`coding-${activityStatus}`, 'coding.run', {}, { activityStatus, codingRun: true }, running),
  );
  const drafts = Object.entries({ dismissed: 'cancelled', unavailable: 'blocked', builder: 'completed' }).map(
    ([kind, activityStatus]) => [
      kind,
      add(`draft-${kind}`, 'agents.draft', { activityStatus }, result({ status: 'pending' })),
    ],
  );
  add('draft-saving', 'agents.draft', { activityStatus: 'unknown' }, result({ status: 'saving' }));
  refused('invalid-arguments', /request wasn’t valid/);

  await client.query('BEGIN');
  await client.query('SET LOCAL session_replication_role=replica');
  for (const [index, { id, tool, saved }] of cases.entries()) {
    await seed('tf_conversation_tool_calls', {
      id,
      conversation_id: chat,
      turn_id: turn,
      sequence: index + 1,
      tool,
      status: saved.status ?? 'completed',
      activity: 'Stored activity',
    });
    await seed('tf_conversation_execution_steps', {
      call_id: id,
      turn_id: turn,
      call: { tool, ...(saved.call as object) },
      sources: '[]',
      output: saved.output && { sources: [], ...(saved.output as object) },
    });
  }
  await seed('tf_table_catalog', {
    id: tableId,
    owning_team_id: randomUUID(),
    physical_table: 'trips',
    display_name: 'Trips',
    target_revision: revision,
    applied_revision: revision,
  });
  await seed('tf_table_person_grants', { membership_id: member.mid, asset_id: tableId, permission: 'table.row.read' });
  for (const id of [workflow.workflowId, secret.id]) {
    await seed('tf_workflows', { id, revision: workflow.revision });
    await seed('tf_workflow_revisions', {
      workflow_id: id,
      id: workflow.revision,
      definition,
      author_membership_id: member.mid,
    });
  }
  await seed('tf_workflow_grants', { workflow_id: workflow.workflowId, membership_id: member.mid, permission: 'read' });
  await seed('tf_apps', {
    id: appId,
    kind: 'public',
    slug: 'waitlist',
    title: 'Waitlist',
    created_by: member.mid,
    public_name: 'fixture-waitlist',
    approval_state: 'approved',
    live_release_id: randomUUID(),
  });
  await seed('tf_apps', { id: privateApp, kind: 'private', slug: 'notes', title: 'Notes', created_by: member.mid });
  await seed('tf_app_grants', { app_id: appId, grantee: 'workspace', role: 'use', granted_by: member.mid });
  await seed('tf_app_grants', {
    app_id: privateApp,
    grantee: `member:${member.mid}`,
    membership_id: member.mid,
    role: 'edit',
    granted_by: member.mid,
  });
  await seed('tf_app_builds', {
    id: digest,
    app_id: appId,
    commit: revision,
    recipe: {},
    builder: 'fixture',
    status: 'running',
    requested_by: member.mid,
  });
  for (const [state, id] of Object.entries(proposals)) {
    const replaced = state === 'waiting' ? { revises: proposals.replaced } : {};
    await seed('tf_table_proposals', {
      ...place,
      ...owner,
      id,
      input_digest: digest,
      digest,
      manifest: { plans: [{ input: { kind: 'schema', tableId: id } }], ...replaced },
      created_at: day(state === 'expired' ? -3 : state === 'waiting' ? 0 : -1),
      expires_at: day(state === 'expired' ? -1 : 2),
    });
    const decision = { declined: 'reject', approved: 'approve' }[state];
    const control = { proposal_id: id, digest, membership_id: member.mid, command_id: randomUUID() };
    if (decision) await seed('tf_table_proposal_decisions', { ...control, decision });
    if (state === 'stopped') await seed('tf_table_proposal_controls', { ...control, sequence: 0, operation: 'cancel' });
    const status = { saved: 'completed', failed: 'failed' }[state];
    if (status)
      await seed('tf_table_proposal_receipts', { proposal_id: id, table_id: id, attempt: 1, receipt: { status } });
    if (state === 'policy')
      await seed('tf_action_review_receipts', {
        ...place,
        call_id: id,
        action: 'create-table',
        revision: 999,
        result: { digest, decision: 'allow' },
        input_digest: digest,
      });
  }
  await seed('tf_google_proposals', {
    ...owner,
    id: googleId,
    command_id: randomUUID(),
    integration_id: randomUUID(),
    account_id: 'fixture',
    generation: 1,
    scopes: [],
    required_scopes: [],
    operation: {
      kind: 'sheets.values.append',
      spreadsheetId: 'sheet1',
      range: 'A1',
      values: [[1]],
      valueInputOption: 'RAW',
      insertDataOption: 'OVERWRITE',
    },
    digest,
  });
  await seed('tf_atlassian_proposals', {
    id: atlassianId,
    source_id: randomUUID(),
    membership_id: member.mid,
    command_id: randomUUID(),
    operation: { kind: 'jira.create' },
    account_generation: 1,
    grants_version: 1,
    configuration_digest: digest,
    digest,
  });
  await seed('tf_github_batches', {
    id: batchId,
    membership_id: member.mid,
    command_id: randomUUID(),
    account_id: randomUUID(),
    conversation_id: chat,
    snapshot: { actions: [{ kind: 'issue.create' }] },
    digest,
    expires_at: day(1),
  });
  for (const [state, id] of mcp) {
    await seed('tf_mcp_actions', {
      id,
      requester: { membershipId: member.mid },
      origin: { callId: id },
      integration_id: randomUUID(),
      authorization_epoch: 1,
      selection_version: 1,
      tool_name: 'quotes.pay',
      tool_revision: 'v1',
      policy_version: 1,
      arguments: {},
      sources: '[]',
      digest,
      requires_consent: true,
    });
    const decision = { approved: 'approve', rejected: 'reject' }[state];
    if (decision) await seed('tf_mcp_decisions', { action_id: id, membership_id: member.mid, digest, decision });
    if (state === 'permitted') await seed('tf_mcp_policy_evaluations', { action_id: id, policy_version: 1, digest });
    if (state === 'cancelled') await seed('tf_mcp_cancellations', { action_id: id, membership_id: member.mid });
    if (state === 'claimed')
      await seed('tf_mcp_claims', {
        action_id: id,
        integration_id: randomUUID(),
        token: randomUUID(),
        deadline: day(1),
      });
    const status = { succeeded: 'succeeded', unresolved: 'outcome-unknown' }[state];
    if (status)
      await seed('tf_mcp_receipts', {
        action_id: id,
        status,
        sources: '[]',
        result: status === 'succeeded' ? {} : undefined,
      });
  }
  for (const [index, id] of apis.entries()) {
    await seed('tf_api_calls', {
      ...place,
      id,
      membership_id: member.mid,
      origin_kind: 'chat',
      generation: 1,
      method: 'POST',
      redacted_url: request.url,
      host: 'api.example.test',
      digest,
      timeout_ms: 1000,
      status: 'awaiting-approval',
      expires_at: day(1),
    });
    if (index)
      await seed('tf_api_call_decisions', {
        call_id: id,
        membership_id: member.mid,
        command_id: randomUUID(),
        digest,
        decision: 'approve',
      });
  }
  for (const [index, id] of coding.entries())
    await seed('tf_coding_runs', {
      ...place,
      ...owner,
      id,
      generation: 1,
      agent: 'copilot',
      repository: 'fixture/history',
      task: 'Read the guide',
      plan_owner_membership_id: member.mid,
      digest,
      expires_at: day(1),
      ...(index ? { decision: 'approved', decision_command_id: randomUUID(), decided_at: day(0) } : {}),
    });
  for (const [kind, id] of drafts) {
    await seed('tf_chat_authoring_drafts', {
      ...place,
      ...owner,
      id,
      proposal: { kind: 'agent', targetId: randomUUID() },
      digest,
      sources: '[]',
    });
    await seed('tf_chat_authoring_decisions', {
      draft_id: id,
      membership_id: member.mid,
      command_id: randomUUID(),
      input: {},
      outcome: { kind },
    });
  }
  await client.query('COMMIT');
  return cases;
}
