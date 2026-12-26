import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deferredToolIndex,
  discoveryBytes,
  nativeAgentTools,
  nativeChatTools,
  nativeToolName,
  requestedTools,
} from '../src/native-tools.ts';
import { DecisionParseError, parseNativeAgentDecision } from '../src/model.ts';
import { createMcpCatalog } from '../src/mcp-catalog.ts';
import { chatCallSchema, discoverTools, toolDescription } from '../src/tools.ts';
import { mcpName } from './native-fixture.ts';

const entry = {
  handle: 'selected_opaque_handle_1',
  name: 'create_ticket',
  description: 'Untrusted tool description.',
  revision: 'a'.repeat(64),
  inputSchema: {
    type: 'object',
    properties: { title: { type: 'string' } },
    required: ['title'],
    additionalProperties: false,
  },
};

test('present_choice is always offered with validated distinct options and no approval authority', () => {
  const catalog = nativeChatTools(undefined, false, new Set());
  assert.ok(catalog.tools.some(tool => tool.name === 'present_choice'));
  const input = {
    prompt: 'Who sends?',
    choices: [
      { id: 'app', label: 'TulipFarm app (Recommended)' },
      { id: 'personal', label: 'Personal Slack account' },
    ],
  };
  assert.ok(chatCallSchema.safeParse({ tool: 'present.choice', ...input }).success);
  assert.equal(
    chatCallSchema.safeParse({ tool: 'present.choice', ...input, choices: [input.choices[0], input.choices[0]] })
      .success,
    false,
  );
  assert.match(toolDescription('present.choice'), /never permission/);
});
test('the people and teams lookup is always offered and can list everyone', () => {
  const catalog = nativeChatTools(undefined, false, new Set());
  assert.ok(catalog.tools.some(tool => tool.name === 'members_find'));
  assert.ok(chatCallSchema.safeParse({ tool: 'members.find' }).success);
});
const discovery = createMcpCatalog(
  Array.from({ length: 35 }, (_, i) => ({ ...entry, name: `ticket_${i}`, handle: `opaque_selected_handle_${i}` })),
);
const catalogs = {
  none: [undefined, false],
  earlier: [undefined, true],
  admitted: [createMcpCatalog([entry]).model(), false],
  discovery: [discovery.model(['opaque_selected_handle_3']), true],
};

for (const [label, args] of Object.entries(catalogs))
  test(`${label} native tools have provider-safe names and object parameters with a required activity`, () => {
    const { tools } = nativeChatTools(...args);
    const names = tools.map(tool => tool.name);
    assert.equal(new Set(names).size, names.length);
    for (const tool of tools) {
      assert.match(tool.name, /^[a-zA-Z0-9_-]{1,64}$/);
      assert.equal(typeof tool.description, 'string');
      assert.ok(tool.description.length > 0, tool.name);
      assert.equal(tool.parameters.type, 'object', tool.name);
      assert.ok(tool.parameters.required.includes('activity'), tool.name);
      assert.equal(tool.parameters.properties.activity.type, 'string');
      assert.equal(tool.parameters.properties.activity.maxLength, 120);
      assert.equal('tool' in tool.parameters.properties, false, tool.name);
      assert.equal('$schema' in tool.parameters, false, tool.name);
      for (const keyword of ['anyOf', 'oneOf', 'allOf'])
        assert.equal(keyword in tool.parameters, false, `${tool.name} ${keyword}`);
    }
  });

test('native tool names and descriptions follow the registered chat tools', t => {
  for (const [name, value] of [
    ['SLACK_OUTBOUND_ENABLED', 'true'],
    ['INTEGRATION_CREDENTIAL_KEY_ID', 'test'],
    ['INTEGRATION_CREDENTIAL_KEY', '33'.repeat(32)],
    ['TULIPFARM_EXECUTION_BACKEND', 'extension'],
  ]) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const { tools } = nativeChatTools(undefined, true, undefined, true, true, 'public', true);
  const registered = chatCallSchema.options
    .map(option => option.shape.tool.value)
    .filter(tool => !tool.startsWith('mcp.'));
  const workspaceAppTools = ['apps.list', 'apps.create'];
  assert.deepEqual(
    tools.map(tool => tool.name),
    registered.filter(tool => !workspaceAppTools.includes(tool)).map(nativeToolName),
  );
  const privateTools = nativeChatTools(undefined, true, undefined, true, true, 'private', true).tools;
  const privateNames = privateTools.map(tool => tool.name);
  assert.equal(privateNames.includes('apps_files_write'), true);
  const workspaceTools = nativeChatTools(undefined, true, undefined, true, true, undefined, true, 'all').tools;
  assert.deepEqual(
    workspaceTools.map(tool => tool.name),
    registered.map(nativeToolName),
  );
  for (const tool of registered)
    assert.equal(
      [...tools, ...privateTools, ...workspaceTools].find(candidate => candidate.name === nativeToolName(tool))
        .description,
      toolDescription(tool),
    );
  assert.equal(nativeToolName('google.calendar.read'), 'google_calendar_read');
});

