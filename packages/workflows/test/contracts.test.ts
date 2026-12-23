import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  authoredDefinitionSchema,
  codingBranchSchema,
  ConditionIncomparable,
  definitionSchema,
  evaluateCondition,
  githubTriggerSchema,
  nextStep,
  recordFilterSchema,
  resolveSlackText,
  runCondition,
  saveSchema,
  slackTextOrigin,
  transform,
  triggerSummary,
  waitUntilInstant,
  workflowInboxItemSchema,
  workflowRepositorySchema,
} from '../src/contracts.ts';
import { githubWorkflowPayload } from '../src/github-triggers.ts';
import { resolvePrompt } from '../src/service-helpers.ts';
import { workflowInboxFailureSummary } from '../src/service.ts';

test('a one-off trigger summary names the local date and time', () => {
  assert.equal(
    triggerSummary({ id: 'once', kind: 'once', at: '2026-11-06T15:30:00Z', timezone: 'Asia/Kolkata' }),
    'Once on 6 Nov 2026 at 21:00 (Asia/Kolkata)',
  );
  assert.equal(
    triggerSummary({ id: 'once', kind: 'once', at: '2026-11-06T15:30:00Z' }),
    'Once on 6 Nov 2026 at 15:30 (UTC)',
  );
});

test('a GitHub trigger names only actions its event has, each once', () => {
  const trigger = (events, repositories = ['42']) =>
    githubTriggerSchema.safeParse({ kind: 'github', repositories, events }).success;
  assert.equal(trigger([{ event: 'star' }]), true);
  assert.equal(trigger([{ event: 'star', actions: ['created', 'deleted'] }]), true);
  assert.equal(trigger([{ event: 'star', actions: ['opened'] }]), false);
  assert.equal(trigger([{ event: 'star', actions: ['created', 'created'] }]), false);
  assert.equal(trigger([{ event: 'push', actions: ['created'] }]), false);
  assert.equal(trigger([{ event: 'fork' }]), false);
  assert.equal(trigger([{ event: 'star' }, { event: 'star', actions: ['created'] }]), false);
  assert.equal(
    trigger([
      { event: 'issues', actions: ['opened'] },
      { event: 'pull_request', actions: ['opened'] },
    ]),
    true,
  );
});

test('a GitHub trigger watches listed repositories or every repository of an account, including future ones', () => {
  const trigger = repositories =>
    githubTriggerSchema.safeParse({ kind: 'github', repositories, events: [{ event: 'star' }] }).success;
  assert.equal(trigger({ organizationId: '7', includeFuture: true }), true);
  assert.equal(trigger({ organizationId: '7', includeFuture: false }), false);
  assert.equal(trigger(Array.from({ length: 1000 }, (_, index) => String(index + 1))), true);
  assert.equal(trigger(Array.from({ length: 1001 }, (_, index) => String(index + 1))), false);
  assert.equal(trigger(['42', '42']), false);
  assert.equal(trigger([]), false);
});

test('a workflow accepts many triggers, each with a unique well-formed ID, and no single trigger key', () => {
  const steps = [{ id: 'note', kind: 'transform', fields: { note: { kind: 'literal', value: 'hi' } } }];
  const parse = triggers => definitionSchema.safeParse({ version: 1, name: 'Many', triggers, steps });
  const hourly = id => ({ id, kind: 'interval', minutes: 60 });
  const issues = result => result.error.issues.map(issue => [issue.path, issue.message]);
  assert.equal(parse([]).success, true);
  assert.equal(parse([hourly('hourly'), { id: 'inbound', label: 'Inbound', kind: 'webhook' }]).success, true);
  assert.equal(parse(Array.from({ length: 25 }, (_, index) => hourly(`t${index}`))).success, true);
  assert.deepEqual(issues(parse([hourly('same'), { id: 'same', kind: 'webhook' }])), [
    [['triggers', 1, 'id'], 'Duplicate trigger ID'],
  ]);
  for (const id of ['Upper', '1st', '_x', 'a-b', 'a'.repeat(49)])
    assert.deepEqual(
      parse([hourly(id)]).error.issues.map(issue => issue.path),
      [['triggers', 0, 'id']],
      id,
    );
  assert.equal(parse([hourly('a'.repeat(48))]).success, true);
  assert.equal(
    definitionSchema.safeParse({ version: 1, name: 'Old', trigger: { kind: 'interval', minutes: 60 }, steps }).success,
    false,
  );
});

test('a condition on the starting trigger ID must name a trigger of the workflow', () => {
  const parse = id =>
    definitionSchema.safeParse({
      version: 1,
      name: 'Branch by trigger',
      triggers: [{ id: 'hourly', kind: 'interval', minutes: 60 }],
      steps: [
        {
          id: 'check',
          kind: 'condition',
          when: { left: { kind: 'trigger', path: ['id'] }, op: 'eq', right: { kind: 'literal', value: id } },
          ifMet: ['note'],
          otherwise: [],
        },
        { id: 'note', kind: 'transform', fields: { note: { kind: 'literal', value: 'hi' } } },
      ],
    });
  assert.equal(parse('hourly').success, true);
  assert.deepEqual(
    parse('daily').error.issues.map(issue => [issue.path, issue.message]),
    [[['steps', 0, 'when'], 'No trigger has this ID']],
  );
});

