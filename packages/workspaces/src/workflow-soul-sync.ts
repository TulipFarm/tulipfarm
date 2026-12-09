import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { lockAuthorization, type AuthorizationTransaction } from '@tulipfarm/access';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import { definitionSchema } from '@tulipfarm/workflows/contracts';
import { soulProjectionSchema, type SoulChange, type SoulProjection } from './soul-revisions.ts';
import type { WorkspaceStore } from './storage.ts';

const candidateSchema = z.object({
  workflow_id: z.uuid(),
  workflow_revision: z.uuid(),
  definition: z.unknown(),
});
const commandSchema = z.object({
  id: z.uuid(),
  workflow_id: z.uuid(),
  workflow_revision: z.uuid(),
  parent_revision: z.string(),
  created_at: z.date(),
  revision: z.string().nullable(),
});

export type PrepareWorkflowSoulRevision = (input: {
  workspaceId: string;
  commandId: string;
  expectedParentCommit: string;
  createdAt: string;
  parent: { key: string; sha256: string } | null;
  definition: Extract<SoulChange, { kind: 'workflow' }>['definition'];
}) => Promise<{
  commandId: string;
  commandSha256: string;
  parentCommit: string;
  commit: string;
  bundle: { commit: string; bucket: string; key: string; sha256: string; commandSha256: string };
  projection: SoulProjection;
}>;

export async function workflowSoulStorageReady(tx: AuthorizationTransaction) {
  return Boolean(
    (await tx.client.query('SELECT to_regclass($1) AS relation', [qualified(tx.schema, 'tf_workflow_soul_files')]))
      .rows[0]?.relation,
  );
}

export function createWorkflowSoulSync(options: {
  runtime: WorkspaceStore['runtime'];
  prepare: PrepareWorkflowSoulRevision;
}) {
  return async (workspaceId: string) => {
    const selected = await options.runtime.transaction(workspaceId, commonCompatibility, async tx => {
      await lockAuthorization(tx);
      if (!(await workflowSoulStorageReady(tx))) return { status: 'schema-pending' } as const;
      const table = (name: string) => qualified(tx.schema, name);
      const head = z
        .string()
        .nullable()
        .parse(
          (await tx.client.query(`SELECT revision FROM ${table('tf_soul_head')} WHERE id=1 FOR UPDATE`)).rows[0]
            ?.revision ?? null,
        );
      if (!head) return { status: 'soul-not-ready' } as const;
      const parent = z
        .object({ key: z.string(), sha256: z.string() })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT bundle_key AS key,bundle_sha256 AS sha256 FROM ${table('tf_soul_revisions')} WHERE revision=$1`,
              [head],
            )
          ).rows[0],
        );
      const existing = commandSchema
        .optional()
        .parse(
          (await tx.client.query(`SELECT * FROM ${table('tf_workflow_soul_syncs')} WHERE parent_revision=$1`, [head]))
            .rows[0],
        );
      if (existing) {
        if (existing.revision) return { status: 'retry' } as const;
        const row = (
          await tx.client.query(
            `SELECT definition FROM ${table('tf_workflow_revisions')} WHERE workflow_id=$1 AND id=$2`,
            [existing.workflow_id, existing.workflow_revision],
          )
        ).rows[0];
        if (!row) throw new Error('Workflow sync command revision is missing');
        return {
          status: 'selected',
          head,
          parent: parent ?? null,
          command: existing,
          definition: definitionSchema.parse(row.definition),
        } as const;
      }
      const candidate = candidateSchema.optional().parse(
        (
          await tx.client.query(`
            SELECT w.id AS workflow_id,w.revision AS workflow_revision,r.definition
            FROM ${table('tf_workflows')} w
            JOIN ${table('tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.revision
            LEFT JOIN ${table('tf_workflow_soul_files')} f ON f.workflow_id=w.id
            WHERE w.archived_at IS NULL AND (f.workflow_id IS NULL OR f.workflow_revision IS DISTINCT FROM w.revision)
            ORDER BY w.id
            LIMIT 1`)
        ).rows[0],
      );
      if (!candidate) return { status: 'ready' } as const;
      const definition = definitionSchema.parse(candidate.definition);
      const command = commandSchema.parse(
        (
          await tx.client.query(
            `INSERT INTO ${table('tf_workflow_soul_syncs')}(id,workflow_id,workflow_revision,parent_revision) VALUES($1,$2,$3,$4) RETURNING *`,
            [randomUUID(), candidate.workflow_id, candidate.workflow_revision, head],
          )
        ).rows[0],
      );
      return { status: 'selected', head, parent: parent ?? null, command, definition } as const;
    });
    if (selected.status !== 'selected') return selected.status;
    const prepared = await options.prepare({
      workspaceId,
      commandId: selected.command.id,
      expectedParentCommit: selected.head,
      createdAt: selected.command.created_at.toISOString(),
      parent: selected.parent,
      definition: {
        formatVersion: 1,
        id: selected.command.workflow_id,
        definition: selected.definition,
      },
    });
    return options.runtime.transaction(workspaceId, commonCompatibility, async tx => {
      await lockAuthorization(tx);
      const table = (name: string) => qualified(tx.schema, name);
      const head = (await tx.client.query(`SELECT revision FROM ${table('tf_soul_head')} WHERE id=1 FOR UPDATE`))
        .rows[0]?.revision;
      const command = commandSchema.parse(
        (await tx.client.query(`SELECT * FROM ${table('tf_workflow_soul_syncs')} WHERE id=$1`, [selected.command.id]))
          .rows[0],
      );
      if (command.revision) return 'synced' as const;
      if (head !== selected.head) return 'retry' as const;
      const projection = soulProjectionSchema.parse(prepared.projection);
      if (
        prepared.parentCommit !== head ||
        projection.workspaceId !== workspaceId ||
        projection.id !== command.workflow_id ||
        projection.kind !== 'workflow' ||
        projection.commit !== prepared.commit ||
        projection.path !== `workflows/${command.workflow_id}.json`
      )
        throw new Error('Invalid workflow Soul revision');
      await tx.client.query(
        `INSERT INTO ${table('tf_soul_revisions')}(revision,parent_revision,workflow_soul_sync_id,bundle_key,bundle_sha256) VALUES($1,$2,$3,$4,$5)`,
        [prepared.commit, head, command.id, prepared.bundle.key, prepared.bundle.sha256],
      );
      await tx.client.query(
        `INSERT INTO ${table('tf_workflow_soul_files')}(workflow_id,workflow_revision,projection,revision) VALUES($1,$2,$3,$4)
         ON CONFLICT(workflow_id) DO UPDATE SET workflow_revision=EXCLUDED.workflow_revision,projection=EXCLUDED.projection,revision=EXCLUDED.revision`,
        [command.workflow_id, command.workflow_revision, projection, prepared.commit],
      );
      await tx.client.query(`UPDATE ${table('tf_workflow_soul_syncs')} SET revision=$2 WHERE id=$1`, [
        command.id,
        prepared.commit,
      ]);
      await tx.client.query(`UPDATE ${table('tf_soul_head')} SET revision=$1,updated_at=clock_timestamp() WHERE id=1`, [
        prepared.commit,
      ]);
      return 'synced' as const;
    });
  };
}