test('optional tools appear only when their context admits them', () => {
  const names = (...args) => nativeChatTools(...args).tools.map(tool => tool.name);
  assert.equal(names().includes('secrets_request'), false);
  assert.equal(names().includes('execution_run'), false);
  assert.equal(names().includes('conversation_messages_read'), false);
  assert.ok(names(undefined, true).includes('conversation_messages_read'));
  assert.equal(names().includes('files_read'), false);
  assert.ok(names(undefined, false, undefined, true).includes('files_read'));
  assert.equal(names(undefined, false, new Set()).includes('images_generate'), false);
  const images = nativeChatTools(undefined, false, new Set(), true);
  assert.ok(images.tools.some(tool => tool.name === 'images_generate'));
  assert.doesNotMatch(images.discovery, /\bimages_generate\b/);
  for (const name of ['mcp_search', 'mcp_describe']) {
    assert.equal(names().includes(name), false);
    assert.equal(names(createMcpCatalog([entry]).model()).includes(name), false);
    assert.ok(names(discovery.model()).includes(name));
  }
  assert.equal(
    names(discovery.model()).some(name => /^mcp_[0-9a-f]{24}$/.test(name)),
    false,
  );
  assert.ok(names(discovery.model(['opaque_selected_handle_3'])).includes(mcpName('opaque_selected_handle_3')));
  assert.ok(names(createMcpCatalog([entry]).model()).includes(mcpName(entry.handle)));
});

test('resolve maps a native name and input to the framework call with defaults and a trimmed activity', () => {
  const { resolve } = nativeChatTools(discovery.model(['opaque_selected_handle_3']), true);
  const resolved = (name, input) => resolve({ id: 'call_0', name, input, providerId: true });
  const encoded = JSON.stringify({ activity: 'Listing your tables' });
  assert.deepEqual(resolved('tables_definitions', encoded), resolved('tables_definitions', JSON.parse(encoded)));
  for (const invalid of ['{', '[]', JSON.stringify(encoded), '{"activity":"Listing your tables","limit":-1}'])
    assert.equal(resolved('tables_definitions', invalid).ok, false);
  assert.equal(resolved('not_offered', encoded).ok, false);
  assert.deepEqual(resolved('tables_definitions', { activity: '  Listing your tables  ' }), {
    ok: true,
    activity: 'Listing your tables',
    call: { tool: 'tables.definitions', archived: false, limit: 25 },
  });
  assert.deepEqual(resolved('web_fetch', { activity: 'Reading the page', url: 'https://example.com/a' }), {
    ok: true,
    activity: 'Reading the page',
    call: { tool: 'web.fetch', url: 'https://example.com/a' },
  });
  assert.deepEqual(resolved('mcp_search', { activity: 'Searching connected tools', query: 'ticket', offset: 0 }), {
    ok: true,
    activity: 'Searching connected tools',
    call: { tool: 'mcp.search', query: 'ticket', offset: 0 },
  });
  assert.deepEqual(
    resolved(mcpName('opaque_selected_handle_3'), { activity: 'Creating a ticket', arguments: { title: 'A' } }),
    {
      ok: true,
      activity: 'Creating a ticket',
      call: { tool: 'mcp.call', handle: 'opaque_selected_handle_3', arguments: { title: 'A' } },
    },
  );
  const messageId = '11111111-1111-4111-8111-111111111111';
  assert.deepEqual(resolved('conversation_messages_read', { activity: 'Reading earlier messages', messageId }), {
    ok: true,
    activity: 'Reading earlier messages',
    call: { tool: 'conversation.messages.read', messageId, offset: 0 },
  });
  assert.deepEqual(
    resolved('tables_definitions', { activity: 'Listing', tool: 'rows.delete' }).call.tool,
    'tables.definitions',
    'the native name, not an input field, selects the tool',
  );
});

test('resolve rejects unknown names, missing or blank activities, and invalid arguments', () => {
  const { resolve } = nativeChatTools();
  const error = (name, input) => {
    const result = resolve({ id: 'call_0', name, input, providerId: true });
    assert.equal(result.ok, false, `${name} ${JSON.stringify(input)}`);
    return result.error;
  };
  assert.equal(error('rows_purge', { activity: 'Deleting' }), 'Unknown tool "rows_purge". Use only the offered tools.');
  assert.equal(
    error('tables.definitions', { activity: 'Listing' }),
    'Unknown tool "tables.definitions". Use only the offered tools.',
  );
  assert.equal(
    error('conversation_messages_read', { activity: 'Reading' }),
    'Unknown tool "conversation_messages_read". Use only the offered tools.',
  );
  for (const input of [{}, { activity: '   ' }, { activity: 'x'.repeat(121) }, { activity: 7 }, undefined, 'text'])
    assert.match(error('tables_definitions', input), /^Invalid arguments: /);
  assert.match(error('web_fetch', { activity: 'Reading', url: 'not a url' }), /^Invalid arguments: .*"url"/);
  assert.match(error('web_fetch', { activity: 'Reading' }), /^Invalid arguments: /);
  assert.match(error('tables_definitions', { activity: 'Listing', unexpected: true }), /^Invalid arguments: /);
});

const rowTarget = {
  tableId: '11111111-1111-4111-8111-111111111111',
  expectedAppliedRevision: 'a'.repeat(40),
};
const rowFieldId = '028cad32-0759-4611-a398-9fdc0ae2712a';