test('saving rejects copied signature and secret headers but stored revisions still parse', () => {
  const webhook = headers => ({
    version: 1,
    name: 'GitHub pushes',
    triggers: [
      {
        id: 'webhook',
        kind: 'webhook',
        payload: { mode: 'raw', dedupe: { source: 'header', name: 'x-github-delivery' }, headers },
      },
    ],
    steps: [{ id: 'note', kind: 'transform', fields: { event: { kind: 'input', path: [] } } }],
  });
  assert.equal(authoredDefinitionSchema.safeParse(webhook(['x-github-event', 'x-github-hook-id'])).success, true);
  for (const header of [
    'x-hub-signature-256',
    'x-hub-signature',
    'stripe-signature',
    'svix-signature',
    'webhook-secret',
    'x-shopify-access-token',
  ]) {
    const authored = authoredDefinitionSchema.safeParse(webhook(['x-github-event', header]));
    assert.equal(authored.success, false, header);
    assert.deepEqual(
      authored.error.issues.map(issue => issue.path),
      [['triggers', 0, 'payload', 'headers', 1]],
    );
    assert.equal(definitionSchema.safeParse(webhook(['x-github-event', header])).success, true, `stored ${header}`);
  }
});

test("no trigger reads an app server's key or request handle", () => {
  const webhook = payload => ({
    version: 1,
    name: 'App calls',
    triggers: [{ id: 'webhook', kind: 'webhook', payload }],
    steps: [{ id: 'note', kind: 'transform', fields: { event: { kind: 'input', path: [] } } }],
  });
  for (const header of ['tulipfarm-app-key', 'tulipfarm-request'])
    for (const payload of [
      { mode: 'raw', dedupe: { source: 'hash' }, headers: ['x-event', header] },
      { mode: 'raw', dedupe: { source: 'header', name: header } },
    ]) {
      assert.equal(authoredDefinitionSchema.safeParse(webhook(payload)).success, false, `authored ${header}`);
      assert.equal(definitionSchema.safeParse(webhook(payload)).success, false, `stored ${header}`);
    }
});

test('saving rejects a nonexistent earlier output field but historical definitions remain readable', () => {
  const source = { id: 'source', kind: 'transform', fields: { total: { kind: 'literal', value: 12 } } };
  const copy = {
    id: 'copy',
    kind: 'transform',
    fields: { total: { kind: 'step', step: 'source', path: ['nonsense'] } },
  };
  const definition = { version: 1, name: 'Output path repro', triggers: [], steps: [source, copy] };
  assert.equal(definitionSchema.safeParse(definition).success, true);
  const saved = saveSchema.safeParse({
    revision: '11111111-1111-4111-8111-111111111111',
    expectedRevision: null,
    definition,
  });
  assert.equal(saved.success, false);
  assert.match(saved.error.issues[0].message, /copy.*source.*nonsense/);
  assert.deepEqual(saved.error.issues[0].path, ['definition', 'steps', 1, 'fields', 'total', 'path']);
});

test('ordered definitions reject forward references and transforms resolve literal input and receipts', () => {
  const step = {
    id: 'result',
    kind: 'transform',
    fields: {
      total: { kind: 'input', path: ['total'] },
      accepted: { kind: 'step', step: 'review', path: ['yes'] },
      label: { kind: 'literal', value: 'Done' },
    },
  };
  assert.deepEqual(transform(step, { total: 12 }, new Map([['review', { yes: true }]])), {
    total: 12,
    accepted: true,
    label: 'Done',
  });
  assert.throws(() => definitionSchema.parse({ version: 1, name: 'Test', triggers: [], steps: [step] }));
  assert.throws(() => transform(step, {}, new Map([['review', { yes: true }]])), /missing-value/);
  assert.equal(
    definitionSchema.parse({
      version: 1,
      name: 'Test',
      triggers: [],
      steps: [{ id: 'review', kind: 'human', prompt: 'Review', timeoutSeconds: 60 }, step],
    }).steps.length,
    2,
  );
});

test('native Slack workflow messages require destination IDs and bounded text mappings', () => {
  const step = {
    id: 'notify',
    kind: 'slack-message',
    destinationId: '7c0b8c7e-4f0e-4e3b-9a52-0d3f1f2b6a11',
    text: { kind: 'input', path: ['values', 'title', 'value'] },
  };
  const parse = step =>
    definitionSchema.safeParse({ version: 1, name: 'Tickets', triggers: [], steps: [step] }).success;
  assert.equal(parse(step), true);
  assert.equal(parse({ ...step, destinationId: 'C12345' }), false);
  for (const value of ['', 'x'.repeat(4001), 12, { kind: 'text', value: 'Title' }])
    assert.equal(parse({ ...step, text: { kind: 'literal', value } }), false);
  assert.equal(parse({ ...step, text: { kind: 'literal', value: 'Ticket created' } }), true);
  assert.equal(parse({ ...step, text: { kind: 'step', step: 'later', path: [] } }), false);
});

