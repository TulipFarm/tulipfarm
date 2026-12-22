import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { lockAndResolveHuman, resolveHuman, WorkspaceMembershipDenied } from '@tulipfarm/access';
import { currentTerm, legacyBillKind } from '@tulipfarm/config/legacy-terms';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import {
  operationCommandSchema,
  operationPreviewSchema,
  operationResponseSchema,
  evaluateOperationSample,
  freeSampleRuns,
  hasQuoteRule,
  isQuoteOperation,
  needsQuotePercentage,
  suggestedRule,
} from '@tulipfarm/workspaces/operation-contracts';
import { getWorkspace } from '@tulipfarm/workspaces/store';
import type { WorkspaceStore } from '@tulipfarm/workspaces/storage';
import type { registerAuth } from './auth.ts';
import { requestSession } from './request-session.ts';

async function readDrafts(pool: Pool, user: string, workspace: string) {
  const data = await pool.query(
    `SELECT id, definition, sample_result, previous_preview AS "previousPreview", revision, sample_job AS sample
     FROM app.operation_drafts WHERE owner_id=$1 AND workspace_id=$2 ORDER BY updated_at DESC, id`,
    [user, workspace],
  );
  const usage = await pool.query('SELECT free_runs FROM app.operation_preview_usage WHERE user_id=$1', [user]);
  return {
    drafts: data.rows.map(({ sample_result, ...row }) => ({ ...row, preview: sample_result })),
    remaining: freeSampleRuns - (usage.rows[0]?.free_runs ?? 0),
  };
}

const storedDefinition = `(CASE WHEN definition->>'kind'='${legacyBillKind}'
  THEN jsonb_set(definition,'{kind}','"${currentTerm(legacyBillKind)}"') ELSE definition END)`;

type Command = z.infer<typeof operationCommandSchema>;

export async function saveOperation(pool: Pool, user: string, workspace: string, input: Command) {
  if (input.preview && input.decision !== 'cancel' && needsQuotePercentage(input.definition)) return 'conflict';
  if (input.decision || input.quoteId) {
    if (!input.decision || !input.quoteId || !input.revision || !input.preview) return 'conflict';
    const changed = await pool.query(
      `UPDATE app.operation_drafts
       SET sample_job=CASE WHEN $6='confirm' THEN sample_job || '{"status":"queued"}'::jsonb END,
           revision=revision+1, updated_at=now()
       WHERE id=$1 AND workspace_id=$2 AND owner_id=$3 AND revision=$4 AND ${storedDefinition}=$5
         AND sample_job->>'id'=$7 AND sample_job->>'status'='quoted'
         AND ($6='cancel' OR (sample_job#>>'{quote,expires}')::bigint > extract(epoch FROM now())*1000)`,
      [input.id, workspace, user, input.revision, input.definition, input.decision, input.quoteId],
    );
    return changed.rowCount ? 'saved' : 'conflict';
  }
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const scope = [input.id, workspace, user];
    let previous = null;
    if (input.revision === 0) {
      const inserted = await db.query(
        `INSERT INTO app.operation_drafts (id,workspace_id,owner_id,definition)
         VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,
        [...scope, input.definition],
      );
      if (!inserted.rowCount) {
        const existing = await db.query(
          'SELECT 1 FROM app.operation_drafts WHERE id=$1 AND workspace_id=$2 AND owner_id=$3',
          scope,
        );
        await db.query('ROLLBACK');
        return existing.rowCount ? 'saved' : 'conflict';
      }
    } else {
      const placeholder =
        isQuoteOperation(input.definition) && hasQuoteRule(input.definition)
          ? { ...input.definition, ...suggestedRule }
          : null;
      const changed = await db.query(
        `UPDATE app.operation_drafts SET definition=$4, revision=revision+1, updated_at=now(), sample_job=NULL
         WHERE id=$1 AND workspace_id=$2 AND owner_id=$3 AND revision=$5
           AND (${storedDefinition}-'threshold'=$4::jsonb-'threshold' OR (definition=$6::jsonb AND sample_result IS NULL))
           AND (sample_job IS NULL OR sample_job->>'status' IN ('quoted','failed')) RETURNING sample_result`,
        [...scope, input.definition, input.revision, placeholder],
      );
      if (!changed.rowCount) {
        await db.query('ROLLBACK');
        return 'conflict';
      }
      previous = operationPreviewSchema.nullable().parse(changed.rows[0].sample_result);
    }
    if (input.preview) {
      const free = await db.query(
        `INSERT INTO app.operation_preview_usage (user_id,free_runs) VALUES ($1,1)
         ON CONFLICT (user_id) DO UPDATE SET free_runs=app.operation_preview_usage.free_runs+1
         WHERE app.operation_preview_usage.free_runs < $2 RETURNING free_runs`,
        [user, freeSampleRuns],
      );
      const result = free.rowCount ? evaluateOperationSample(input.definition, previous) : null;
      if (result) {
        await db.query(
          `UPDATE app.operation_drafts SET previous_preview=sample_result, sample_result=$4
           WHERE id=$1 AND workspace_id=$2 AND owner_id=$3`,
          [...scope, result],
        );
      } else {
        await db.query(
          `UPDATE app.operation_drafts SET sample_job=$4 WHERE id=$1 AND workspace_id=$2 AND owner_id=$3`,
          [...scope, { id: randomUUID(), status: free.rowCount ? 'queued' : 'pricing', free: Boolean(free.rowCount) }],
        );
        await db.query('COMMIT');
        return free.rowCount ? 'saved' : 'approval';
      }
    }
    await db.query('COMMIT');
    return 'saved';
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export function registerOperationDrafts(
  app: FastifyInstance,
  { auth, pool }: ReturnType<typeof registerAuth>,
  store: WorkspaceStore,
) {
  app.route<{ Params: { slug: string } }>({
    method: ['GET', 'POST'],
    url: '/workspaces/:slug/operation-drafts',
    schema: { hide: true },
    async handler(request, reply) {
      reply.header('Cache-Control', 'private, no-store');
      const session = await requestSession(request, auth);
      if (!session) return reply.code(401).send({ error: 'Sign in to view your operations.' });
      const user = session.user.id;
      const workspace = await getWorkspace(store, user, request.params.slug);
      if (!workspace) return reply.code(404).send({ error: 'Workspace unavailable.' });
      const command = request.method === 'POST' ? operationCommandSchema.safeParse(request.body) : null;
      if (command && !command.success) return reply.code(400).send({ error: 'Check your operation and rule.' });
      try {
        const data = await store.runtime.transaction(workspace.id, commonCompatibility, async tx => {
          if (command) await lockAndResolveHuman(tx, user);
          else await resolveHuman(tx, user);
          const result = command ? await saveOperation(pool, user, workspace.id, command.data) : null;
          if (result === 'conflict') return null;
          return operationResponseSchema.parse({
            ...(await readDrafts(pool, user, workspace.id)),
            approvalRequired: result === 'approval',
          });
        });
        if (!data) return reply.code(409).send({ error: 'This draft changed. Reload before editing.' });
        return data;
      } catch (error) {
        if (error instanceof WorkspaceMembershipDenied)
          return reply.code(404).send({ error: 'Workspace unavailable.' });
        throw error;
      }
    },
  });
}