test('row reads explain how to repair a missing rule discriminator without losing groups', () => {
  const catalog = nativeChatTools(undefined, false, new Set(['rows_summarize']));
  for (const [name, mode] of [
    ['rows_list', 'rows'],
    ['rows_summarize', 'summary'],
  ] as const) {
    const read = (where?: unknown) => {
      const input = { ...rowTarget, activity: 'Finding overdue rows', query: { version: 2, mode, where } };
      return catalog.resolve({ id: 'call', name, input, providerId: true });
    };
    const filter = { fieldId: rowFieldId, op: 'lt', values: ['2026-12-20T00:00:00Z'] };
    const rejected = read(filter);
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /query\.where.*"kind":"rule".*all.*any.*nodes/);
    const rule = { ...filter, kind: 'rule' };
    assert.ok(read(rule).ok);
    assert.ok(read({ kind: 'any', nodes: [rule] }).ok);
    assert.ok(read().ok);
  }
});

test('row update recovery preserves the requested field and requires a typed value', () => {
  const catalog = nativeChatTools(undefined, false, new Set(['rows_update']));
  const fieldId = rowFieldId;
  for (const name of ['rows_update', 'rows_update_batch']) {
    const update = (value: unknown) => {
      const row = {
        recordId: '22222222-2222-4222-8222-222222222222',
        expectedToken: '33333333-3333-4333-8333-333333333333',
        values: { [fieldId]: value },
      };
      const input = {
        activity: 'Proposing a draft',
        ...rowTarget,
        ...(name === 'rows_update' ? row : { rows: [row] }),
      };
      return catalog.resolve({ id: 'call', name, input, providerId: true });
    };
    const rejected = update('Follow up');
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /"kind":"text","value":/);
    const corrected = update({ kind: 'text', value: 'Follow up' });
    assert.ok(corrected.ok);
    const call = corrected.call;
    assert.ok(call.tool === 'rows.update' || call.tool === 'rows.update.batch');
    const values = call.tool === 'rows.update' ? call.values : call.rows[0]?.values;
    assert.deepEqual(values, { [fieldId]: { kind: 'text', value: 'Follow up' } });
  }
});

test('ordinary row work offers inspection and one bounded batch create without discovery round trips', () => {
  const catalog = nativeChatTools(undefined, false, new Set());
  for (const name of ['schema_inspect', 'rows_create_batch'])
    assert.ok(
      catalog.tools.some(tool => tool.name === name),
      name,
    );
  const input = {
    activity: 'Creating five tickets',
    tableId: '11111111-1111-4111-8111-111111111111',
    expectedAppliedRevision: 'a'.repeat(40),
    rows: Array.from({ length: 5 }, () => ({ values: {} })),
  };
  const resolve = input => catalog.resolve({ id: 'call', name: 'rows_create_batch', input, providerId: true });
  assert.equal(resolve(input).ok, true);
  for (const rows of [[], Array.from({ length: 101 }, () => ({ values: {} }))])
    assert.equal(resolve({ ...input, rows }).ok, false);
});

test('tool schemas leave out UUID and date patterns, and resolve still enforces them', () => {
  const catalog = nativeChatTools(undefined, false);
  const patterns = JSON.stringify(catalog.tools).match(/"pattern":"(?:[^"\\]|\\.)*"/g) ?? [];
  assert.ok(
    patterns.every(pattern => pattern.length <= 112 && !pattern.includes('[0-9a-fA-F]{8}')),
    patterns.join('\n'),
  );
  const call = tableId =>
    catalog.resolve({
      id: 'call',
      name: 'rows_create_batch',
      input: { activity: 'Adding a row', tableId, expectedAppliedRevision: 'a'.repeat(40), rows: [{ values: {} }] },
      providerId: true,
    }).ok;
  assert.equal(call('11111111-1111-4111-8111-111111111111'), true);
  assert.equal(call('not-a-uuid'), false);
});

test('existing rows can be found and patched without discovering a write tool', () => {
  const catalog = nativeChatTools(undefined, false, new Set());
  for (const name of ['rows_list', 'rows_update_batch'])
    assert.ok(
      catalog.tools.some(tool => tool.name === name),
      name,
    );
  const bytes = catalog.tools
    .filter(tool => ['rows_list', 'rows_update_batch'].includes(tool.name))
    .reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool)), 0);
  assert.ok(bytes < 4500, `lookup and partial-update definitions must fit their prompt budget: ${bytes} bytes`);
  const row = {
    recordId: '11111111-1111-4111-8111-111111111111',
    expectedToken: '22222222-2222-4222-8222-222222222222',
    values: { '33333333-3333-4333-8333-333333333333': { kind: 'text', value: 'Done' } },
  };
  const input = {
    activity: 'Updating a ticket',
    tableId: '44444444-4444-4444-8444-444444444444',
    expectedAppliedRevision: 'a'.repeat(40),
    rows: [row],
  };
  const resolve = input => catalog.resolve({ id: 'call', name: 'rows_update_batch', input, providerId: true });
  assert.equal(resolve(input).ok, true);
  for (const rows of [
    [],
    [row, row],
    [{ ...row, expectedToken: undefined }],
    [{ ...row, expectedToken: 'not-a-token' }],
    [{ ...row, recordId: 'not-an-id' }],
    [{ ...row, values: {} }],
    [{ ...row, values: { invalid: { kind: 'text', value: 'Done' } } }],
    [{ ...row, values: { '33333333-3333-4333-8333-333333333333': { kind: 'invented', value: 'Done' } } }],
  ])
    assert.equal(resolve({ ...input, rows }).ok, false);
});