test('a Slack message template fills each placeholder from run values and names every value it maps', () => {
  const template = {
    kind: 'template',
    template: '⭐ [{{who}}]({{ url }}) starred **{{repo}}**, {{stars}} stars{{note}}',
    values: {
      who: { kind: 'input', path: ['sender'] },
      url: { kind: 'input', path: ['senderUrl'] },
      repo: { kind: 'input', path: ['repository'] },
      stars: { kind: 'input', path: ['stars'] },
      note: { kind: 'input', path: ['note'] },
    },
  };
  const input = {
    sender: 'octo$&cat',
    senderUrl: 'https://github.com/octocat',
    repository: 'acme/app',
    stars: 12,
    note: null,
  };
  assert.equal(
    resolveSlackText(template, input, new Map()),
    '⭐ [octo$&cat](https://github.com/octocat) starred **acme/app**, 12 stars',
  );
  assert.throws(
    () => resolveSlackText(template, { ...input, stars: { count: 12 } }, new Map()),
    /template-value-not-text/,
  );
  assert.throws(() => resolveSlackText(template, { sender: 'octocat' }, new Map()), /missing-value/);

  const parse = text =>
    definitionSchema.safeParse({
      version: 1,
      name: 'Stars',
      triggers: [],
      steps: [{ id: 'notify', kind: 'slack-message', destinationId: '7c0b8c7e-4f0e-4e3b-9a52-0d3f1f2b6a11', text }],
    }).success;
  assert.equal(parse(template), true);
  assert.equal(parse({ ...template, template: `${template.template} {{missing}}` }), false);
  assert.equal(parse({ ...template, values: { ...template.values, unused: { kind: 'literal', value: 'x' } } }), false);
  assert.equal(
    parse({ ...template, values: { who: { kind: 'step', step: 'later', path: [] } }, template: '{{who}}' }),
    false,
  );
});

test('a decision prompt shows run values as text, marks missing ones and keeps fixed text as it is', () => {
  const from = path => ({ kind: 'input', path });
  const ask = (template, values) => ({ kind: 'template', template, values });
  const input = {
    customer: 'Priya $& Nair',
    amount: 1200,
    urgent: false,
    note: null,
    blank: ' ',
    typed: { kind: 'numeric', value: '42.50' },
    status: { kind: 'single-select', optionId: null },
    labels: { kind: 'multi-select', optionIds: ['new', 'vip'] },
    lines: [{ sku: 'A1' }],
  };
  const show = path => resolvePrompt(ask('{{ value }}', { value: from(path) }), input, new Map());
  assert.equal(
    resolvePrompt(
      ask('Approve a {{amount}} refund for {{who}}?', { amount: from(['amount']), who: from(['customer']) }),
      input,
      new Map(),
    ),
    'Approve a 1200 refund for Priya $& Nair?',
  );
  for (const path of [['note'], ['blank'], ['absent'], ['customer', 'name'], ['status']])
    assert.equal(show(path), '(missing)', path.join('.'));
  assert.equal(show(['urgent']), 'false');
  assert.equal(show(['typed']), '42.50');
  assert.equal(show(['labels']), 'new, vip');
  assert.equal(show(['lines']), '[{"sku":"A1"}]');
  assert.equal(resolvePrompt('Approve {{amount}}?', input, new Map()), 'Approve {{amount}}?');

  const parse = prompt =>
    definitionSchema.safeParse({
      version: 1,
      name: 'Refund',
      triggers: [],
      steps: [{ id: 'approve', kind: 'human', prompt, timeoutSeconds: 86400 }],
    }).success;
  assert.equal(parse('Approve?'), true);
  assert.equal(parse(ask('Approve {{amount}}?', { amount: from(['amount']) })), true);
  assert.equal(parse(ask('Approve {{amount}}?', { other: from(['amount']) })), false);
  assert.equal(parse(ask('Approve {{amount}}?', { amount: { kind: 'step', step: 'later', path: [] } })), false);
});

test('Slack text from code or HTTP output is reviewed unless an agent reply flows into it', () => {
  const agentId = '7c0b8c7e-4f0e-4e3b-9a52-0d3f1f2b6a12';
  const ask = { id: 'ask', kind: 'agent', agentId, prompt: { kind: 'literal', value: 'x' } };
  const fetch = { id: 'fetch', kind: 'http', method: 'GET', url: 'https://example.com/status' };
  const code = input => ({ id: 'format', kind: 'code', language: 'python', source: 'return input', input });
  const origin = (steps, text) =>
    slackTextOrigin(definitionSchema.parse({ version: 1, name: 'Check', triggers: [], steps }), text);
  const from = step => ({ kind: 'step', step, path: [] });
  assert.equal(origin([fetch], from('fetch')), 'reviewed');
  assert.equal(origin([fetch, code(from('fetch'))], from('format')), 'reviewed');
  assert.equal(origin([ask], from('ask')), 'generated');
  assert.equal(origin([ask, code(from('ask'))], from('format')), 'generated');
  assert.equal(
    origin([ask], {
      kind: 'template',
      template: 'Hi {who} {answer}',
      values: { who: { kind: 'input', path: ['sender'] }, answer: from('ask') },
    }),
    'generated',
  );
  assert.equal(origin([fetch], from('missing')), null);
});

