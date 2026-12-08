import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';
import type { AuthorizationTransaction } from '@tulipfarm/access';

type Tx = Pick<AuthorizationTransaction, 'client' | 'schema'>;

const originRowSchema = z.object({
  table_id: z.uuid(),
  row_id: z.uuid(),
  conversation_id: z.uuid(),
  channel_kind: z.enum(['chat', 'slack']),
  slack_installation_id: z.uuid().nullable(),
  slack_generation: z.number().int().nullable(),
  slack_channel: z.string().nullable(),
  slack_thread_ts: z.string().nullable(),
  creator_membership_id: z.uuid(),
});

export type TaskOriginChannel = {
  tableId: string;
  rowId: string;
  conversationId: string;
  channelKind: 'chat' | 'slack';
  slackInstallationId: string | null;
  slackGeneration: number | null;
  slackChannel: string | null;
  slackThreadTs: string | null;
  creatorMembershipId: string;
};

export type TaskOriginMilestone = 'working' | 'waiting' | 'done' | 'failed';

export async function taskOriginInstalled(tx: Tx): Promise<boolean> {
  return relationInstalled(tx.client, qualified(tx.schema, 'tf_task_origin_channels'));
}

async function resolveSlackOrigin(
  tx: Tx,
  conversationId: string,
): Promise<{
  installationId: string;
  generation: number;
  channel: string;
  threadTs: string;
} | null> {
  const dm = (
    await tx.client.query<{
      installation_id: string;
      generation: number;
      channel: string;
      root_ts: string;
    }>(
      `SELECT installation_id, generation, channel, root_ts
       FROM ${qualified(tx.schema, 'tf_slack_dm_roots')}
       WHERE conversation_id = $1`,
      [conversationId],
    )
  ).rows[0];
  if (dm) {
    return {
      installationId: dm.installation_id,
      generation: dm.generation,
      channel: dm.channel,
      threadTs: dm.root_ts,
    };
  }
  const channelMention = (
    await tx.client.query<{
      installation_id: string;
      generation: number;
      channel: string;
      root_ts: string;
    }>(
      `SELECT r.installation_id, r.generation, r.channel, r.root_ts
       FROM ${qualified(tx.schema, 'tf_slack_default_turns')} t
       JOIN ${qualified(tx.schema, 'tf_slack_agent_branches')} b ON b.id = t.branch_id
       JOIN ${qualified(tx.schema, 'tf_slack_channel_roots')} r ON r.id = b.root_id
       WHERE t.conversation_id = $1
       LIMIT 1`,
      [conversationId],
    )
  ).rows[0];
  if (channelMention) {
    return {
      installationId: channelMention.installation_id,
      generation: channelMention.generation,
      channel: channelMention.channel,
      threadTs: channelMention.root_ts,
    };
  }
  return null;
}