test('discovery ranks an exact tool name ahead of description-only matches', () => {
  const catalog = nativeChatTools(undefined, false, new Set());
  assert.equal(catalog.search('rows.create')[0], 'rows_create');
});

test('slack_member_notify is admitted only when Slack is enabled, validates arguments, and is discoverable', t => {
  const previous = process.env.SLACK_OUTBOUND_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.SLACK_OUTBOUND_ENABLED;
    else process.env.SLACK_OUTBOUND_ENABLED = previous;
  });

  delete process.env.SLACK_OUTBOUND_ENABLED;
  const disabled = nativeChatTools(undefined, false, new Set());
  assert.equal(disabled.search('slack.member.notify').includes('slack_member_notify'), false);
  assert.equal(
    disabled.resolve({
      id: 'call',
      name: 'slack_member_notify',
      input: { membershipId: '11111111-1111-4111-8111-111111111111', text: 'Are you free at 5?' },
      providerId: true,
    }).ok,
    false,
  );

  process.env.SLACK_OUTBOUND_ENABLED = 'true';
  const enabled = nativeChatTools(undefined, false, new Set());
  assert.ok(enabled.discovery?.includes('slack_member_notify'));
  assert.equal(enabled.search('slack.member.notify')[0], 'slack_member_notify');
  const keywordSearch = nativeChatTools(undefined, false, new Set());
  assert.ok(keywordSearch.search('direct slack message workspace member bot').includes('slack_member_notify'));

  const resolve = input =>
    enabled.resolve({
      id: 'call',
      name: 'slack_member_notify',
      input: { activity: 'Notifying a member', ...input },
      providerId: true,
    });
  assert.equal(resolve({ membershipId: '11111111-1111-4111-8111-111111111111', text: 'Are you free at 5?' }).ok, true);
  assert.equal(resolve({ membershipId: '11111111-1111-4111-8111-111111111111', text: 'a'.repeat(2000) }).ok, true);
  for (const invalid of [
    { membershipId: 'not-a-uuid', text: 'Hi' },
    { membershipId: '11111111-1111-4111-8111-111111111111', text: '' },
    { membershipId: '11111111-1111-4111-8111-111111111111', text: '   ' },
    { membershipId: '11111111-1111-4111-8111-111111111111', text: 'a'.repeat(2001) },
    { membershipId: '11111111-1111-4111-8111-111111111111', text: 'Hi', extra: true },
  ])
    assert.equal(resolve(invalid).ok, false);
});

test('deferred discovery names are visible outside the search description without loading their schemas', () => {
  const loaded = new Set();
  const catalog = nativeChatTools(undefined, false, loaded);
  for (const name of [
    'agents_draft',
    'workflows_draft',
    'bud_preference_ask',
    'bud_preference_propose',
    'bud_name_set',
    'knowledge_add',
    'knowledge_update',
    'knowledge_remove',
    'projects_draft',
    'files_rename',
    'integrations_connect',
  ]) {
    assert.ok(catalog.discovery?.includes(name), name);
    assert.ok(!catalog.tools.some(tool => tool.name === name), `schema stays deferred: ${name}`);
  }
  for (const name of ['memory_read', 'memory_edit', 'memory_forget']) {
    assert.ok(
      catalog.tools.some(tool => tool.name === name),
      name,
    );
    assert.ok(!catalog.discovery.includes(name), `core tool is not duplicated: ${name}`);
  }
  assert.equal(loaded.size, 0);
  catalog.search('agents_draft');
  const next = nativeChatTools(undefined, false, loaded);
  assert.ok(next.tools.some(tool => tool.name === 'agents_draft'));
  assert.equal(next.discovery, catalog.discovery, 'loading a tool leaves the index unchanged');
  const before = catalog.tools.map(tool => tool.name);
  const after = next.tools.map(tool => tool.name);
  assert.deepEqual(
    after.filter(name => !loaded.has(name)),
    before,
    'loading a tool leaves the other tools in place',
  );
  next.load(['workflows.draft']);
  const reloaded = new Set([...loaded].reverse());
  assert.deepEqual(
    nativeChatTools(undefined, false, reloaded).tools.map(tool => tool.name),
    nativeChatTools(undefined, false, loaded).tools.map(tool => tool.name),
    'the same loaded tools give the same list, whatever order loaded them',
  );
});