test('agent steps use a prior value as a bounded task prompt', () => {
  const agentId = '7c0b8c7e-4f0e-4e3b-9a52-0d3f1f2b6a11';
  const parse = steps => definitionSchema.safeParse({ version: 1, name: 'Agent', triggers: [], steps }).success;
  assert.equal(
    parse([
      {
        id: 'draft',
        kind: 'agent',
        agentId,
        prompt: { kind: 'input', path: ['message'] },
        limits: { toolCalls: 12, activeMilliseconds: 6000, credits: 4 },
      },
      { id: 'copy', kind: 'transform', fields: { reply: { kind: 'step', step: 'draft', path: ['result'] } } },
    ]),
    true,
  );
  assert.equal(
    parse([
      { id: 'draft', kind: 'agent', agentId, prompt: { kind: 'step', step: 'later', path: [] } },
      { id: 'later', kind: 'transform', fields: {} },
    ]),
    false,
  );
  assert.equal(
    parse([
      {
        id: 'draft',
        kind: 'agent',
        agentId,
        prompt: { kind: 'literal', value: 'Reply' },
        limits: { toolCalls: 20001, activeMilliseconds: 6000, credits: 4 },
      },
    ]),
    false,
  );
});

test('coding steps open a pull request by default and accept only plain repositories and branch names', () => {
  const step = definitionSchema.parse({
    version: 1,
    name: 'Fix',
    triggers: [],
    steps: [
      {
        id: 'fix',
        kind: 'coding',
        agent: 'codex',
        repository: { kind: 'literal', value: 'octo/app' },
        prompt: { kind: 'literal', value: 'Fix it' },
      },
    ],
  }).steps[0];
  assert.equal(step.pullRequest, true);
  for (const repository of ['octo/app', 'Octo-1/app.js_x'])
    assert.ok(workflowRepositorySchema.safeParse(repository).success, repository);
  for (const repository of ['octo', 'octo/..', '-octo/app', 'octo/app/extra', 'octo/app b', '../app'])
    assert.equal(workflowRepositorySchema.safeParse(repository).success, false, repository);
  for (const branch of ['main', 'release/2.0', 'fix-1'])
    assert.ok(codingBranchSchema.safeParse(branch).success, branch);
  for (const branch of ['--upload-pack=x', 'a..b', 'a b', '/x', 'x/', 'x.lock', 'a//b'])
    assert.equal(codingBranchSchema.safeParse(branch).success, false, branch);
  const parseWithModel = model =>
    definitionSchema.safeParse({
      version: 1,
      name: 'Fix',
      triggers: [],
      steps: [
        {
          id: 'fix',
          kind: 'coding',
          agent: 'copilot',
          model,
          repository: { kind: 'literal', value: 'octo/app' },
          prompt: { kind: 'literal', value: 'Review PR' },
        },
      ],
    }).success;
  assert.equal(parseWithModel('gemini-4-neon'), true);
  assert.equal(parseWithModel('--flag'), false);
  assert.equal(parseWithModel('bad model'), false);
});

test('HTTP steps require HTTPS, keep credential values out of definitions, and read earlier request values', () => {
  const integrationId = '7c0b8c7e-4f0e-4e3b-9a52-0d3f1f2b6a11';
  const parse = step =>
    definitionSchema.safeParse({
      version: 1,
      name: 'Notify',
      triggers: [],
      steps: [{ id: 'message', kind: 'transform', fields: { text: { kind: 'input', path: ['text'] } } }, step],
    }).success;
  const valid = {
    id: 'notify',
    kind: 'http',
    method: 'POST',
    url: 'https://hooks.example.com/notify',
    headers: { 'x-event': { kind: 'literal', value: 'order-created' } },
    credential: { integrationId, header: 'x-api-key' },
    body: { kind: 'step', step: 'message', path: [] },
  };
  assert.equal(parse(valid), true);
  assert.equal(parse({ ...valid, url: 'http://hooks.example.com/notify' }), false);
  assert.deepEqual(
    definitionSchema
      .safeParse({
        version: 1,
        name: 'Notify',
        triggers: [],
        steps: [{ ...valid, body: undefined, url: 'hooks' }],
      })
      .error?.issues.map(issue => [issue.code, issue.path.join('.')]),
    [['invalid_format', 'steps.0.url']],
    'a malformed URL reports one format issue instead of throwing',
  );
  assert.equal(parse({ ...valid, headers: { authorization: { kind: 'literal', value: 'secret' } } }), false);
  assert.equal(parse({ ...valid, method: 'GET', body: valid.body }), false);
  assert.equal(parse({ ...valid, body: { kind: 'step', step: 'later', path: [] } }), false);
});

