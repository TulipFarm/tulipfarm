import { z } from 'zod';
import { qualified, type createWorkspaceRuntime } from './runtime.ts';
import {
  defaultProactivity,
  proactivitySchema,
  type Proactivity,
  type ProactivityMode,
} from './proactivity-contracts.ts';

type Transaction = Parameters<Parameters<ReturnType<typeof createWorkspaceRuntime>['transaction']>[2]>[0];
type ProactivityTransaction = Pick<Transaction, 'client' | 'schema'> & { commonVersion?: number | undefined };

export const preparedRepliesVersion = 196;
export const hasPreparedReplies = (tx: ProactivityTransaction) => (tx.commonVersion ?? 0) >= preparedRepliesVersion;
export const messagesVersion = 197;
export const hasMessages = (tx: ProactivityTransaction) => (tx.commonVersion ?? 0) >= messagesVersion;

export async function readProactivity(tx: ProactivityTransaction, membershipId: string): Promise<Proactivity> {
  if (!hasPreparedReplies(tx)) return defaultProactivity;
  const row = z
    .object({ mode: z.string(), time_zone: z.string() })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT mode,time_zone FROM ${qualified(tx.schema, 'tf_member_proactivity')} WHERE membership_id=$1`,
          [membershipId],
        )
      ).rows[0],
    );
  return row ? proactivitySchema.parse({ mode: row.mode, timeZone: row.time_zone }) : defaultProactivity;
}

export async function hasProactivity(tx: ProactivityTransaction, membershipId: string) {
  if (!hasPreparedReplies(tx)) return false;
  const { rows } = await tx.client.query(
    `SELECT 1 FROM ${qualified(tx.schema, 'tf_member_proactivity')} WHERE membership_id=$1`,
    [membershipId],
  );
  return rows.length > 0;
}

export async function saveProactivity(
  tx: ProactivityTransaction,
  membershipId: string,
  value: { mode: ProactivityMode; timeZone?: string | undefined },
) {
  if (!hasPreparedReplies(tx)) return;
  await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_member_proactivity')} AS saved (membership_id,mode,time_zone)
     VALUES ($1,$2,COALESCE($3::text,'UTC'))
     ON CONFLICT (membership_id) DO UPDATE SET mode=$2,time_zone=COALESCE($3::text,saved.time_zone),
       updated_at=clock_timestamp()`,
    [membershipId, value.mode, value.timeZone ?? null],
  );
}