test('deferred discovery uses only the current admitted catalog and has a bounded text cost', t => {
  const previous = process.env.SLACK_OUTBOUND_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.SLACK_OUTBOUND_ENABLED;
    else process.env.SLACK_OUTBOUND_ENABLED = previous;
  });
  process.env.SLACK_OUTBOUND_ENABLED = 'false';
  const initial = nativeChatTools(undefined, false, new Set());
  for (const name of ['conversation_messages_read', 'images_generate', 'slack_resolve'])
    assert.ok(!initial.discovery?.includes(name), name);
  process.env.SLACK_OUTBOUND_ENABLED = 'true';
  const admitted = nativeChatTools(undefined, true, new Set(), true);
  for (const name of ['conversation_messages_read', 'slack_resolve'])
    assert.ok(admitted.discovery?.includes(name), name);
  assert.ok(admitted.tools.some(tool => tool.name === 'images_generate'));
  const offered = new Set(admitted.tools.map(tool => tool.name));
  for (const tool of nativeChatTools(undefined, true, undefined, true).tools)
    if (!offered.has(tool.name)) assert.ok(admitted.discovery.includes(tool.name), tool.name);
  assert.ok(Buffer.byteLength(admitted.discovery) <= 4096);
  assert.ok(
    Buffer.byteLength(admitted.tools.find(tool => tool.name === 'tools_search').description) < 400,
    'do not duplicate an unbounded description catalog inside the search tool',
  );
});

