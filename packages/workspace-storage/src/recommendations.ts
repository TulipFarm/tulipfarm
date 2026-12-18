import { z } from 'zod';
import { publishRealtimeEvent } from './realtime.ts';
import { commonCompatibility, qualified, type SqlClient } from './runtime.ts';
import { relationInstalled } from './transaction-reads.ts';
import { afterCommit } from './transactions.ts';

export const recommendationCompatibility = { minimum: 1, maximum: commonCompatibility.maximum };
export const recommendationEventChannel = 'tulipfarm_recommendations_v1';
export const recommendationWindowMs = 30_000;
export const recommendationChangeSchema = z.strictObject({
  id: z.uuid(),
  kind: z.enum([
    'definition',
    'integration',
    'memory',
    'knowledge',
    'file',
    'rows',
    'membership',
    'project',
    'settings',
    'seed',
    'repair',
  ]),
  sourceId: z.string().min(1).max(256),
  membershipIds: z.array(z.uuid()),
  invalidate: z.boolean().default(false),
});
export type RecommendationChange = z.input<typeof recommendationChangeSchema>;
export type RecommendationTransaction = { client: SqlClient; schema: string; commonVersion?: number };

const recommendationChangeEventRowSchema = z.object({
  recorded: z.boolean(),
  workspace_id: z.uuid().nullable(),
  membership_id: z.uuid().nullable(),
  version: z.coerce.number().int().positive().nullable(),
  kind: z.enum(['changed', 'invalidated']).nullable(),
});

const fencedInvalidationRowSchema = z.object({
  membership_id: z.uuid(),
  generation: z.coerce.number().int().positive(),
});

export async function recommendationsInstalled(tx: RecommendationTransaction) {
  if (tx.commonVersion !== undefined) return tx.commonVersion >= recommendationCompatibility.minimum;
  return relationInstalled(tx.client, qualified(tx.schema, 'tf_recommendation_refresh'));
}

async function valkeyRecommendationEventsInstalled(tx: RecommendationTransaction) {
  if (tx.commonVersion !== undefined) return tx.commonVersion >= 140;
  const result = await tx.client.query(`SELECT to_regproc($1) IS NOT NULL AS present`, [
    qualified(tx.schema, 'record_recommendation_change_events'),
  ]);
  return Boolean((result.rows[0] as { present?: unknown } | undefined)?.present);
}

export async function recordRecommendationChange(tx: RecommendationTransaction, input: RecommendationChange) {
  const change = recommendationChangeSchema.parse(input);
  if (!(await recommendationsInstalled(tx))) return { kind: 'migration-pending' as const };
  const members = [...new Set(change.membershipIds)].sort();
  if (await valkeyRecommendationEventsInstalled(tx)) {
    const result = await tx.client.query(
      `SELECT recorded, workspace_id, membership_id, version, kind
       FROM ${qualified(tx.schema, 'record_recommendation_change_events')}($1,$2,$3,$4,$5)`,
      [change.id, change.kind, change.sourceId, members, change.invalidate],
    );
    const rows = z.array(recommendationChangeEventRowSchema).parse(result.rows);
    const recorded = rows[0]?.recorded ?? false;
    const events = rows
      .filter(
        (
          row,
        ): row is {
          recorded: boolean;
          workspace_id: string;
          membership_id: string;
          version: number;
          kind: 'changed' | 'invalidated';
        } => row.workspace_id !== null && row.membership_id !== null && row.version !== null && row.kind !== null,
      )
      .map(row => ({
        workspaceId: row.workspace_id,
        membershipId: row.membership_id,
        version: row.version,
        kind: row.kind,
      }));
    if (events.length > 0) {
      afterCommit(tx.client, () => {
        for (const event of events) {
          void publishRealtimeEvent(recommendationEventChannel, JSON.stringify(event));
        }
      });
    }
    return { kind: 'recorded' as const, recorded };
  }
  const result = await tx.client.query(
    `SELECT ${qualified(tx.schema, 'record_recommendation_change')}($1,$2,$3,$4,$5) AS recorded`,
    [change.id, change.kind, change.sourceId, members, change.invalidate],
  );
  return { kind: 'recorded' as const, recorded: z.object({ recorded: z.boolean() }).parse(result.rows[0]).recorded };
}

export async function invalidateRecommendationSource(
  tx: RecommendationTransaction & { workspaceId: string },
  sourceId: string,
) {
  z.string().min(1).max(256).parse(sourceId);
  z.uuid().parse(tx.workspaceId);
  if (!(await recommendationsInstalled(tx))) return;
  const table = (name: string) => qualified(tx.schema, name);
  const result = await tx.client.query(
    `WITH affected AS (
    SELECT r.membership_id FROM ${table('tf_recommendation_refresh')} r
    JOIN ${table('tf_recommendation_dependencies')} d USING (membership_id)
    WHERE d.source_id=$1 ORDER BY r.membership_id FOR UPDATE OF r
  ), fenced AS (
    UPDATE ${table('tf_recommendation_refresh')} r SET generation=r.generation+1,
      status=CASE WHEN r.due_at IS NULL THEN 'unavailable' ELSE 'pending' END,
      claimed_generation=NULL,attempt_id=NULL,claimed_at=NULL,error_code=NULL,updated_at=clock_timestamp()
    WHERE r.membership_id IN (SELECT membership_id FROM affected)
    RETURNING r.membership_id,r.generation
  ), snapshots AS (
    DELETE FROM ${table('tf_recommendation_snapshots')} WHERE membership_id IN (SELECT membership_id FROM fenced)
  ), results AS (
    DELETE FROM ${table('tf_recommendation_results')} WHERE membership_id IN (SELECT membership_id FROM fenced)
  ), dependencies AS (
    DELETE FROM ${table('tf_recommendation_dependencies')} WHERE membership_id IN (SELECT membership_id FROM fenced)
  )
  SELECT membership_id, generation FROM fenced`,
    [sourceId],
  );
  const rows = z.array(fencedInvalidationRowSchema).parse(result.rows);
  if (rows.length > 0) {
    const workspaceId = tx.workspaceId;
    afterCommit(tx.client, () => {
      for (const row of rows) {
        void publishRealtimeEvent(
          recommendationEventChannel,
          JSON.stringify({
            workspaceId,
            membershipId: row.membership_id,
            version: row.generation,
            kind: 'invalidated',
          }),
        );
      }
    });
  }
}

export async function activeRecommendationMembers(tx: RecommendationTransaction): Promise<string[]> {
  return z
    .array(z.object({ id: z.uuid() }))
    .parse(
      (
        await tx.client.query(
          `SELECT id FROM ${qualified(tx.schema, 'tf_memberships')} WHERE removed_at IS NULL ORDER BY id`,
        )
      ).rows,
    )
    .map(row => row.id);
}

export async function scheduleRecommendationExpiry(
  tx: RecommendationTransaction,
  invitationId: string,
  expiresAt: Date,
) {
  z.uuid().parse(invitationId);
  z.date().parse(expiresAt);
  if (!(await recommendationsInstalled(tx))) return;
  await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_recommendation_expiries')}(invitation_id,expires_at)
    VALUES($1,$2) ON CONFLICT(invitation_id) DO UPDATE SET expires_at=EXCLUDED.expires_at,delivered_at=NULL
    WHERE ${qualified(tx.schema, 'tf_recommendation_expiries')}.expires_at<>EXCLUDED.expires_at`,
    [invitationId, expiresAt],
  );
}
