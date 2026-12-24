import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { z } from 'zod';
import {
  AccessDenied,
  GitHubChatUnsupported,
  McpEgressDenied,
  SourceAuthorizationUnavailable,
  SourceLimitExceeded,
  TurnSuperseded,
} from '@tulipfarm/access';
import { observeTool } from '@tulipfarm/observability';
import { afterCommit, commonCompatibility, StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import { createFiles } from '@tulipfarm/files';
import { FileError } from '@tulipfarm/files/contracts';
import { createTableService } from '../../../tables/dist/service.js';
import { TableError } from '../../../tables/dist/service-contracts.js';
import { TableValidationError } from '../../../tables/dist/definition.js';
import { WorkflowConflict, createWorkflows } from '../../../workflows/dist/service.js';
import { createConversationExecutor } from '../../src/runtime.ts';
import { conversationFixture } from '../fixture.ts';

test('tool execution returns safe domain recovery, retries reads, and never repeats writes', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const w = f.workspace;
  const chatId = randomUUID();
  await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  const sent = await f.store.send(w.id, w.userId, chatId, {
    commandId: randomUUID(),
    messageId: randomUUID(),
    parts: [{ kind: 'text', text: 'Read and save a file.' }],
  });
  let reads = 0;
  let externalReads = 0;
  let writes = 0;
  const files = createFiles(f.runtime, {
    putIfAbsent: async () => assert.fail('Unexpected file write'),
    read: async () => assert.fail('Unexpected file read'),
    remove: async () => assert.fail('Unexpected file deletion'),
  });
  const tables = createTableService(f.runtime, {}, commonCompatibility);
  const workflows = createWorkflows(f.runtime);
  const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
    const read = await executeTool('files.read', false, async () => {
      if (++reads < 3) throw new StorageUnavailableError('wait_timeout');
      return { result: { content: 'ready' }, sources: [] };
    });
    assert.equal(read.result.content, 'ready');
    const externalRead = await executeTool('workflows.read', true, async () => {
      if (++externalReads < 3) throw new StorageUnavailableError('wait_timeout');
      return { result: { status: 'ready' }, sources: [] };
    });
    assert.equal(externalRead.result.status, 'ready');
    const write = await executeTool('files.create', false, async () => {
      writes++;
      throw new FileError('busy');
    });
    assert.equal(write.result.category, 'Retryable');
    assert.match(write.result.instruction, /check whether it completed/);
    for (const [code, category] of [
      ['not-owner', 'Denied'],
      ['invalid-cursor', 'Validation'],
      ['conflict', 'Conflict'],
    ]) {
      const output = await executeTool('files.list', false, async () => {
        throw new FileError(code);
      });
      assert.equal(output.result.category, category);
      assert.ok(output.result.message);
      assert.ok(output.result.instruction);
    }
    for (const [name, error, category] of [
      ['rows.get', new TableError('table-not-found', 404), 'NotFound'],
      ['rows.create', new TableValidationError('private-value'), 'Validation'],
      ['workflows.draft', new WorkflowConflict('stale-revision'), 'Conflict'],
      ['workflows.draft', new WorkflowConflict('sponsor-access-lost'), 'Denied'],
    ]) {
      const output = await executeTool(name, false, async () => {
        throw error;
      });
      assert.equal(output.result.category, category);
      assert.ok(output.result.instruction);
      assert.doesNotMatch(JSON.stringify(output), /private-value/);
    }
    for (const [name, operation] of [
      ['files.list', () => files.library(w.id, w.userId, {})],
      ['rows.create', () => tables.mutate(w.id, w.userId, {})],
      ['workflows.draft', () => workflows.save(w.id, w.userId, randomUUID(), {})],
    ]) {
      const output = await executeTool(name, false, operation);
      assert.equal(output.result.error, 'invalid-arguments');
      assert.equal(output.result.category, 'Validation');
      assert.ok(output.result.issues.length);
    }
    const stored = await executeTool('rows.get', false, async () => {
      throw new z.ZodError([{ code: 'custom', path: ['internal_blob'], message: 'private-value' }]);
    });
    assert.equal(stored.result.error, 'tool-failed');
    assert.doesNotMatch(JSON.stringify(stored), /internal_blob|private-value/);
    return 'The file was read. Saving is temporarily unavailable.';
  });
  assert.equal(
    await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
    'completed',
  );
  assert.equal(reads, 3);
  assert.equal(externalReads, 3);
  assert.equal(writes, 1);
  assert.deepEqual(
    (await f.store.history(w.id, w.userId, chatId)).messages[0].tools.map(tool => tool.status),
    [
      'completed',
      'completed',
      'failed',
      'blocked',
      'failed',
      'failed',
      'failed',
      'failed',
      'failed',
      'blocked',
      'failed',
      'failed',
      'failed',
      'failed',
    ],
  );
});

