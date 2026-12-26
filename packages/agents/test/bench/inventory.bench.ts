import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, connect as dial } from 'node:net';
import { performance } from 'node:perf_hooks';
import { loadavg } from 'node:os';
import { test } from 'node:test';
import { Client } from 'pg';
import { withCheckedSources } from '@tulipfarm/access';
import { commonCompatibility, createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { readableReplies } from '@tulipfarm/conversations/source-access';
import { conversationFixture } from '../../../conversations/test/fixture.ts';
import { archivedEvidenceTargets, archivedSinceListed, requireDraftSources } from '../../src/draft-sources.ts';
import { createSavedAgentService } from '../../src/saved-service.ts';
import { readWorkspaceInventory } from '../../src/workspace-inventory.ts';

const number = (name, fallback) => Number(process.env[name] ?? fallback);
const samples = number('BENCH_SAMPLES', 7);
const delay = number('BENCH_DB_DELAY_MS', 1);
const size = {
  tables: number('BENCH_TABLES', 40),
  agents: number('BENCH_AGENTS', 40),
  skills: number('BENCH_SKILLS', 20),
  drafts: number('BENCH_DRAFTS', 1500),
  replies: number('BENCH_REPLIES', 19),
};
const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
const sha = value => createHash('sha256').update(value).digest('hex');

async function slowDatabase(target) {
  const url = new URL(target);
  const port = Number(url.port);
  const server = createServer(client => {
    const upstream = dial(port, url.hostname);
    const forward = (from, to, wait) => {
      from.on('data', chunk => (wait ? setTimeout(() => to.writable && to.write(chunk), wait) : to.write(chunk)));
      from.on('close', () => to.destroy());
      from.on('error', () => to.destroy());
    };
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    forward(client, upstream, delay);
    forward(upstream, client, 0);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  url.port = String((server.address() as { port: number }).port);
  return { connectionString: url.href, close: () => server.close() };
}

test('workspace inventory and agent list', { timeout: 20 * 60 * 1000 }, async () => {
  const f = await conversationFixture();
  const proxy = await slowDatabase(f.db.login(f.workspace));
  const adminUrl = new URL(process.env.TEST_ADMIN_DATABASE_URL!);
  adminUrl.pathname = new URL(f.db.login(f.workspace)).pathname;
  const admin = new Client({ connectionString: adminUrl.href });
  await admin.connect();
  const runtime = createWorkspaceRuntime({
    replicaCount: 1,
    maxPools: 2,
    connectionsPerPool: 4,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: proxy.connectionString }),
  });
  try {
    const w = f.workspace;
    const actor = { kind: 'human' as const, membershipId: w.membershipId, userId: w.userId };
    const team = randomUUID(),
      conversation = randomUUID();
    const sql = (text, values = []) => admin.query(text, values);
    const ids = count => Array.from({ length: count }, () => randomUUID());
    const [tables, agents, skills] = [ids(size.tables), ids(size.agents), ids(size.skills)];
    const soul = sha('soul').slice(0, 40),
      skillRevision = sha('skill');
    const filler = () => randomBytes(3000).toString('base64');
    await sql('SET session_replication_role=replica');
    await sql(`INSERT INTO ${f.table('tf_teams')} (id,name) VALUES ($1,'Bench')`, [team]);
    await sql(`INSERT INTO ${f.table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2)`, [
      actor.membershipId,
      team,
    ]);
    for (const [index, id] of tables.entries()) {
      await sql(
        `INSERT INTO ${f.table('tf_table_catalog')} (id,owning_team_id,physical_table,display_name,target_revision,applied_revision) VALUES ($1,$2,$3,$4,$5,$5)`,
        [id, team, `r_${id.replaceAll('-', '')}`, `Table ${index}`, soul],
      );
      for (const permission of ['table.row.read', 'table.schema.manage'])
        await sql(`INSERT INTO ${f.table('tf_grants')} (team_id,asset_id,permission) VALUES ($1,$2,$3)`, [
          team,
          id,
          permission,
        ]);
    }
    const looked = index => [
      ...Array.from({ length: 6 }, (_, step) => ({
        kind: 'table-schema',
        tableId: tables[(index + step * 5) % tables.length],
        revision: soul,
      })),
      ...(index ? [{ kind: 'agent-definition', agentId: agents[(index - 1) % agents.length], revision: soul }] : []),
    ];
    const draft = async (kind, targetId, sources, outcome) => {
      const id = randomUUID();
      await sql(
        `INSERT INTO ${f.table('tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources) VALUES ($1,$2,$1,$3,$4,$5,$6,$7)`,
        [
          id,
          conversation,
          actor.membershipId,
          actor.userId,
          JSON.stringify({ kind, targetId, input: { instructions: filler() } }),
          sha(id),
          JSON.stringify(sources),
        ],
      );
      if (outcome)
        await sql(
          `INSERT INTO ${f.table('tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome) VALUES ($1,$2,$1,'{}',$3)`,
          [id, actor.membershipId, JSON.stringify(outcome)],
        );
    };
    for (const [index, id] of skills.entries()) {
      await sql(
        `INSERT INTO ${f.table('tf_workspace_skills')} (id,creator_id,saved_revision,active_revision,enabled) VALUES ($1,$2,$3,$3,true)`,
        [id, actor.membershipId, skillRevision],
      );
      await sql(
        `INSERT INTO ${f.table('tf_workspace_skill_revisions')} (skill_id,revision,definition,author_id) VALUES ($1,$2,$3,$4)`,
        [id, skillRevision, { name: `Skill ${index}`, instructions: 'Follow it.' }, actor.membershipId],
      );
      await sql(
        `INSERT INTO ${f.table('tf_workspace_skill_reviews')} (skill_id,revision,reviewer_id) VALUES ($1,$2,$3)`,
        [id, skillRevision, actor.membershipId],
      );
      for (const permission of ['read', 'use'])
        await sql(
          `INSERT INTO ${f.table('tf_skill_person_grants')} (skill_id,membership_id,permission) VALUES ($1,$2,$3)`,
          [id, actor.membershipId, permission],
        );
      await draft('skill', id, looked(0).slice(0, 3), { kind: 'skill', receipt: { savedRevision: skillRevision } });
    }
    await sql(
      `INSERT INTO ${f.table('tf_soul_revisions')} (revision,parent_revision,agent_command_id,bundle_key,bundle_sha256) VALUES ($1,$2,$3,'bench',$4)`,
      [soul, '0'.repeat(40), randomUUID(), sha('bundle')],
    );
    for (const [index, id] of agents.entries()) {
      const command = randomUUID();
      const definition = {
        name: `Agent ${index}`,
        instructions: filler(),
        tools: [],
        skills: [{ id: skills[index % skills.length], revision: skillRevision }],
      };
      const revision = sha(JSON.stringify(definition));
      await sql(
        `INSERT INTO ${f.table('tf_agents')} (id,enabled,owning_team_id,display_name,saved_revision) VALUES ($1,true,$2,$3,$4)`,
        [id, team, `Agent ${index}`, soul],
      );
      await sql(`INSERT INTO ${f.table('tf_agent_definitions')} (agent_id,revision,definition) VALUES ($1,$2,$3)`, [
        id,
        revision,
        definition,
      ]);
      await sql(
        `INSERT INTO ${f.table('tf_agent_commands')} (id,agent_id,membership_id,user_id,request_id,input,status,accepted_revision) VALUES ($1,$2,$3,$4,$1,'{}','accepted',$5)`,
        [command, id, actor.membershipId, actor.userId, soul],
      );
      await sql(
        `INSERT INTO ${f.table('tf_agent_saved_revisions')} (agent_id,soul_revision,definition_revision,projection) VALUES ($1,$2,$3,'{}')`,
        [id, soul, revision],
      );
      await sql(`INSERT INTO ${f.table('tf_agent_grants')} (agent_id,team_id,permission) VALUES ($1,$2,'read')`, [
        id,
        team,
      ]);
      await draft('agent', id, looked(index), { kind: 'agent', receipt: { commandId: command } });
    }
    for (let index = 0; index < size.drafts; index++) {
      const id = randomUUID();
      const kind = ['agent', 'skill', 'row', 'workflow'][index % 4];
      await draft(kind, id, looked(1), index % 3 ? { kind, receipt: { commandId: id, savedRevision: sha(id) } } : null);
      await sql(
        `INSERT INTO ${f.table('tf_agent_commands')} (id,agent_id,membership_id,user_id,request_id,input,status,accepted_revision) VALUES ($1,$2,$3,$4,$1,'{}','accepted',$5)`,
        [id, randomUUID(), actor.membershipId, actor.userId, soul],
      );
    }
    if (process.env.BENCH_SQL) await sql(process.env.BENCH_SQL.replaceAll('{{schema}}', f.table('x').split('.')[0]!));
    await sql('ANALYZE');
    let queries = 0;
    const counted = {
      transaction: (id, range, operation) =>
        runtime.transaction(id, range, async tx => {
          const query = tx.client.query.bind(tx.client);
          tx.client.query = (...args) => {
            queries++;
            return query(...args);
          };
          try {
            return await operation(tx);
          } finally {
            delete (tx.client as { query?: unknown }).query;
          }
        }),
    };
    const nested = tx => ({ transaction: (_id, _range, operation) => operation(tx) });
    const signature = read =>
      sha(
        JSON.stringify([
          read.inventory,
          read.sources.map(source => JSON.stringify(source)).toSorted(),
          Object.values(read.itemSources).map(items => [...(items as Map<string, unknown>)]),
        ]),
      ).slice(0, 12);
    const steps = {
      inventory: async () => {
        const read = await counted.transaction(w.id, commonCompatibility, tx =>
          readWorkspaceInventory(nested(tx), w.id, actor),
        );
        assert.equal(read.inventory?.agents.length, size.agents);
        assert.equal(read.inventory?.skills.length, size.skills);
        assert.ok(read.inventory!.tables.length >= size.tables);
        return signature(read);
      },
      checkpoint: async () => {
        const read = await counted.transaction(w.id, commonCompatibility, tx =>
          withCheckedSources(tx, async () => {
            const listed = await readWorkspaceInventory(nested(tx), w.id, actor);
            const archivedTargets = new Set([
              ...((await archivedEvidenceTargets(tx, actor, conversation, listed.sources)) ?? []),
              ...(await archivedSinceListed(tx, actor, listed.sources)),
            ]);
            await requireDraftSources(tx, actor, listed.sources, undefined, undefined, { archivedTargets });
            return listed;
          }),
        );
        return signature(read);
      },
      history: async () => {
        const replies = ids(size.replies).map(message_id => ({
          message_id,
          sources: [
            { kind: 'private-conversation' as const, conversationId: conversation, snapshot: true as const },
            ...agents.map(agentId => ({ kind: 'agent-definition' as const, agentId, revision: soul })),
            ...tables.map(tableId => ({ kind: 'table-schema' as const, tableId, revision: soul })),
          ],
        }));
        const readable = await counted.transaction(w.id, commonCompatibility, tx =>
          readableReplies(tx, actor, conversation, replies, false),
        );
        assert.equal(readable.size, size.replies);
        return String(readable.size);
      },
      agentsList: async () => {
        const page = await createSavedAgentService(counted).list(w.id, actor, { limit: 100 });
        assert.equal(page.agents.length, size.agents);
        return sha(JSON.stringify(page)).slice(0, 12);
      },
    };
    for (const [name, step] of Object.entries(steps)) {
      if (process.env.BENCH_STEPS && !process.env.BENCH_STEPS.split(',').includes(name)) continue;
      const timings: number[] = [];
      const cpu: number[] = [];
      let result = '';
      for (let sample = 0; sample <= samples; sample++) {
        queries = 0;
        const started = performance.now();
        const before = process.cpuUsage();
        result = await step();
        const used = process.cpuUsage(before);
        if (sample) {
          timings.push(performance.now() - started);
          cpu.push((used.user + used.system) / 1000);
        }
      }
      timings.sort((a, b) => a - b);
      cpu.sort((a, b) => a - b);
      console.log(
        JSON.stringify({
          step: name,
          ...size,
          delay,
          samples,
          queries,
          p50: Math.round(percentile(timings, 0.5)),
          p95: Math.round(percentile(timings, 0.95)),
          cpuP50: Math.round(percentile(cpu, 0.5)),
          load: Number(loadavg()[0].toFixed(1)),
        }),
      );
      if (process.env.BENCH_RESULT) console.log(JSON.stringify({ step: name, result }));
    }
    if (process.env.BENCH_STATEMENTS) {
      const statements = await sql(
        `SELECT calls, round(total_exec_time::numeric) AS total, round(mean_exec_time::numeric,2) AS mean, left(regexp_replace(query,'\\s+|"[^"]*"\\.',' ','g'),260) AS query FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND query LIKE 'SELECT%' ORDER BY total_exec_time DESC LIMIT 14`,
      );
      for (const row of statements.rows) console.log(JSON.stringify(row));
    }
  } finally {
    await runtime.close();
    await admin.end();
    proxy.close();
    await f.close();
  }
});
