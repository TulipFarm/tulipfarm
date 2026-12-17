import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createTableProposalCompletionTelemetry } from '../src/execution.ts';
import type { TableRuntime } from '../src/service-store.ts';

function proposalManifest(workspaceId: string, userId: string, plans: Array<{ tableId: string; before: unknown }>) {
  const proposalId = randomUUID();
  const teamId = randomUUID();
  const fieldId = randomUUID();
  return {
    version: 1,
    id: proposalId,
    workspaceId,
    requester: { kind: 'human', userId, membershipId: randomUUID() },
    conversationId: randomUUID(),
    turnId: randomUUID(),
    sources: [],
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    plans: plans.map(({ tableId, before }) => {
      const target = {
        formatVersion: 2,
        id: tableId,
        owningTeamId: teamId,
        label: 'Test Table',
        fields: [{ id: fieldId, kind: 'text', label: 'Name', required: true, maxLength: 200 }],
        uniqueKeys: [],
      };
      return {
        input: {
          kind: 'schema',
          tableId,
          dependsOn: [],
          expectedRevision: before ? 'a'.repeat(40) : null,
          target,
          transforms: { outputs: [] },
        },
        before,
        after: target,
        effectCount: 0,
        effectsDigest: '0'.repeat(64),
        freshnessDigest: '0'.repeat(64),
        audience: null,
        importSources: [],
      };
    }),
  };
}

function fakeRuntime(manifest: unknown, appliedTableIds: string[]): TableRuntime {
  return {
    async transaction(_workspaceId, _compatibility, action) {
      const tx = {
        schema: 'ws_test',
        commonVersion: 1,
        client: {
          async query(sql: string) {
            if (sql.includes('FROM "ws_test"."tf_table_proposals"')) {
              return manifest ? { rowCount: 1, rows: [{ manifest }] } : { rowCount: 0, rows: [] };
            }
            if (sql.includes('FROM "ws_test"."tf_table_executions"')) {
              return {
                rowCount: appliedTableIds.length,
                rows: appliedTableIds.map(table_id => ({ table_id })),
              };
            }
            throw new Error(`Unexpected query: ${sql}`);
          },
        },
      };
      return await action(tx as never);
    },
  } as unknown as TableRuntime;
}

test('completion telemetry emits table_created only for applied new tables', async () => {
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const createdTableId = randomUUID();
  const updatedTableId = randomUUID();
  const manifest = proposalManifest(workspaceId, userId, [
    { tableId: createdTableId, before: null },
    {
      tableId: updatedTableId,
      before: {
        formatVersion: 2,
        id: updatedTableId,
        owningTeamId: randomUUID(),
        label: 'Existing',
        fields: [{ id: randomUUID(), kind: 'text', label: 'Name', required: true, maxLength: 200 }],
        uniqueKeys: [],
      },
    },
  ]);
  const events: Array<{ event: string; actor: unknown; properties: unknown }> = [];
  const record = createTableProposalCompletionTelemetry({
    runtime: fakeRuntime(manifest, [createdTableId]),
    track: ((event: string, actor: unknown, properties: unknown) => {
      events.push({ event, actor, properties });
    }) as never,
  });

  await record(workspaceId, manifest.id);

  assert.deepEqual(events, [
    {
      event: 'table_created',
      actor: { userId, workspaceId },
      properties: { table_id: createdTableId },
    },
  ]);
});

test('completion telemetry emits nothing when new table was not applied', async () => {
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const failedTableId = randomUUID();
  const manifest = proposalManifest(workspaceId, userId, [{ tableId: failedTableId, before: null }]);
  const events: unknown[] = [];
  const record = createTableProposalCompletionTelemetry({
    runtime: fakeRuntime(manifest, []),
    track: ((...args: unknown[]) => {
      events.push(args);
    }) as never,
  });

  await record(workspaceId, manifest.id);

  assert.deepEqual(events, []);
});