test('agent draft validation returns only field paths and codes for repair', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const w = f.workspace;
  const chatId = randomUUID();
  await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  const sent = await f.store.send(w.id, w.userId, chatId, {
    commandId: randomUUID(),
    messageId: randomUUID(),
    parts: [{ kind: 'text', text: 'Prepare a read-only agent.' }],
  });
  const logs = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (line, ...rest) => {
    if (String(line).includes('"chat.agent-draft-validation"')) logs.push(JSON.parse(line));
    return write(line, ...rest);
  });
  let result;
  const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
    result = await executeTool('agents.draft', false, () =>
      observeTool('agents.draft', 'chat', async () => {
        throw new z.ZodError([
          { code: 'custom', path: ['setup', 'enrollment'], message: 'private-value must never leave the validator' },
        ]);
      }),
    );
    return 'Review the agent setup.';
  });
  assert.equal(
    await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
    'completed',
  );
  assert.deepEqual(result.result, {
    error: 'invalid-arguments',
    issues: [{ path: ['setup', 'enrollment'], code: 'custom' }],
    instruction:
      'The draft was not created. Repair only these invalid fields and retry once. Do not repeat completed reads, delegate setup, or broaden permissions.',
  });
  assert.deepEqual(
    logs.map(record => record['error.issues']),
    [['setup.enrollment:custom']],
  );
  assert.doesNotMatch(JSON.stringify([result, logs]), /private-value|must never leave/);
});

test('agent draft domain errors retain safe repair details without exposing diagnostics or widening recovery', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const w = f.workspace;
  const chatId = randomUUID();
  await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  const sent = await f.store.send(w.id, w.userId, chatId, {
    commandId: randomUUID(),
    messageId: randomUUID(),
    parts: [{ kind: 'text', text: 'Prepare an agent for review.' }],
  });
  const details = {
    reason: 'enrolled-team-grant-incompatible',
    assetId: randomUUID(),
    permission: 'table.row.read',
    compatibleTeams: [{ id: randomUUID(), name: 'Operations' }],
  };
  const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
    for (const code of ['agent-table-access-unavailable', 'agent-team-assignment-required', 'draft-stale', 'unknown']) {
      const output = await executeTool('agents.draft', false, async () => {
        throw Object.assign(new Error('private diagnostic'), {
          name: 'AgentError',
          code,
          details: { ...details, diagnostic: 'private-value' },
        });
      });
      if (code === 'unknown') {
        assert.equal(output.result.error, 'tool-failed');
        assert.equal(output.result.repairable, undefined);
      } else {
        assert.equal(output.result.error, code);
        assert.equal(output.result.repairable, true);
        assert.deepEqual(output.result.details, details);
        assert.match(output.result.instruction, /agents.context/);
        assert.match(output.result.instruction, /once/);
      }
      assert.doesNotMatch(JSON.stringify(output), /private diagnostic|private-value/);
    }
    const unrelated = await executeTool('tables.propose', false, async () => {
      throw Object.assign(new Error('private diagnostic'), { name: 'AgentError', code: 'draft-stale' });
    });
    assert.equal(unrelated.result.error, 'tool-failed');
    assert.equal(unrelated.result.repairable, undefined);
    const denied = await executeTool('agents.draft', false, async () => {
      throw Object.assign(new Error('private diagnostic'), {
        name: 'AgentError',
        code: 'agent-table-access-unavailable',
        details: { ...details, reason: 'requester-access-denied', compatibleTeams: [] },
      });
    });
    assert.equal(denied.result.error, 'agent-table-access-unavailable');
    assert.equal(denied.result.repairable, false);
    assert.match(denied.result.instruction, /Do not retry/);
    return 'The draft could not be prepared.';
  });
  assert.equal(
    await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
    'completed',
  );
  assert.deepEqual(
    (await f.store.history(w.id, w.userId, chatId)).messages[0].tools.map(tool => tool.status),
    ['blocked', 'blocked', 'failed', 'failed', 'failed', 'blocked'],
  );
});