test('wait-until steps accept ISO instants or earlier references and delays allow up to 366 days', () => {
  const definition = steps => ({ version: 1, name: 'Wait', triggers: [], steps });
  const parse = steps => definitionSchema.safeParse(definition(steps)).success;
  assert.equal(
    parse([{ id: 'start', kind: 'wait-until', at: { kind: 'literal', value: '2027-01-31T09:00:00+01:00' } }]),
    true,
  );
  assert.equal(parse([{ id: 'start', kind: 'wait-until', at: { kind: 'literal', value: '2027-01-31' } }]), true);
  assert.equal(parse([{ id: 'start', kind: 'wait-until', at: { kind: 'literal', value: 'next tuesday' } }]), false);
  assert.equal(parse([{ id: 'start', kind: 'wait-until', at: { kind: 'literal', value: 1798707600000 } }]), false);
  assert.equal(parse([{ id: 'start', kind: 'wait-until', at: { kind: 'input', path: ['contract', 'start'] } }]), true);
  assert.equal(
    parse([
      { id: 'start', kind: 'wait-until', at: { kind: 'step', step: 'later', path: [] } },
      { id: 'later', kind: 'delay', seconds: 1 },
    ]),
    false,
  );
  assert.equal(parse([{ id: 'pause', kind: 'delay', seconds: 366 * 86400 }]), true);
  assert.equal(parse([{ id: 'pause', kind: 'delay', seconds: 366 * 86400 + 1 }]), false);
  assert.equal(waitUntilInstant('2027-01-31T09:00:00+01:00').toISOString(), '2027-01-31T08:00:00.000Z');
  assert.equal(waitUntilInstant('2027-01-31').toISOString(), '2027-01-31T00:00:00.000Z');
  assert.throws(() => waitUntilInstant('2027-01-31T09:00:00'), /wait-until-invalid/);
  assert.throws(() => waitUntilInstant({ at: '2027-01-31' }), /wait-until-invalid/);
});

test('table steps validate their table, fields, limit and references to earlier steps', () => {
  const tableId = '7c0b8c7e-4f0e-4e3b-9a52-0d3f1f2b6a11',
    fieldId = '1d6f0f5a-2b9e-4c41-8f7a-5e0c4b1a9d22';
  const parse = steps => definitionSchema.safeParse({ version: 1, name: 'Rows', triggers: [], steps }).success;
  const find = {
    id: 'find',
    kind: 'find-rows',
    tableId,
    filters: [{ fieldId, op: 'eq', value: { kind: 'input', path: ['name'] } }],
    limit: 10,
  };
  const update = {
    id: 'close',
    kind: 'update-row',
    tableId,
    row: { kind: 'step', step: 'find', path: ['rows', '0'] },
    fields: { [fieldId]: { kind: 'literal', value: 'Closed' } },
  };
  assert.equal(parse([find, update]), true);
  assert.equal(parse([update, find]), false, 'an update cannot read a row from a later step');
  assert.equal(parse([{ ...find, limit: 51 }]), true);
  assert.equal(parse([{ ...find, limit: 0 }]), false);
  assert.equal(parse([{ ...find, filters: [{ fieldId, op: 'is-null' }] }]), true);
  assert.equal(
    parse([{ ...find, filters: [{ fieldId, op: 'is-null', value: { kind: 'literal', value: 1 } }] }]),
    false,
  );
  assert.equal(
    parse([{ id: 'add', kind: 'create-row', tableId, fields: {} }]),
    false,
    'a create maps at least one field',
  );
  assert.equal(
    parse([
      { id: 'add', kind: 'create-row', tableId, fields: { [fieldId.toUpperCase()]: { kind: 'literal', value: 'x' } } },
    ]),
    false,
    'field IDs are lowercase',
  );
  assert.equal(
    parse([
      { id: 'add', kind: 'create-row', tableId, fields: { [fieldId]: { kind: 'step', step: 'missing', path: [] } } },
    ]),
    false,
  );
});

test('row triggers name one event, watch fields only on updates, and refuse steps that would retrigger them', () => {
  const tableId = '7c0b8c7e-4f0e-4e3b-9a52-0d3f1f2b6a11',
    fieldId = '1d6f0f5a-2b9e-4c41-8f7a-5e0c4b1a9d22',
    otherId = '2e7a1b6c-3c0f-4d52-9a8b-6f1d5c2b0e33';
  const note = { id: 'note', kind: 'transform', fields: { id: { kind: 'input', path: ['recordId'] } } };
  const parse = (trigger, steps = [note]) =>
    definitionSchema.safeParse({
      version: 1,
      name: 'Rows',
      triggers: [{ id: 'row', kind: 'row', tableId, ...trigger }],
      steps,
    }).success;
  assert.equal(parse({ event: 'created' }), true);
  assert.equal(parse({ event: 'deleted' }), true);
  assert.equal(parse({ event: 'updated', fieldIds: [fieldId] }), true);
  assert.equal(parse({ event: 'created', fieldIds: [fieldId] }), false, 'only an update has changed fields to watch');
  assert.equal(parse({ event: 'moved' }), false);
  const create = { id: 'copy', kind: 'create-row', tableId, fields: { [fieldId]: { kind: 'literal', value: 'x' } } };
  const update = {
    id: 'touch',
    kind: 'update-row',
    tableId,
    row: { kind: 'input', path: [] },
    fields: { [fieldId]: { kind: 'literal', value: 'x' } },
  };
  assert.equal(
    parse({ event: 'created' }, [create]),
    false,
    'creating a row in the watched table would start another run',
  );
  assert.equal(
    parse({ event: 'updated' }, [update]),
    false,
    'updating a row in the watched table would start another run',
  );
  assert.equal(
    parse({ event: 'updated', fieldIds: [otherId] }, [update]),
    true,
    'an update to fields the trigger does not watch starts no run',
  );
  assert.equal(parse({ event: 'updated', fieldIds: [fieldId] }, [update]), false);
  assert.equal(parse({ event: 'deleted' }, [create, update]), true, 'no step deletes rows');
  assert.equal(parse({ event: 'created' }, [{ ...create, tableId: otherId }]), true);
});