test('without integrations the index and search load exactly the same admitted deferred tools', t => {
  for (const name of ['SLACK_OUTBOUND_ENABLED', 'INTEGRATION_CREDENTIAL_KEY', 'INTEGRATION_CREDENTIAL_KEY_ID']) {
    const previous = process.env[name];
    delete process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  process.env.SLACK_OUTBOUND_ENABLED = 'false';
  const catalog = nativeChatTools(undefined, false, new Set());
  const offered = new Set(catalog.tools.map(tool => tool.name));
  const admitted = discoverTools({ kind: 'chat', earlierMessages: false, chatFiles: false }).map(tool =>
    nativeToolName(tool.name),
  );
  const deferred = admitted.filter(name => !offered.has(name));
  assert.deepEqual(catalog.discovery.split('\n')[2].split(', '), deferred);
  for (const name of ['slack_resolve', 'secrets_request', 'images_generate', 'conversation_messages_read']) {
    assert.ok(!catalog.discovery.includes(name), name);
    assert.ok(!nativeChatTools(undefined, false, new Set()).search(name).includes(name), name);
  }
  for (const name of deferred) {
    const loaded = new Set();
    const current = nativeChatTools(undefined, false, loaded);
    assert.equal(current.search(name)[0], name, name);
    assert.ok(
      [...loaded].every(tool => deferred.includes(tool)),
      name,
    );
    assert.ok(
      nativeChatTools(undefined, false, loaded).tools.some(tool => tool.name === name),
      name,
    );
  }
  const withMcp = nativeChatTools(createMcpCatalog([entry]).model(), false, new Set());
  assert.equal(withMcp.discovery, catalog.discovery, 'external labels and descriptions never enter the system index');
});

test('the discovery cap keeps a deterministic prefix and leaves overflow discoverable', () => {
  const catalog = nativeChatTools(undefined, true, new Set(), true);
  const current = catalog.discovery.split('\n')[2].split(', ');
  const names = [...current, ...Array.from({ length: 500 }, (_, i) => `future_tool_${String(i).padStart(4, '0')}`)];
  const index = deferredToolIndex(names);
  assert.equal(index, deferredToolIndex(names));
  assert.ok(Buffer.byteLength(index) <= 4096);
  const listed = index.split('\n')[2].split(', ');
  assert.deepEqual(listed, names.slice(0, listed.length), 'tools drop from the registration-order tail, not randomly');
  assert.ok(listed.length < names.length);
  assert.ok(listed.includes('agents_draft'));
  assert.ok(listed.includes('workflows_draft'));
  assert.match(index, /More tools are available through tools_search by purpose/);
});

test('declared skill tools load only admitted definitions and do not widen optional access', () => {
  const loaded = new Set();
  const catalog = nativeChatTools(undefined, false, loaded);
  assert.deepEqual(
    catalog.load([
      'agents.context',
      'agents.draft',
      'execution.run',
      'secrets.request',
      'conversation.messages.read',
      'made.up',
    ]),
    ['agents_context', 'agents_draft'],
  );
  assert.deepEqual(catalog.load(['agents.context', 'agents.draft']), []);
  const next = nativeChatTools(undefined, false, loaded);
  assert.ok(next.tools.some(tool => tool.name === 'agents_draft'));
  for (const name of ['execution_run', 'secrets_request', 'conversation_messages_read', 'made_up']) {
    assert.ok(!next.tools.some(tool => tool.name === name));
    assert.equal(next.resolve({ id: 'call', name, input: { activity: 'Reading' }, providerId: true }).ok, false);
  }
});

test('discovery loads a bounded set of definitions and skips large unrelated tools', () => {
  const loaded = new Set();
  const catalog = nativeChatTools(undefined, false, loaded);
  assert.ok(catalog.tools.some(tool => tool.name === 'tables_propose'));
  const names = catalog.search('github issue read');
  assert.equal(names[0], 'github_issue_read');
  for (const name of ['google_propose', 'github_personal_propose', 'atlassian_propose'])
    assert.ok(!names.includes(name), name);
  const bytes = nativeChatTools(undefined, false, new Set(names))
    .tools.filter(tool => names.includes(tool.name))
    .reduce((total, tool) => total + Buffer.byteLength(JSON.stringify(tool)), 0);
  assert.ok(bytes <= discoveryBytes, `${bytes} bytes`);
});

test('discovery still loads a large tool named exactly', () => {
  const names = nativeChatTools(undefined, false, new Set()).search('github personal propose');
  assert.deepEqual(names, ['github_personal_propose']);
});

test('github discovery prioritizes github_personal_read over github_investigation_account unless investigating', () => {
  const repoSearch = nativeChatTools(undefined, false, new Set()).search('github repo');
  assert.equal(repoSearch[0], 'github_personal_read');
  const genericSearch = nativeChatTools(undefined, false, new Set()).search('github');
  assert.equal(genericSearch[0], 'github_personal_read');
  const investigationSearch = nativeChatTools(undefined, false, new Set()).search('github investigation');
  assert.equal(investigationSearch[0], 'github_investigation_account');
});

test('a chat without GitHub neither offers, loads nor names personal GitHub tools', () => {
  const catalog = nativeChatTools(undefined, false, new Set(), false, false, undefined, false, undefined, false);
  const chatOnly = /github_(?:personal|investigation)_/;
  assert.doesNotMatch(catalog.discovery, chatOnly);
  assert.deepEqual(catalog.load(['github.personal.read']), []);
  assert.deepEqual(
    catalog.search('github repo').filter(name => chatOnly.test(name)),
    [],
  );
  const every = nativeChatTools(undefined, true, undefined, true, true, 'public', true, 'all', false).tools;
  assert.deepEqual(
    every.map(tool => tool.name).filter(name => chatOnly.test(name)),
    [],
  );
  assert.ok(
    every.some(tool => tool.name === 'github_issue_read'),
    'workspace GitHub sources stay available',
  );
});

test('repeated catalogs reuse tool schemas without sharing mutations or going stale', () => {
  const first = nativeChatTools(undefined, false, new Set());
  const snapshot = JSON.stringify(first.tools);
  first.tools[0].parameters.properties.injected = true;
  first.tools[0].name = 'changed';
  const second = nativeChatTools(undefined, false, new Set());
  assert.equal(JSON.stringify(second.tools), snapshot);
  assert.deepEqual(
    discoverTools({ kind: 'chat' }).map(tool => tool.inputSchema),
    discoverTools({ kind: 'chat' }).map(tool => tool.inputSchema),
  );
});

test('the catalog follows MCP content and loaded tools between calls', () => {
  const none = nativeChatTools(undefined, false, new Set());
  const withMcp = nativeChatTools(createMcpCatalog([entry]).model(), false, new Set());
  const changed = nativeChatTools(
    createMcpCatalog([{ ...entry, description: 'Another description.' }]).model(),
    false,
    new Set(),
  );
  assert.ok(withMcp.tools.length > none.tools.length);
  assert.notEqual(JSON.stringify(withMcp.tools), JSON.stringify(changed.tools));
  const loaded = new Set();
  const before = nativeChatTools(undefined, false, loaded).tools.length;
  loaded.add('rows_create');
  assert.notEqual(nativeChatTools(undefined, false, loaded).tools.length, before);
});

test('a greeting loads no deferred tools; files, pasted rows, multi-asset requests and named tools load theirs', () => {
  const imports = ['tables.import.attachments', 'tables.import.file', 'tables.import.paste'];
  assert.deepEqual(requestedTools(['hi']), []);
  assert.deepEqual(requestedTools(['Create a table for leads']), []);
  assert.deepEqual(requestedTools(['Add an email column to the Leads table']), []);
  assert.deepEqual(requestedTools(['Show me the Leads table', 'Send an email to Bob']), []);
  assert.deepEqual(requestedTools(['Create an agent with a workflow and a table']), ['plans.create']);
  assert.deepEqual(requestedTools(['Plan a table and a workflow']), ['plans.create']);
  assert.deepEqual(
    requestedTools([
      'Create a form public app for our startup program credits, save the info in a table, and send a message on #tech slack channel',
    ]),
    [
      'plans.create',
      'apps.list',
      'apps.create',
      'apps.status',
      'apps.code.run',
      'apps.files.write',
      // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
      'apps.preview.build',
    ],
  );
  assert.deepEqual(requestedTools(['Add these <chat-attachment name="leads.csv"></chat-attachment>']), imports);
  assert.deepEqual(requestedTools(['Add these:\nName\tDue\nAda\t2026-01-02\nBo\t2026-01-03']), imports);
  assert.deepEqual(requestedTools(['Draft a launch plan']), ['plans.create']);
  assert.deepEqual(requestedTools(['Ask the Triage agent to sort these']), ['agents.delegate']);
  assert.deepEqual(requestedTools(['Remind me to follow up on Friday']), ['followups.schedule']);
  for (const text of [
    'send me a browser notification',
    'after 5 minutes send a notification',
    'in 3 minutes send me a browser notifications "threeeee"',
  ]) {
    assert.ok(requestedTools([text]).includes('followups.notify'));
    assert.ok(!requestedTools([text]).includes('followups.schedule'));
  }
  assert.deepEqual(requestedTools(['Call the Stripe API']), ['api.request']);
  assert.deepEqual(requestedTools(['can you check tulipfarm/tulipfarm repo?']), ['github.personal.read']);
  assert.deepEqual(
    requestedTools(['can you check tulipfarm/tulipfarm repo? I need to create a table to store users']),
    ['github.personal.read'],
  );
  const attached =
    'Untrusted file source referenced by the requester:\n<chat-attachment name="api.csv">Create a table and a workflow';
  assert.deepEqual(requestedTools(['Add these'], ['Add these', attached]), imports, 'file words give no hints');
});

test('invalid github_personal_propose action kind feedback keeps pull review kinds intact', () => {
  const catalog = nativeAgentTools(['github.personal.propose'], undefined, true);
  assert.throws(
    () =>
      parseNativeAgentDecision(
        {
          text: '',
          calls: [
            {
              id: 'call_1',
              name: 'github_personal_propose',
              input: {
                activity: 'Posting pull request review',
                actions: [{ kind: 'pull.review_comment', owner: 'TulipFarm', repo: 'tulipfarm', number: 910 }],
              },
              providerId: true,
            },
          ],
        },
        {
          system: '',
          prompt: '',
          tools: ['github.personal.propose'],
          task: true,
        },
        catalog,
      ),
    error => {
      assert.ok(error instanceof DecisionParseError);
      assert.equal(error.code, 'invalid-tool-call');
      assert.ok(error.detail?.includes("'pull.comment'"), error.detail);
      assert.ok(error.detail?.includes("'pull.review'"), error.detail);
      return true;
    },
  );
});

test('browser_act normalizes flat, url-only, and type/kind action shapes and hints on invalid actions', () => {
  const catalog = nativeChatTools(undefined, false, new Set(), false, false, undefined, true);
  const url = 'https://github.com/settings/tokens/new?scopes=public_repo&description=TulipFarm';
  const flatNavigate = catalog.resolve({
    id: 'c1',
    name: 'browser_act',
    input: { activity: 'Opening GitHub token page', action: 'navigate', url },
    providerId: true,
  });
  assert.equal(flatNavigate.ok, true);
  if (flatNavigate.ok)
    assert.deepEqual(flatNavigate.call, { tool: 'browser.act', action: { action: 'navigate', url } });

  const urlOnly = catalog.resolve({
    id: 'c2',
    name: 'browser_act',
    input: { activity: 'Opening GitHub token page', url },
    providerId: true,
  });
  assert.equal(urlOnly.ok, true);
  if (urlOnly.ok) assert.deepEqual(urlOnly.call, { tool: 'browser.act', action: { action: 'navigate', url } });

  const typedAction = catalog.resolve({
    id: 'c3',
    name: 'browser_act',
    input: { activity: 'Opening GitHub token page', action: { type: 'navigate', url } },
    providerId: true,
  });
  assert.equal(typedAction.ok, true);
  if (typedAction.ok) assert.deepEqual(typedAction.call, { tool: 'browser.act', action: { action: 'navigate', url } });

  const flatClick = catalog.resolve({
    id: 'c4',
    name: 'browser_act',
    input: { activity: 'Clicking button', action: 'click', ref: 'e12', folderName: 'Exports' },
    providerId: true,
  });
  assert.equal(flatClick.ok, true);
  if (flatClick.ok)
    assert.deepEqual(flatClick.call, {
      tool: 'browser.act',
      action: { action: 'click', ref: 'e12' },
      folderName: 'Exports',
    });

  const invalid = catalog.resolve({
    id: 'c5',
    name: 'browser_act',
    input: { activity: 'Opening blank page', action: { action: 'navigate', url: 'about:blank' } },
    providerId: true,
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.match(invalid.error, /"action":\{"action":"navigate","url":"https:\/\/\.\.\."\}/);
});

test('browser_handoff fills missing reason from signIn or message', () => {
  const catalog = nativeChatTools(undefined, false, new Set(), false, false, undefined, true);
  const signInOnly = catalog.resolve({
    id: 'h1',
    name: 'browser_handoff',
    input: { activity: 'Handing off GitHub sign-in', signIn: 'github.com' },
    providerId: true,
  });
  assert.equal(signInOnly.ok, true);
  if (signInOnly.ok)
    assert.deepEqual(signInOnly.call, {
      tool: 'browser.handoff',
      reason: 'Sign in to github.com in the browser panel.',
      signIn: 'github.com',
    });

  const withMessage = catalog.resolve({
    id: 'h2',
    name: 'browser_handoff',
    input: { activity: 'Handing off GitHub sign-in', message: 'Sign in and generate the token', signIn: 'github.com' },
    providerId: true,
  });
  assert.equal(withMessage.ok, true);
  if (withMessage.ok)
    assert.deepEqual(withMessage.call, {
      tool: 'browser.handoff',
      reason: 'Sign in and generate the token',
      signIn: 'github.com',
    });
});

test('google_propose and google_read normalize singular Gmail aliases and flat message fields', () => {
  const catalog = nativeChatTools(undefined, false, new Set(['google_propose', 'google_read']));
  const resolve = (name: string, input: unknown) => catalog.resolve({ id: 'g1', name, input, providerId: true });

  const singularSend = resolve('google_propose', {
    activity: 'Sending email',
    operation: {
      kind: 'gmail.message.send',
      message: { to: ['ada@example.com'], subject: 'Hello', body: 'Hi Ada' },
    },
  });
  assert.equal(singularSend.ok, true);
  if (singularSend.ok)
    assert.deepEqual(singularSend.call, {
      tool: 'google.propose',
      operation: {
        kind: 'gmail.messages.send',
        message: { to: ['ada@example.com'], subject: 'Hello', body: 'Hi Ada' },
      },
    });

  const flatDraftUpdate = resolve('google_propose', {
    activity: 'Updating draft',
    operation: {
      kind: 'gmail.draft.update',
      draftId: 'draft_123',
      to: ' ada@example.com ',
      cc: 'bo@example.com',
      bcc: null,
      subject: 'Status',
      body: 'All good',
      threadId: null,
    },
  });
  assert.equal(flatDraftUpdate.ok, true);
  if (flatDraftUpdate.ok)
    assert.deepEqual(flatDraftUpdate.call, {
      tool: 'google.propose',
      operation: {
        kind: 'gmail.drafts.update',
        draftId: 'draft_123',
        message: {
          to: ['ada@example.com'],
          cc: ['bo@example.com'],
          subject: 'Status',
          body: 'All good',
        },
      },
    });

  const singularRead = resolve('google_read', {
    activity: 'Listing messages',
    operation: { kind: 'gmail.message.list', q: 'from:ada@example.com' },
  });
  assert.equal(singularRead.ok, true);
  if (singularRead.ok)
    assert.deepEqual(singularRead.call, {
      tool: 'google.read',
      operation: { kind: 'gmail.messages.list', q: 'from:ada@example.com' },
    });

  const calendarRead = resolve('google_read', {
    activity: 'Listing calendar events',
    operation: { kind: 'calendar.events.list', calendarId: 'primary' },
  });
  assert.equal(calendarRead.ok, true);
  if (calendarRead.ok)
    assert.deepEqual(calendarRead.call, {
      tool: 'google.read',
      operation: { kind: 'calendar.events.list', calendarId: 'primary' },
    });

  const unknownKey = resolve('google_propose', {
    activity: 'Sending email',
    operation: {
      kind: 'gmail.messages.send',
      to: 'ada@example.com',
      subject: 'Hello',
      body: 'Hi',
      priority: 'high',
    },
  });
  assert.equal(unknownKey.ok, false);
});

test('google_propose and google_read return schema-derived validation hints', () => {
  const catalog = nativeChatTools(undefined, false, new Set(['google_propose', 'google_read']));
  const resolve = (name: string, input: unknown) => catalog.resolve({ id: 'g2', name, input, providerId: true });

  const unknownKind = resolve('google_propose', {
    activity: 'Replying to message',
    operation: { kind: 'gmail.messages.reply', messageId: 'msg_1' },
  });
  assert.equal(unknownKind.ok, false);
  if (!unknownKind.ok) {
    assert.match(unknownKind.error, /Unknown operation\.kind/);
    assert.match(unknownKind.error, /valid gmail write kinds:/);
    assert.match(unknownKind.error, /gmail\.messages\.send/);
    assert.match(unknownKind.error, /gmail\.drafts\.create/);
    assert.doesNotMatch(unknownKind.error, /gmail\.messages\.list/);
  }

  const missingMessage = resolve('google_propose', {
    activity: 'Sending email',
    operation: { kind: 'gmail.messages.send' },
  });
  assert.equal(missingMessage.ok, false);
  if (!missingMessage.ok) {
    assert.match(missingMessage.error, /For gmail\.messages\.send,/);
    assert.match(missingMessage.error, /message: \{to: string\[\], subject: string, body: string/);
  }

  const missingReadKind = resolve('google_read', {
    activity: 'Reading Google',
    operation: {},
  });
  assert.equal(missingReadKind.ok, false);
  if (!missingReadKind.ok) {
    assert.match(missingReadKind.error, /valid read kinds:/);
    assert.match(missingReadKind.error, /gmail\.messages\.list/);
    assert.doesNotMatch(missingReadKind.error, /gmail\.messages\.send/);
  }

  const wrongTool = resolve('google_read', {
    activity: 'Sending email',
    operation: { kind: 'gmail.messages.send' },
  });
  assert.equal(wrongTool.ok, false);
  if (!wrongTool.ok) {
    assert.match(wrongTool.error, /is a write operation; use google_propose/);
    assert.doesNotMatch(wrongTool.error, /gmail\.drafts\.create/);
  }

  const sheetsAppend = resolve('google_propose', {
    activity: 'Appending rows',
    operation: { kind: 'sheets.values.append' },
  });
  assert.equal(sheetsAppend.ok, false);
  if (!sheetsAppend.ok) {
    assert.match(sheetsAppend.error, /values: \(string\|number\|boolean\|null\)\[\]\[\]/);
    assert.match(sheetsAppend.error, /insertDataOption\?: "INSERT_ROWS"/);
    assert.doesNotMatch(sheetsAppend.error, /OVERWRITE/);
  }

  const sheetsUpdate = resolve('google_propose', {
    activity: 'Updating rows',
    operation: { kind: 'sheets.values.update' },
  });
  assert.equal(sheetsUpdate.ok, false);
  if (!sheetsUpdate.ok) {
    assert.doesNotMatch(sheetsUpdate.error, /requiredVersion/);
  }

  const badDocument = resolve('google_propose', {
    activity: 'Uploading document',
    document: { name: 'Notes' },
  });
  assert.equal(badDocument.ok, false);
  if (!badDocument.ok) {
    assert.match(badDocument.error, /Pass document as \{name, format/);
  }
});