test('skill failures name safe causes, offer recovery, and retain failed activity', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Create a weekly summary skill.' }],
    });
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      for (const [failure, code, words] of [
        [
          Object.assign(new Error('private diagnostic'), { name: 'SkillPackageError', code: 'invalid-package' }),
          'invalid-package',
          /name, description, or instructions/,
        ],
        [
          Object.assign(new Error('private diagnostic'), { name: 'SkillPackageError', code: 'package-unavailable' }),
          'package-unavailable',
          /no longer available/i,
        ],
        [
          Object.assign(new Error('private diagnostic'), { name: 'SkillPackageError', code: 'private-value' }),
          'tool-failed',
          /could not/i,
        ],
        [new Error('private diagnostic'), 'tool-failed', /could not/i],
        [z.string().safeParse(42).error, 'invalid-arguments', /invalid fields/],
        [new AccessDenied(), 'access-denied', /uses a source that skills can't include/],
        [
          new SourceAuthorizationUnavailable(),
          'source-unavailable',
          /access to one of its sources can't be checked right now/,
        ],
      ]) {
        const output = await executeTool('skills.draft', false, async () => {
          throw failure;
        });
        assert.equal(output.result.error, code);
        assert.match(output.result.instruction, words);
        assert.match(output.result.instruction, /try again/i);
        assert.match(output.result.instruction, /Create manually/);
        assert.doesNotMatch(JSON.stringify(output), /private diagnostic|private-value|unconfirmed reason/);
      }
      return 'The skill could not be prepared. Retry, or use Create manually on the Skills page.';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    assert.deepEqual(
      (await f.store.history(w.id, w.userId, chatId)).messages[0].tools.map(tool => tool.status),
      [...Array(5).fill('failed'), 'blocked', 'blocked'],
    );
  } finally {
    await f.close();
  }
});

test('skill reads retry a transient storage failure twice, but never retry a denial', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Read the skill authoring guide.' }],
    });
    let attempts = 0,
      denied = 0,
      exhausted = 0;
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      const read = await executeTool('skills.read', false, async () => {
        if (++attempts < 3) throw new StorageUnavailableError('wait_timeout');
        return { result: { instructions: 'Draft a procedure for review.' }, sources: [] };
      });
      assert.match(read.result.instructions, /Draft/);
      const refused = await executeTool('skills.read', false, async () => {
        denied++;
        throw new AccessDenied();
      });
      assert.equal(refused.result.error, 'internal-error');
      const failed = await executeTool('skills.read', false, async () => {
        exhausted++;
        throw new StorageUnavailableError('wait_timeout');
      });
      assert.equal(failed.result.error, 'skill-storage-unavailable');
      assert.match(failed.result.instruction, /try again/);
      return 'The guide was read. The later reads failed.';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    assert.equal(attempts, 3);
    assert.equal(exhausted, 3);
    assert.equal(denied, 1);
    assert.deepEqual(
      (await f.store.history(w.id, w.userId, chatId)).messages[0].tools.map(tool => tool.status),
      ['completed', 'blocked', 'failed'],
    );
  } finally {
    await f.close();
  }
});

