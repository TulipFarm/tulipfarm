import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { createTableWithRows, tableDefinition, textField, textValues } from '../../../tables/test/fixture.ts';
import { createProjects } from '../../src/projects.ts';
import { conversationFixture } from '../fixture.ts';

const pg = createRequire(new URL('../../../workspace-storage/package.json', import.meta.url))('pg');
const few = 5;
const many = 45;

type Step = { tool: string; call?: object; result?: unknown; status?: string; id?: string; sources?: unknown[] };

async function historyFixture() {
  const f = await conversationFixture();
  const { workspace: w, store, table } = f;
  const chat = async (steps: Step[], projectId?: string, chatId = randomUUID()) => {
    await store.create(w.id, w.userId, { chatId, commandId: randomUUID(), ...(projectId ? { projectId } : {}) });
    const { turnId } = await store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Go' }],
    });
    for (const [index, step] of steps.entries()) {
      const id = step.id ?? randomUUID();
      await f.db.platform.query(
        `INSERT INTO ${table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, chatId, turnId, index + 1, step.tool, step.status ?? 'completed'],
      );
      await f.db.platform.query(
        `INSERT INTO ${table('tf_conversation_execution_steps')} (call_id,turn_id,call,sources,output) VALUES ($1,$2,$3,$4,$5)`,
        [
          id,
          turnId,
          { tool: step.tool, ...step.call },
          JSON.stringify(step.sources ?? []),
          step.status && step.status !== 'completed'
            ? null
            : { result: step.result === undefined ? {} : step.result, sources: step.sources ?? [] },
        ],
      );
    }
    return chatId;
  };
  const read = async (chatId: string) => {
    const original = pg.Client.prototype.query;
    let queries = 0;
    pg.Client.prototype.query = function (...args: unknown[]) {
      queries++;
      return original.apply(this, args);
    };
    try {
      const history = await store.history(w.id, w.userId, chatId, {});
      return { queries, tools: history.messages.flatMap((message: any) => message.tools ?? []) };
    } finally {
      pg.Client.prototype.query = original;
    }
  };
  return { ...f, chat, read };
}

test('opening a chat takes the same number of queries however many tool steps it has', { timeout: 120000 }, async t => {
  const f = await historyFixture();
  try {
    const { workspace: w, table } = f;
    const member = (await f.db.platform.query(`SELECT id FROM ${table('tf_memberships')} WHERE user_id=$1`, [w.userId]))
      .rows[0].id;
    const team = randomUUID();
    await f.db.platform.query(`INSERT INTO ${table('tf_teams')}(id,name) VALUES($1,'Support')`, [team]);
    const field = textField('Title');
    const definition = tableDefinition({ owningTeamId: team, label: 'Tickets', fields: [field] });
    const tickets = await createTableWithRows({
      db: f.db,
      workspace: w,
      runtime: f.runtime,
      definition,
      records: [{ values: textValues(field, 'Alpha') }],
    });
    const app = async (slug: string, shared: boolean) => {
      const id = randomUUID();
      await f.db.platform.query(
        `INSERT INTO ${table('tf_apps')} (id,kind,slug,title,created_by) VALUES ($1,'public',$2,$2,$3)`,
        [id, slug, member],
      );
      if (shared)
        await f.db.platform.query(
          `INSERT INTO ${table('tf_app_grants')} (app_id,grantee,role,granted_by) VALUES ($1,'workspace','use',$2)`,
          [id, member],
        );
      return id;
    };
    const shared = await app('shared', true);
    const hidden = await app('hidden', false);
    const buildId = (index: number) => index.toString(16).padStart(64, '0');
    for (let index = 0; index < many; index++)
      await f.db.platform.query(
        `INSERT INTO ${table('tf_app_builds')} (id,app_id,commit,recipe,builder,status,requested_by) VALUES ($1,$2,'c','{}','b',$3,$4)`,
        [buildId(index), shared, index % 2 ? 'running' : 'queued', member],
      );
    const workflowId = randomUUID();
    const revision = randomUUID();
    const readable = { kind: 'workflow-definition', workflowId: randomUUID(), revision: randomUUID() };
    await f.db.platform.query('BEGIN');
    await f.db.platform.query(`INSERT INTO ${table('tf_workflows')} (id,revision) VALUES ($1,$2)`, [
      readable.workflowId,
      readable.revision,
    ]);
    await f.db.platform.query(
      `INSERT INTO ${table('tf_workflow_revisions')} (workflow_id,id,definition,author_membership_id) VALUES ($1,$2,$3,$4)`,
      [readable.workflowId, readable.revision, { version: 1, name: 'Digest', triggers: [], steps: [] }, member],
    );
    await f.db.platform.query('COMMIT');
    await f.db.platform.query(
      `INSERT INTO ${table('tf_workflow_grants')} (workflow_id,membership_id,permission) VALUES ($1,$2,'read')`,
      [readable.workflowId, member],
    );
    const catalog = Array.from({ length: many }, (_, index) => ({ handle: `h${index}`, name: `tool ${index}` }));
    const kinds: Record<string, { step: (index: number) => Step; check?: (tools: any[]) => void }> = {
      'mcp.describe': {
        step: index => ({ tool: 'mcp.describe', call: { handle: `h${index}` }, result: { tools: catalog } }),
        check: tools =>
          assert.deepEqual(
            tools.map(tool => tool.presentation.label),
            tools.map((_, index) => `Inspecting tool ${index}`),
          ),
      },
      'mcp.call': {
        step: index => ({ tool: 'mcp.call', call: { handle: `h${index}` }, result: { tools: catalog } }),
        check: tools =>
          assert.deepEqual(
            tools.map(tool => tool.presentation.label),
            tools.map((_, index) => `Calling tool ${index}`),
          ),
      },
      'mcp.call running': { step: () => ({ tool: 'mcp.call', status: 'running' }) },
      'api.request running': { step: () => ({ tool: 'api.request', status: 'running' }) },
      'coding.run running': { step: () => ({ tool: 'coding.run', status: 'running' }) },
      'apps.create': {
        step: index => ({
          tool: 'apps.create',
          result: {
            id: index % 2 ? hidden : index % 4 ? shared.toUpperCase() : shared,
            slug: 'old',
            title: 'old',
            kind: 'public',
          },
        }),
        check: tools =>
          assert.deepEqual(
            tools.map(tool => tool.apps.map((item: any) => item.slug)),
            tools.map((_, index) => (index % 2 ? [] : ['shared'])),
          ),
      },
      'apps.preview.build': {
        step: index => ({
          tool: 'apps.preview.build',
          result: {
            appId: index % 3 ? shared : shared.toUpperCase(),
            slug: 'old',
            title: 'old',
            buildId: buildId(index),
            status: 'succeeded',
          },
        }),
        check: tools =>
          assert.deepEqual(
            tools.map(tool => tool.apps[0].buildStatus),
            tools.map((_, index) => (index % 2 ? 'running' : 'queued')),
          ),
      },
      'workflows.read': {
        step: () => ({ tool: 'workflows.read', result: { workflowId, revision, definition: { name: 'Sync' } } }),
        check: tools => assert.ok(tools.every(tool => tool.workflows.length === 0)),
      },
      'workflows.read with a growing source list': {
        step: index => ({
          tool: 'workflows.read',
          result: { ...readable, definition: { name: 'Digest' } },
          sources: Array.from({ length: index + 1 }, () => readable),
        }),
        check: tools => assert.ok(tools.every(tool => tool.workflows[0]?.name === 'Digest')),
      },
      'archive blocked by a workflow': {
        step: () => ({
          tool: 'tables.propose',
          result: { error: 'workflow-active', workflows: [{ id: workflowId, name: 'Sync' }] },
        }),
        check: tools => assert.ok(tools.every(tool => tool.blockingWorkflows === undefined)),
      },
      'invalid table proposals': {
        step: () => ({ tool: 'tables.propose', result: { error: 'invalid-arguments' } }),
        check: tools =>
          assert.deepEqual(
            tools.map(tool => tool.activityDetail),
            tools.map((_, index) =>
              index === tools.length - 1
                ? 'No review prepared: the request wasn’t valid.'
                : 'Corrected and resubmitted.',
            ),
          ),
      },
      'table proposals': { step: () => ({ tool: 'tables.propose', result: { id: randomUUID(), status: 'pending' } }) },
      'agents.draft': { step: () => ({ tool: 'agents.draft', result: { status: 'pending' } }) },
      'google.status': { step: () => ({ tool: 'google.status', call: { proposalId: randomUUID() } }) },
      'atlassian.execute': { step: () => ({ tool: 'atlassian.execute', call: { proposalId: randomUUID() } }) },
      'github.personal.execute': {
        step: () => ({ tool: 'github.personal.execute', call: { batchId: randomUUID() } }),
      },
      'images.generate': { step: index => ({ tool: 'images.generate', call: { prompt: `cat ${index}`, count: 1 } }) },
      'rows.get': {
        step: () => ({
          tool: 'rows.get',
          call: { tableId: definition.id, expectedAppliedRevision: tickets.revision, recordId: randomUUID() },
          result: null,
          sources: [{ kind: 'table-rows', tableId: definition.id, revision: tickets.revision }],
        }),
        check: tools => assert.ok(tools.every(tool => tool.rowView?.tableId === definition.id)),
      },
    };
    for (const [name, { step, check }] of Object.entries(kinds))
      await t.test(name, async () => {
        const steps = Array.from({ length: many }, (_, index) => step(index));
        await f.read(await f.chat(steps.slice(0, few)));
        const short = await f.read(await f.chat(steps.slice(0, few)));
        const long = await f.read(await f.chat(steps));
        assert.equal(long.tools.length, many);
        check?.(long.tools);
        assert.equal(
          long.queries,
          short.queries,
          `${few} steps took ${short.queries} queries, ${many} took ${long.queries}`,
        );
      });
    await t.test('a project chat', async () => {
      const projectId = randomUUID();
      await createProjects(f.runtime).create(w.id, w.userId, { id: projectId, name: 'Launch' });
      const steps = (chatId: string, count: number): Step[] =>
        Array.from({ length: count }, () => ({
          tool: 'rows.get',
          call: { tableId: definition.id, expectedAppliedRevision: tickets.revision, recordId: randomUUID() },
          result: null,
          sources: [
            { kind: 'private-conversation', conversationId: chatId },
            { kind: 'table-rows', tableId: definition.id, revision: tickets.revision },
          ],
        }));
      const open = async (count: number) => {
        const chatId = randomUUID();
        return f.read(await f.chat(steps(chatId, count), projectId, chatId));
      };
      await open(few);
      const short = await open(few);
      const long = await open(many);
      assert.ok(long.tools.every((tool: any) => tool.rowView?.tableId === definition.id));
      assert.equal(
        long.queries,
        short.queries,
        `${few} steps took ${short.queries} queries, ${many} took ${long.queries}`,
      );
    });
  } finally {
    await f.close();
  }
});