export async function recordTaskOrigin(
  tx: Tx,
  input: {
    tableId: string;
    rowId: string;
    conversationId: string;
    creatorMembershipId: string;
    slack?: {
      installationId: string;
      generation: number;
      channel: string;
      threadTs: string;
    } | null;
  },
): Promise<boolean> {
  if (!(await taskOriginInstalled(tx))) return false;
  const slack = input.slack === undefined ? await resolveSlackOrigin(tx, input.conversationId) : input.slack;
  await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_task_origin_channels')} (
       table_id, row_id, conversation_id, channel_kind,
       slack_installation_id, slack_generation, slack_channel, slack_thread_ts,
       creator_membership_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (table_id, row_id) DO NOTHING`,
    [
      input.tableId,
      input.rowId,
      input.conversationId,
      slack ? 'slack' : 'chat',
      slack?.installationId ?? null,
      slack?.generation ?? null,
      slack?.channel ?? null,
      slack?.threadTs ?? null,
      input.creatorMembershipId,
    ],
  );
  return true;
}

export async function readTaskOrigin(tx: Tx, tableId: string, rowId: string): Promise<TaskOriginChannel | null> {
  if (!(await taskOriginInstalled(tx))) return null;
  const row = originRowSchema.optional().parse(
    (
      await tx.client.query(
        `SELECT table_id, row_id, conversation_id, channel_kind,
                slack_installation_id, slack_generation, slack_channel, slack_thread_ts,
                creator_membership_id
         FROM ${qualified(tx.schema, 'tf_task_origin_channels')}
         WHERE table_id = $1 AND row_id = $2`,
        [tableId, rowId],
      )
    ).rows[0],
  );
  if (!row) return null;
  return {
    tableId: row.table_id,
    rowId: row.row_id,
    conversationId: row.conversation_id,
    channelKind: row.channel_kind,
    slackInstallationId: row.slack_installation_id,
    slackGeneration: row.slack_generation,
    slackChannel: row.slack_channel,
    slackThreadTs: row.slack_thread_ts,
    creatorMembershipId: row.creator_membership_id,
  };
}

export async function enqueueTaskOriginUpdate(
  tx: Tx,
  input: {
    tableId: string;
    rowId: string;
    milestone: TaskOriginMilestone;
    sourceId: string;
    summary: string;
  },
): Promise<boolean> {
  if (!(await taskOriginInstalled(tx))) return false;
  const origin = await readTaskOrigin(tx, input.tableId, input.rowId);
  if (!origin) return false;
  const inserted = await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_task_origin_updates')} (
       id, table_id, row_id, milestone, source_id, summary
     ) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (table_id, row_id, milestone, source_id) DO NOTHING`,
    [randomUUID(), input.tableId, input.rowId, input.milestone, input.sourceId, input.summary.slice(0, 2000)],
  );
  return (inserted.rowCount ?? 0) > 0;
}

export async function findTaskByDeliveredMessage(
  tx: Tx,
  slackChannel: string,
  messageTs: string,
): Promise<{ tableId: string; rowId: string } | null> {
  if (!(await taskOriginInstalled(tx))) return null;
  const row = (
    await tx.client.query<{ table_id: string; row_id: string }>(
      `SELECT u.table_id, u.row_id
       FROM ${qualified(tx.schema, 'tf_task_origin_updates')} u
       JOIN ${qualified(tx.schema, 'tf_task_origin_channels')} c
         ON c.table_id = u.table_id AND c.row_id = u.row_id
       WHERE c.slack_channel = $1 AND u.delivered_ts = $2
       LIMIT 1`,
      [slackChannel, messageTs],
    )
  ).rows[0];
  return row ? { tableId: row.table_id, rowId: row.row_id } : null;
}

export async function listActiveOriginTasks(
  tx: Tx,
  conversationId: string,
  membershipId: string,
): Promise<{ tableId: string; rowId: string; runState: string }[]> {
  if (!(await taskOriginInstalled(tx))) return [];
  const hasPrivate = await relationInstalled(tx.client, qualified(tx.schema, 'tf_private_tasks'));
  const privateFilter = hasPrivate
    ? `AND NOT EXISTS (
         SELECT 1 FROM ${qualified(tx.schema, 'tf_private_tasks')} p
         WHERE p.table_id = c.table_id AND p.row_id = c.row_id AND p.owner_membership_id <> $2
       )`
    : '';
  const rows = (
    await tx.client.query<{ table_id: string; row_id: string; run_state: string }>(
      `SELECT c.table_id, c.row_id, a.run_state
       FROM ${qualified(tx.schema, 'tf_task_origin_channels')} c
       JOIN ${qualified(tx.schema, 'tf_row_assignments')} a
         ON a.table_id = c.table_id AND a.row_id = c.row_id
       WHERE c.conversation_id = $1
         AND a.run_state IN ('queued', 'working', 'waiting')
         ${privateFilter}
       ORDER BY c.created_at DESC
       LIMIT 10`,
      [conversationId, membershipId],
    )
  ).rows;
  return rows.map(r => ({ tableId: r.table_id, rowId: r.row_id, runState: r.run_state }));
}
