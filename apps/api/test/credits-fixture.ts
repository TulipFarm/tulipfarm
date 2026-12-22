import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import Fastify from 'fastify';
import { fixture } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { reserveCredits, settleCredits } from '@tulipfarm/workspace-storage/credits';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { registerCredits } from '../src/credits.ts';
import { registerExtension } from '@tulipfarm/extensions';
import { creditAccountExtension } from '@tulipfarm/workspace-storage/credit-account';

await registerExtension(creditAccountExtension, { app: 'worker', env: {} });

export async function withCredits(run) {
  const db = await fixture();
  let runtime, app;
  try {
    await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
    const stream = await workspaceTableMigrations();
    const w = await db.create(stream);
    const table = name => `"${w.names.schema}".${name}`;
    const admin = { id: w.userId, membershipId: w.membershipId };
    const alice = { id: randomUUID(), membershipId: randomUUID() };
    const bob = { id: randomUUID(), membershipId: randomUUID() };
    for (const person of [alice, bob])
      await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
        person.membershipId,
        person.id,
      ]);
    const agent = async (name, readers) => {
      const id = randomUUID(),
        revision = randomUUID().replaceAll('-', '').repeat(2),
        activation = randomUUID();
      await db.platform.query(`INSERT INTO ${table('tf_agents')} (id,display_name) VALUES ($1,$2)`, [id, name]);
      await db.platform.query(
        `INSERT INTO ${table('tf_agent_definitions')} (agent_id,revision,definition) VALUES ($1,$2,'{}')`,
        [id, revision],
      );
      await db.platform.query(
        `INSERT INTO ${table('tf_agent_activations')} (id,agent_id,definition_revision,scope) VALUES ($1,$2,$3,'[]')`,
        [activation, id, revision],
      );
      for (const reader of readers)
        await db.platform.query(
          `INSERT INTO ${table('tf_agent_person_grants')} (agent_id,membership_id,permission) VALUES ($1,$2,'read')`,
          [id, reader.membershipId],
        );
      return { id, revision, activation };
    };
    const shared = await agent('Shared helper', [alice, bob]);
    const revoked = await agent('Revoked helper', []);
    const chat = async person => {
      const id = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_conversations')} (id,owner_user_id,owner_membership_id) VALUES ($1,$2,$3)`,
        [id, person.id, person.membershipId],
      );
      return id;
    };
    const delegated = async (person, on) => {
      const id = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_agent_runs')} (id,agent_id,activation_id,definition_revision,kind,user_id,membership_id,scope) VALUES ($1,$2,$3,$4,'delegated',$5,$6,'[]')`,
        [id, on.id, on.activation, on.revision, person.id, person.membershipId],
      );
      return id;
    };
    const task = async person => {
      const id = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_agent_tasks')} (id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id) VALUES ($1,$2,$3,$4,$5,$6,'[]','[]','{}',$1)`,
        [id, person.id, person.membershipId, shared.id, shared.activation, shared.revision],
      );
      return id;
    };
    const scheduled = async person => {
      const id = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_agent_runs')} (id,agent_id,activation_id,definition_revision,kind,status,scope,sponsor_membership_id) VALUES ($1,$2,$3,$4,'scheduled','completed','[]',$5)`,
        [id, shared.id, shared.activation, shared.revision, person.membershipId],
      );
      return id;
    };
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 30,
      connectionsPerPool: 3,
      resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
    });
    const spend = async (flowId, activity, agentId, settle = true) => {
      const id = randomUUID();
      await runtime.transaction(w.id, { minimum: 1, maximum: stream.length }, tx =>
        reserveCredits(tx, {
          id,
          flowId,
          modelId: 'fixture-model',
          agentId,
          activity,
          providerPicoUsd: '1000000000',
          pricingRevision: 'fixture-v1',
        }),
      );
      if (settle)
        await runtime.transaction(w.id, { minimum: 1, maximum: stream.length }, tx =>
          settleCredits(tx, id, '1000000000'),
        );
    };
    const auth = {
      api: {
        getSession: async ({ headers }) => {
          const id = headers.get('x-test-user');
          return id ? { user: { id } } : null;
        },
      },
    };
    app = Fastify();
    registerCredits(app, { runtime, auth });
    await run({
      app,
      w,
      admin,
      alice,
      bob,
      shared,
      chat,
      delegated,
      task,
      spend,
      revoked,
      scheduled,
      db,
      table,
      runtime,
      stream,
    });
  } finally {
    await app?.close();
    await runtime?.close();
    await db.close();
  }
}