test('record filters compare text, yes or no and options for equality, numbers and dates in order, and any field for no value', () => {
  const fieldId = '1d6f0f5a-2b9e-4c41-8f7a-5e0c4b1a9d22';
  const parse = filter => recordFilterSchema.safeParse({ fieldId, ...filter }).success;
  assert.equal(parse({ match: 'is', value: { kind: 'text', value: 'Open' } }), true);
  assert.equal(parse({ match: 'gte', value: { kind: 'numeric', value: '1000.50' } }), true);
  assert.equal(parse({ match: 'lt', value: { kind: 'numeric', value: '-3' } }), true);
  assert.equal(
    parse({ match: 'lt', value: { kind: 'numeric', value: '1e5' } }),
    false,
    'numbers are plain decimals, as table values are',
  );
  assert.equal(parse({ match: 'is-not', value: { kind: 'date', value: '2027-01-31' } }), true);
  assert.equal(parse({ match: 'gt', value: { kind: 'timestamp', value: '2027-01-31T09:00:00Z' } }), true);
  assert.equal(parse({ match: 'gt', value: { kind: 'text', value: 'B' } }), false, 'text has no order to compare');
  assert.equal(parse({ match: 'lt', value: { kind: 'boolean', value: true } }), false);
  assert.equal(parse({ match: 'is-empty' }), true);
  assert.equal(parse({ match: 'is-not-empty' }), true);
  assert.equal(
    parse({ match: 'is-empty', value: { kind: 'text', value: 'x' } }),
    false,
    'an empty check takes no value',
  );
});

test('condition steps branch over later steps and only read steps that run whenever they run', () => {
  const parse = steps => definitionSchema.safeParse({ version: 1, name: 'Branch', triggers: [], steps });
  const note = id => ({ id, kind: 'transform', fields: { note: { kind: 'literal', value: id } } });
  const check = (
    branches,
    when = { left: { kind: 'input', path: ['total'] }, op: 'gt', right: { kind: 'literal', value: 100 } },
  ) => ({ id: 'check', kind: 'condition', when, ...branches });
  assert.equal(parse([check({ ifMet: ['big'], otherwise: ['small'] }), note('big'), note('small')]).success, true);
  assert.equal(
    parse([
      check({ ifMet: [], otherwise: ['rest'] }, { left: { kind: 'input', path: ['email'] }, op: 'is-empty' }),
      note('rest'),
    ]).success,
    true,
  );
  assert.equal(
    parse([check({ ifMet: [], otherwise: [] }), note('big')]).success,
    false,
    'a condition names a step to run or skip',
  );
  assert.equal(
    parse([check({ ifMet: ['big'], otherwise: ['big'] }), note('big')]).success,
    false,
    'a step belongs to one branch',
  );
  assert.equal(
    parse([note('big'), check({ ifMet: ['big'], otherwise: [] })]).success,
    false,
    'a branch names later steps',
  );
  assert.equal(parse([check({ ifMet: ['missing'], otherwise: [] }), note('big')]).success, false);
  assert.equal(
    parse([
      check(
        { ifMet: ['big'], otherwise: [] },
        { left: { kind: 'input', path: [] }, op: 'is-empty', right: { kind: 'literal', value: 1 } },
      ),
      note('big'),
    ]).success,
    false,
    'empty checks take no right value',
  );
  const reads = (id, step) => ({ id, kind: 'transform', fields: { copied: { kind: 'step', step, path: [] } } });
  assert.equal(
    parse([check({ ifMet: ['big', 'copy'], otherwise: [] }), note('big'), reads('copy', 'big')]).success,
    true,
    'a step on the same branch reads it',
  );
  assert.equal(
    parse([check({ ifMet: ['big'], otherwise: [] }), note('big'), reads('copy', 'big')]).success,
    false,
    'an unconditional step cannot read a skippable step',
  );
  assert.equal(
    parse([check({ ifMet: ['big'], otherwise: ['copy'] }), note('big'), reads('copy', 'big')]).success,
    false,
    'the other branch cannot read it',
  );
  assert.equal(
    parse([check({ ifMet: ['big'], otherwise: [] }), note('big'), reads('copy', 'check')]).success,
    true,
    'every step can read the condition receipt',
  );
  const nested = {
    id: 'inner',
    kind: 'condition',
    when: { left: { kind: 'input', path: ['rush'] }, op: 'eq', right: { kind: 'literal', value: true } },
    ifMet: ['call'],
    otherwise: [],
  };
  assert.equal(
    parse([check({ ifMet: ['inner', 'big'], otherwise: [] }), nested, note('call'), reads('big', 'call')]).success,
    false,
    'a step outside a nested branch cannot read inside it',
  );
  assert.equal(
    parse([check({ ifMet: ['inner', 'big'], otherwise: [] }), nested, note('call'), reads('big', 'inner')]).success,
    true,
  );
});