test('generic tool failures do not instruct the model to infer missing permissions', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Prepare a resource proposal' }],
    });
    await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET role='member' WHERE id=$1`, [w.membershipId]);
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      const generic = await executeTool('tables.propose', false, async () => {
        throw new Error('private diagnostic');
      });
      assert.equal(generic.result.error, 'tool-failed');
      assert.match(generic.result.instruction, /not evidence of a permission denial/);
      assert.match(generic.result.instruction, /do not state or guess anything it would have returned/);
      assert.doesNotMatch(JSON.stringify(generic), /private diagnostic/);
      const lookup = await executeTool('members.find', false, async () => {
        throw new Error('private diagnostic');
      });
      assert.match(lookup.result.instruction, /do not state or guess anything it would have returned/);
      assert.match(lookup.result.instruction, /Members and Teams pages/);
      const denied = await executeTool('tables.propose', false, async () => {
        throw new AccessDenied();
      });
      assert.equal(denied.result.error, 'access-denied');
      assert.match(denied.result.instruction, /request was denied/);
      return 'The first failure has an unconfirmed cause. The second request was denied.';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    const history = await f.store.history(w.id, w.userId, chatId);
    assert.deepEqual(
      history.messages[0].tools.map(tool => tool.status),
      ['failed', 'failed', 'blocked'],
    );
  } finally {
    await f.close();
  }
});

test('an Admin is never told a failed tool lacked access, and a denial for one is logged as a TulipFarm fault', async t => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Import the attached file' }],
    });
    const lines = [];
    const write = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, 'write', (line, ...rest) => {
      if (String(line).includes('"chat.admin-access-denied"')) lines.push(JSON.parse(line));
      return write(line, ...rest);
    });
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      const denied = await executeTool('tables.propose', false, async () => {
        throw new AccessDenied();
      });
      assert.equal(denied.result.error, 'internal-error');
      assert.match(denied.result.instruction, /problem on our side, not missing access/);
      assert.match(denied.result.instruction, /Do not mention access, permissions, roles or admins/);
      assert.doesNotMatch(denied.result.instruction, /request was denied|ask a workspace admin/);
      const failed = await executeTool('tables.propose', false, async () => {
        throw new Error('private diagnostic');
      });
      assert.match(failed.result.instruction, /never say or imply that they lack access/);
      return 'This step failed because of a problem in TulipFarm.';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    t.mock.restoreAll();
    assert.deepEqual(
      lines.map(line => [line.tool, line['error.code'], line.level]),
      [['tables.propose', 'admin-access-denied', 'error']],
    );
  } finally {
    await f.close();
  }
});

test('an MCP egress refusal tells the model why and is not logged as an Admin access fault', async t => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Search the web for this' }],
    });
    const lines = [];
    const write = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, 'write', (line, ...rest) => {
      if (String(line).includes('"call_failed"')) lines.push(JSON.parse(line));
      return write(line, ...rest);
    });
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      const denied = await executeTool('web.search', true, async () => {
        throw new McpEgressDenied();
      });
      assert.equal(denied.result.error, 'mcp-egress-denied');
      assert.match(denied.result.instruction, /data from a connected MCP integration/);
      assert.match(denied.result.instruction, /not missing access and not a fault/);
      assert.match(denied.result.instruction, /do not repeat this call/);
      assert.doesNotMatch(denied.result.instruction, /problem on our side|request was denied|ask a workspace admin/);
      return 'Web search is unavailable in this reply.';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    t.mock.restoreAll();
    assert.deepEqual(
      lines.map(line => [line.operation, line.outcome, line['error.type'], line['error.code']]),
      [['web.search', 'blocked', 'McpEgressDenied', 'mcp-egress-denied']],
    );
    const history = await f.store.history(w.id, w.userId, chatId);
    assert.deepEqual(
      history.messages[0].tools.map(tool => tool.status),
      ['blocked'],
    );
  } finally {
    await f.close();
  }
});

test('a refusal with a known reason tells an Admin the reason and is not logged as an Admin access fault', async t => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Carry on with the plan' }],
    });
    const lines = [];
    const write = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, 'write', (line, ...rest) => {
      if (/"event":"call_(?:failed|completed)"/.test(String(line)) && String(line).includes('"category":"tool"'))
        lines.push(JSON.parse(line));
      return write(line, ...rest);
    });
    const refusals = [
      ['rows.list', new SourceLimitExceeded(), 'source-limit', /more sources than one reply can use/],
      ['plans.read', new TurnSuperseded(), 'turn-superseded', /newer message/],
      ['github.personal.read', new GitHubChatUnsupported(), 'github-chat-unsupported', /Slack/],
    ];
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      for (const [tool, error, code, reason] of refusals) {
        const denied = await executeTool(tool, false, async () => {
          throw error;
        });
        assert.equal(denied.result.error, code);
        assert.equal(denied.result.category, 'Denied');
        assert.match(denied.result.instruction, reason);
        assert.match(denied.result.instruction, /not missing access and not a fault/);
        assert.match(denied.result.instruction, /do not repeat this call/);
        assert.doesNotMatch(denied.result.instruction, /problem on our side|request was denied|ask a workspace admin/);
      }
      return 'That step was not run.';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    t.mock.restoreAll();
    assert.deepEqual(
      lines.map(line => [line.level, line.operation, line.outcome, line['error.code']]),
      [
        ['error', 'rows.list', 'blocked', 'source-limit'],
        ['info', 'plans.read', 'stopped', 'turn-superseded'],
        ['error', 'github.personal.read', 'blocked', 'github-chat-unsupported'],
      ],
    );
    const history = await f.store.history(w.id, w.userId, chatId);
    assert.deepEqual(
      history.messages[0].tools.map(tool => tool.status),
      ['blocked', 'blocked', 'blocked'],
    );
  } finally {
    await f.close();
  }
});

test('a tool denial that also denies its receipt guard returns to the model instead of failing the reply', async t => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Read my GitHub issues' }],
    });
    let denied = false;
    const runtime = {
      transaction: (id, range, action) =>
        f.runtime.transaction(id, range, tx =>
          action({
            ...tx,
            client: {
              query: async (sql, values) => {
                if (denied && sql.includes('AND sequence = $2 AND id <> $3')) throw new AccessDenied();
                return tx.client.query(sql, values);
              },
            },
          }),
        ),
    };
    const lines = [];
    t.mock.method(process.stdout, 'write', line => {
      lines.push(String(line));
      return true;
    });
    const executor = createConversationExecutor(runtime, async ({ executeTool }) => {
      const output = await executeTool('github.personal.read', false, async () => {
        denied = true;
        throw new AccessDenied();
      });
      denied = false;
      assert.equal(output.result.error, 'internal-error');
      return 'GitHub denied that read.';
    });
    const outcome = await executor.process({
      workspaceId: w.id,
      conversationId: chatId,
      turnId: sent.turnId,
      generation: 0,
    });
    t.mock.restoreAll();
    assert.equal(outcome, 'completed');
    assert.equal(
      lines.some(line => line.includes('"conversation.reply"')),
      false,
    );
    const history = await f.store.history(w.id, w.userId, chatId);
    assert.deepEqual(
      history.messages[0].tools.map(tool => tool.status),
      ['blocked'],
    );
  } finally {
    t.mock.restoreAll();
    await f.close();
  }
});

test('a denied reply fails without retrying and logs the stage where the denial escaped', async t => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Private request text' }],
    });
    const lines = [];
    t.mock.method(process.stdout, 'write', line => {
      lines.push(String(line));
      return true;
    });
    const executor = createConversationExecutor(f.runtime, async () => {
      throw new AccessDenied();
    });
    const outcome = await executor.process({
      workspaceId: w.id,
      conversationId: chatId,
      turnId: sent.turnId,
      generation: 0,
    });
    t.mock.restoreAll();
    assert.equal(outcome, 'failed');
    const history = await f.store.history(w.id, w.userId, chatId);
    const { stats, ...turn } = history.messages[0].turn;
    assert.equal(stats.model, 'claude-sonnet');
    assert.deepEqual(turn, {
      id: sent.turnId,
      status: 'failed',
      generation: 1,
      epoch: 1,
      errorCode: 'access-denied',
    });
    const failure = lines.map(line => JSON.parse(line)).find(record => record.operation === 'conversation.reply');
    assert.equal(failure['error.type'], 'AccessDenied');
    assert.equal(failure['error.stage'], 'model');
    assert.doesNotMatch(JSON.stringify(failure), new RegExp(`Private request text|${chatId}|${sent.turnId}`));
  } finally {
    t.mock.restoreAll();
    await f.close();
  }
});

test('each failed chat tool emits one call_failed record', async t => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Send a Slack message' }],
    });
    const lines = [];
    const write = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, 'write', (line, ...rest) => {
      if (String(line).includes('"call_failed"')) lines.push(JSON.parse(line));
      return write(line, ...rest);
    });
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      await executeTool('slack.message.send', false, () =>
        observeTool('slack.message.send', 'chat', async () => {
          throw new AccessDenied();
        }),
      );
      await executeTool('tables.propose', false, async () => {
        throw new Error('private diagnostic');
      });
      return 'Both tools failed.';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    t.mock.restoreAll();
    const tools = lines.filter(line => line.category === 'tool');
    assert.deepEqual(
      tools.map(line => [line.tool, line.outcome, line['error.type'], typeof line.duration_ms]),
      [
        ['slack.message.send', 'error', 'AccessDenied', 'number'],
        ['tables.propose', 'error', 'Error', 'undefined'],
      ],
    );
  } finally {
    await f.close();
  }
});

test('an unverifiable source retries the reply and logs its classification', async t => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Private request text' }],
    });
    const lines = [];
    t.mock.method(process.stdout, 'write', line => {
      lines.push(String(line));
      return true;
    });
    const unavailable = Object.assign(new SourceAuthorizationUnavailable(), { code: 'github-rate-limited' });
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      const refused = await executeTool('tables.propose', false, async () => {
        throw unavailable;
      });
      assert.equal(refused.result.error, 'source-unavailable');
      assert.match(refused.result.instruction, /not a permission denial/);
      throw unavailable;
    });
    const outcome = await executor.process({
      workspaceId: w.id,
      conversationId: chatId,
      turnId: sent.turnId,
      generation: 0,
    });
    t.mock.restoreAll();
    assert.equal(outcome, 'retry');
    const history = await f.store.history(w.id, w.userId, chatId);
    assert.deepEqual(
      history.messages[0].tools.map(tool => tool.status),
      ['blocked'],
    );
    assert.equal(history.messages[0].turn.errorCode, 'github-rate-limited');
    const failure = lines.map(line => JSON.parse(line)).find(record => record.operation === 'conversation.reply');
    assert.equal(failure['error.code'], 'github-rate-limited');
    assert.equal(failure['error.stage'], 'model');
  } finally {
    t.mock.restoreAll();
    await f.close();
  }
});

test('a camelCase tool name runs and is saved', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Open the linked row' }],
    });
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      await executeTool('rows.resolveReference', false, async () => ({ result: { rows: [] }, sources: [] }), [], {
        tool: 'rows.resolveReference',
      });
      return 'Found no linked rows.';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    const saved = await f.db.platform.query(
      `SELECT tool, status FROM ${f.table('tf_conversation_tool_calls')} WHERE turn_id=$1`,
      [sent.turnId],
    );
    assert.deepEqual(saved.rows, [{ tool: 'rows.resolveReference', status: 'completed' }]);
  } finally {
    await f.close();
  }
});

test('an unavailable tool name ends the reply without a retry and logs its code', async t => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Private request text' }],
    });
    const lines = [];
    t.mock.method(process.stdout, 'write', line => {
      lines.push(String(line));
      return true;
    });
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      await executeTool('Rows.list', false, () => assert.fail('An unavailable tool executed'));
      return 'Unreachable.';
    });
    const outcome = await executor.process({
      workspaceId: w.id,
      conversationId: chatId,
      turnId: sent.turnId,
      generation: 0,
    });
    t.mock.restoreAll();
    assert.equal(outcome, 'failed');
    const history = await f.store.history(w.id, w.userId, chatId);
    assert.equal(history.messages[0].turn.errorCode, 'tool-unavailable');
    const failure = lines.map(line => JSON.parse(line)).find(record => record.operation === 'conversation.reply');
    assert.equal(failure['error.code'], 'tool-unavailable');
  } finally {
    t.mock.restoreAll();
    await f.close();
  }
});

test('caught SQL errors inside bound runtime transactions roll back only their savepoint and keep the tool receipt healthy', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Inspect and update a table' }],
    });
    const committed: string[] = [];
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      const output = await executeTool('tables.propose', false, async context => {
        const failed = await context.runtime
          .transaction(w.id, commonCompatibility, async tx => {
            afterCommit(tx.client, () => {
              committed.push('rolled-back');
            });
            await tx.client.query('SELECT ($1::text), (gen_random_uuid() = $1)', [randomUUID()]);
            return 'unexpected';
          })
          .catch(() => null);
        assert.equal(failed, null);
        const [first, second] = await Promise.all([
          context.runtime.transaction(w.id, commonCompatibility, async tx => {
            const [nestedFailed, nestedOk] = await Promise.all([
              context.runtime
                .transaction(w.id, commonCompatibility, async nestedTx => {
                  afterCommit(nestedTx.client, () => {
                    committed.push('nested-rolled-back');
                  });
                  await nestedTx.client.query('SELECT 1 / 0');
                  return 'unexpected';
                })
                .catch(() => 'recovered-nested'),
              context.runtime.transaction(w.id, commonCompatibility, async nestedTx => {
                afterCommit(nestedTx.client, () => {
                  committed.push('nested-ok');
                });
                const nestedRow = (await nestedTx.client.query('SELECT 3 AS ok')).rows[0];
                return nestedRow.ok;
              }),
            ]);
            const row = (await tx.client.query('SELECT 1 AS ok')).rows[0];
            return { nestedFailed, nestedOk, ok: row.ok };
          }),
          context.runtime.transaction(w.id, commonCompatibility, async tx => {
            afterCommit(tx.client, () => {
              committed.push('sibling-ok');
            });
            const row = (await tx.client.query('SELECT 2 AS ok')).rows[0];
            return row.ok;
          }),
        ]);
        assert.deepEqual(first, { nestedFailed: 'recovered-nested', nestedOk: 3, ok: 1 });
        assert.equal(second, 2);
        return { result: { error: 'table-not-found', tables: [] }, sources: [] };
      });
      assert.equal(output.result.error, 'table-not-found');
      return 'Recovered cleanly from missing table.';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    assert.deepEqual(committed, ['nested-ok', 'sibling-ok']);
    const history = await f.store.history(w.id, w.userId, chatId);
    assert.deepEqual(
      history.messages[0].tools.map(tool => tool.status),
      ['completed'],
    );
  } finally {
    await f.close();
  }
});

test('schema.inspect, schema.status, and schema.context retry transient storage failures as read-only tools', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Inspect schema details' }],
    });
    const attempts = new Map<string, number>();
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      for (const tool of ['schema.inspect', 'schema.status', 'schema.context'] as const) {
        const output = await executeTool(tool, false, async () => {
          const count = (attempts.get(tool) ?? 0) + 1;
          attempts.set(tool, count);
          if (count < 2) throw new StorageUnavailableError('wait_timeout');
          return { result: { tool, ok: true }, sources: [] };
        });
        assert.deepEqual(output.result, { tool, ok: true });
      }
      return 'Inspected all schema tools.';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'completed',
    );
    assert.deepEqual(Object.fromEntries(attempts), {
      'schema.inspect': 2,
      'schema.status': 2,
      'schema.context': 2,
    });
  } finally {
    await f.close();
  }
});