test('decide steps validate question sets and allow downstream condition branching', () => {
  const parse = steps => definitionSchema.safeParse({ version: 1, name: 'Triage', triggers: [], steps }).success;
  const decide = {
    id: 'classify',
    kind: 'decide',
    input: { kind: 'input', path: ['body'] },
    questions: {
      urgent: { type: 'noul', question: 'Is this urgent?', criteria: 'Needs same-day response' },
      route: {
        type: 'choice',
        question: 'Which team?',
        criteria: { billing: 'Bill issue', support: 'Technical issue' },
      },
    },
    minConfidence: 0.7,
    onUncertain: 'continue',
  };
  assert.equal(
    parse([
      decide,
      {
        id: 'branch',
        kind: 'condition',
        when: {
          left: { kind: 'step', step: 'classify', path: ['answers', 'urgent', 'noul'] },
          op: 'eq',
          right: { kind: 'literal', value: true },
        },
        ifMet: ['done'],
        otherwise: [],
      },
      { id: 'done', kind: 'transform', fields: { ok: { kind: 'literal', value: true } } },
    ]),
    true,
  );
  assert.equal(parse([{ ...decide, questions: {} }]), false, 'at least one question is required');
  assert.equal(
    parse([
      {
        ...decide,
        questions: { bad: { type: 'choice', question: 'Pick', criteria: { only: 'One option' } } },
      },
    ]),
    false,
    'choice questions require at least two choices',
  );
});

test('conditions compare typed table values, dates and plain JSON, and walk past skipped steps', () => {
  const when = (left, op, right) => ({
    left: { kind: 'literal', value: left },
    op,
    ...(right === undefined ? {} : { right: { kind: 'literal', value: right } }),
  });
  const evaluate = (...args) => evaluateCondition(when(...args), {}, new Map());
  assert.equal(evaluate({ kind: 'numeric', value: '1250.50' }, 'gt', 999), true);
  assert.equal(evaluate({ kind: 'numeric', value: '10' }, 'eq', 10), true);
  assert.equal(evaluate({ kind: 'single-select', optionId: 'open' }, 'ne', 'closed'), true);
  assert.equal(evaluate({ kind: 'text', value: 'Acme' }, 'eq', 'Acme'), true);
  assert.equal(evaluate('2026-10-09', 'lt', '2026-10-09T12:00:00+05:30'), true, 'a date is midnight UTC');
  assert.equal(evaluate('2026-10-09T10:00:00+05:30', 'gt', '2026-10-09T05:00:00Z'), false, 'times compare as instants');
  assert.equal(evaluate('apple', 'lt', 'banana'), true);
  assert.equal(evaluate({ a: [1, 2], b: 1 }, 'eq', { b: 1, a: [1, 2] }), true, 'objects compare by content');
  assert.equal(evaluate('', 'is-empty'), true);
  assert.equal(evaluate([], 'is-empty'), true);
  assert.equal(evaluate({ kind: 'text', value: null }, 'is-empty'), true);
  assert.equal(evaluate(0, 'not-empty'), true);
  assert.equal(
    evaluateCondition({ left: { kind: 'input', path: ['missing'] }, op: 'is-empty' }, {}, new Map()),
    true,
    'a missing value is empty',
  );
  assert.equal(evaluate('9', 'lt', '10'), false, 'plain strings order as text');
  assert.equal(evaluate('00012', 'eq', '12'), false, 'plain strings remain distinct');
  assert.equal(
    evaluate({ kind: 'numeric', value: '250.00' }, 'lt', 1000),
    true,
    'a typed table number compares with a JSON number',
  );
  assert.equal(
    evaluate({ kind: 'numeric', value: '1000000000000000000000' }, 'eq', 1e21),
    true,
    'a JSON exponent number compares with a typed number',
  );
  assert.equal(
    evaluate({ kind: 'numeric', value: '0.0000001' }, 'eq', 1e-7),
    true,
    'a small JSON exponent number compares with a typed number',
  );
  assert.equal(evaluate(1e21, 'eq', 1e21), true, 'JSON exponent numbers compare by value');
  assert.equal(evaluate(-0, 'eq', 0), true);
  assert.equal(evaluate({ kind: 'numeric', value: '-1.5' }, 'lt', -1.25), true);
  assert.equal(
    evaluate({ kind: 'numeric', value: '1234567890123456789012345678901234567891' }, 'gt', {
      kind: 'numeric',
      value: '1234567890123456789012345678901234567890',
    }),
    true,
    'long typed decimals keep their precision',
  );
  assert.equal(
    evaluate('2026-10-09T00:00:00Z', 'eq', '2026-10-09T00:00:00.000Z'),
    true,
    'equal instants are equal whatever their spelling',
  );
  assert.equal(
    evaluate({ kind: 'date', value: '2026-10-09' }, 'eq', { kind: 'timestamp', value: '2026-10-09T00:00:00Z' }),
    true,
  );
  assert.equal(evaluate('2026-10-09T00:00:00Z', 'ne', '2026-10-09T00:00:00.000Z'), false);
  assert.throws(
    () => evaluate({ kind: 'numeric', value: 'twelve' }, 'gt', 5),
    ConditionIncomparable,
    'a malformed table number fails instead of taking a branch',
  );
  assert.throws(() => evaluate({ kind: 'numeric', value: 'twelve' }, 'eq', 5), ConditionIncomparable);
  assert.throws(() => evaluate('10', 'gt', 5), ConditionIncomparable, 'a plain string is not a JSON number');
  assert.throws(() => evaluate('lots', 'gt', 5), ConditionIncomparable);
  assert.throws(() => evaluate(null, 'lt', 5), /condition-values-incomparable/);

  const steps = definitionSchema.parse({
    version: 1,
    name: 'Walk',
    triggers: [],
    steps: [
      { id: 'check', kind: 'condition', when: when(1, 'eq', 1), ifMet: ['inner'], otherwise: ['other'] },
      { id: 'inner', kind: 'condition', when: when(1, 'eq', 2), ifMet: ['deep'], otherwise: [] },
      { id: 'deep', kind: 'transform', fields: {} },
      { id: 'other', kind: 'transform', fields: {} },
      { id: 'last', kind: 'transform', fields: {} },
    ],
  }).steps;
  const at = outputs => nextStep(steps, new Map(outputs))?.step.id ?? null;
  const chose = (matched, ran, skipped) => ({ matched, ran, skipped });
  assert.equal(at([]), 'check');
  assert.equal(at([['check', chose(true, ['inner'], ['other'])]]), 'inner');
  assert.equal(
    at([
      ['check', chose(true, ['inner'], ['other'])],
      ['inner', chose(false, [], ['deep'])],
    ]),
    'last',
  );
  assert.equal(
    at([['check', chose(false, ['other'], ['inner'])]]),
    'other',
    'the steps of a skipped condition are skipped too',
  );
  assert.equal(nextStep(steps, new Map([['check', chose(false, ['other'], ['inner'])]])).index, 3);
  assert.equal(
    at([
      ['check', chose(false, ['other'], ['inner'])],
      ['other', {}],
      ['last', {}],
    ]),
    null,
  );
  assert.deepEqual(runCondition(steps[0], {}, new Map()), { matched: true, ran: ['inner'], skipped: ['other'] });
});

test('a GitHub star run carries the sender profile and the repository star count', () => {
  const body = {
    action: 'created',
    starred_at: '2026-11-07T11:00:00Z',
    repository: { id: 42, full_name: 'acme/app', stargazers_count: 12, private: false },
    sender: { login: 'octocat', html_url: 'https://github.com/octocat' },
  };
  assert.deepEqual(githubWorkflowPayload('star', body), {
    event: 'star',
    action: 'created',
    repository: 'acme/app',
    repositoryPrivate: false,
    sender: 'octocat',
    senderUrl: 'https://github.com/octocat',
    starredAt: '2026-11-07T11:00:00Z',
    stars: 12,
  });
  assert.equal(githubWorkflowPayload('watch', body).stars, 12);
});

test('workflow inbox items validate waiting and action_required entries and format actionable failure summaries', () => {
  const waiting = workflowInboxItemSchema.parse({
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'waiting',
    workflowId: '22222222-2222-4222-8222-222222222222',
    workflowName: 'OSS Listing PRs',
    runId: '11111111-1111-4111-8111-111111111111',
    stepId: 'approve',
    taskId: '33333333-3333-4333-8333-333333333333',
    summary: 'Approve opening a PR on awesome-ai',
    createdAt: '2026-12-07T10:00:00Z',
  });
  assert.equal(waiting.kind, 'waiting');
  const failed = workflowInboxItemSchema.parse({
    id: '44444444-4444-4444-8444-444444444444',
    kind: 'action_required',
    workflowId: '22222222-2222-4222-8222-222222222222',
    workflowName: 'OSS Listing PRs',
    runId: '44444444-4444-4444-8444-444444444444',
    stepId: 'code',
    error: 'coding-push-failed',
    summary: workflowInboxFailureSummary(
      'coding-push-failed',
      'GitHub rejected the push. Set githubSecret to a workspace secret with a GitHub PAT.',
    ),
    createdAt: '2026-12-07T10:05:00Z',
  });
  assert.equal(failed.kind, 'action_required');
  assert.match(failed.summary ?? '', /githubSecret/);
  assert.match(workflowInboxFailureSummary('coding-github-account-required'), /githubSecret/);
  assert.equal(workflowInboxFailureSummary('custom-code'), 'Workflow run failed (custom-code).');
  assert.equal(workflowInboxFailureSummary(null), 'Workflow run failed.');
  assert.equal(workflowInboxFailureSummary('coding-push-failed', 'a'.repeat(600)).length, 500);
});
