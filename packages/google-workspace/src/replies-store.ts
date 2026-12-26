import { z } from 'zod';
import { currentMember, type AuthorizationTransaction, type HumanActor } from '@tulipfarm/access';
import { uuidSchema } from '@tulipfarm/access/contracts';
import { interruptsNow } from '@tulipfarm/workspace-storage/proactivity-contracts';
import { hasPreparedReplies, readProactivity } from '@tulipfarm/workspace-storage/proactivity';
import { loadIntegration, table } from './operation-store.ts';
import {
  preparedReplyContentSchema,
  preparedReplyItemSchema,
  replyCloseReasonSchema,
  replyNoticeSchema,
  type PreparedReplyItem,
} from './replies-contracts.ts';

export const replyReadScopes = ['https://www.googleapis.com/auth/gmail.modify'];
export const replySendScopes = [...replyReadScopes, 'https://www.googleapis.com/auth/gmail.send'];
const settingsRowSchema = z.object({
  id: z.uuid(),
  membership_id: z.uuid(),
  user_id: z.string(),
  integration_id: z.uuid(),
  account_id: z.string(),
  generation: z.number().int(),
  revision: z.number().int(),
  enabled: z.boolean(),
  enabled_at: z.date(),
  scanned_at: z.date().nullable(),
  epoch: z.number().int(),
  lease_until: z.date().nullable(),
  last_error: replyNoticeSchema.nullable(),
});
export type ReplySettingsRow = z.infer<typeof settingsRowSchema>;
const itemStatusSchema = z.enum([
  'queued',
  'preparing',
  'ready',
  'sending',
  'sent',
  'unknown',
  'dismissed',
  'superseded',
  'answered',
  'skipped',
  'failed',
]);
const itemRowSchema = z.object({
  id: z.uuid(),
  settings_id: z.uuid(),
  integration_id: z.uuid(),
  account_id: z.string(),
  thread_id: z.string(),
  message_id: z.string(),
  received_at: z.date(),
  first_check: z.boolean(),
  status: itemStatusSchema,
  revision: z.number().int(),
  epoch: z.number().int(),
  attempts: z.number().int(),
  lease_until: z.date().nullable(),
  content: preparedReplyContentSchema.nullable(),
  urgent: z.boolean(),
  prepared_at: z.date().nullable(),
  command_id: z.uuid().nullable(),
  proposal_id: z.uuid().nullable(),
  reason: z.string().nullable(),
  created_at: z.date(),
});
export type ReplyItemRow = z.infer<typeof itemRowSchema>;
type CloseStatus = 'sent' | 'dismissed' | 'superseded' | 'answered' | 'skipped' | 'failed';

export const replyActor = (row: { user_id: string; membership_id: string }): HumanActor => ({
  kind: 'human',
  userId: row.user_id,
  membershipId: uuidSchema.parse(row.membership_id),
});

export async function loadReplySettings(tx: AuthorizationTransaction, by: { id: string } | { membershipId: string }) {
  const [column, value] = 'id' in by ? ['id', by.id] : ['membership_id', by.membershipId];
  return settingsRowSchema
    .optional()
    .parse(
      (await tx.client.query(`SELECT * FROM ${table(tx, 'reply_settings')} WHERE ${column}=$1 FOR UPDATE`, [value]))
        .rows[0],
    );
}

export async function currentReplyIntegration(tx: AuthorizationTransaction, row: ReplySettingsRow, scopes: string[]) {
  const actor = replyActor(row);
  await currentMember(tx, actor);
  const integration = await loadIntegration(tx, actor, scopes);
  if (integration.integrationId !== row.integration_id || integration.accountId !== row.account_id) return null;
  if (integration.generation !== row.generation) {
    await tx.client.query(`UPDATE ${table(tx, 'reply_settings')} SET generation=$2 WHERE id=$1`, [
      row.id,
      integration.generation,
    ]);
    await tx.client.query(
      `UPDATE ${table(tx, 'prepared_replies')} SET generation=$2 WHERE settings_id=$1 AND account_id=$3
         AND status IN ('queued','preparing','ready','sending','unknown')`,
      [row.id, integration.generation, row.account_id],
    );
  }
  return { actor, ...integration };
}

export async function loadReplyItem(tx: AuthorizationTransaction, actor: HumanActor, id: string) {
  return itemRowSchema
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT * FROM ${table(tx, 'prepared_replies')} WHERE id=$1 AND membership_id=$2 AND user_id=$3 FOR UPDATE`,
          [uuidSchema.parse(id), actor.membershipId, actor.userId],
        )
      ).rows[0],
    );
}

export async function openReplyItems(tx: AuthorizationTransaction, settingsId: string, threadId?: string) {
  return z.array(itemRowSchema).parse(
    (
      await tx.client.query(
        `SELECT * FROM ${table(tx, 'prepared_replies')} WHERE settings_id=$1 AND ($2::text IS NULL OR thread_id=$2)
             AND status IN ('queued','preparing','ready','sending','unknown') ORDER BY received_at DESC,id FOR UPDATE`,
        [settingsId, threadId ?? null],
      )
    ).rows,
  );
}

export async function closeReplyItem(
  tx: AuthorizationTransaction,
  id: string,
  status: CloseStatus,
  reason: z.infer<typeof replyCloseReasonSchema>,
) {
  await tx.client.query(
    `UPDATE ${table(tx, 'prepared_replies')} SET status=$2,reason=$3,content=NULL,sending_body=NULL,lease_until=NULL,
       epoch=epoch+1,closed_at=clock_timestamp() WHERE id=$1`,
    [id, status, reason],
  );
}

export async function settleSending(tx: AuthorizationTransaction, item: ReplyItemRow) {
  const status = item.proposal_id
    ? z
        .enum(['executing', 'succeeded', 'failed', 'outcome-unknown'])
        .optional()
        .parse(
          (
            await tx.client.query(`SELECT status FROM ${table(tx, 'receipts')} WHERE proposal_id=$1`, [
              item.proposal_id,
            ])
          ).rows[0]?.status,
        )
    : undefined;
  if (status === 'succeeded') {
    await closeReplyItem(tx, item.id, 'sent', 'sent');
    return 'sent' as const;
  }
  const unknown = status === 'executing' || status === 'outcome-unknown';
  await tx.client.query(
    `UPDATE ${table(tx, 'prepared_replies')} SET status=$2,reason=$3,command_id=NULL,sending_body=NULL,
       proposal_id=CASE WHEN $2='unknown' THEN proposal_id END,lease_until=NULL,epoch=epoch+1 WHERE id=$1`,
    [item.id, unknown ? 'unknown' : 'ready', unknown ? null : 'not-sent'],
  );
  return unknown ? ('unknown' as const) : ('not-sent' as const);
}

export async function recoverExpiredSends(tx: AuthorizationTransaction, membershipId: string) {
  const rows = z.array(itemRowSchema).parse(
    (
      await tx.client.query(
        `SELECT * FROM ${table(tx, 'prepared_replies')} WHERE membership_id=$1 AND status='sending'
             AND lease_until<=clock_timestamp() FOR UPDATE`,
        [membershipId],
      )
    ).rows,
  );
  for (const row of rows) await settleSending(tx, row);
}

export async function preparedReplyInbox(
  tx: AuthorizationTransaction,
  actor: HumanActor,
  now = new Date(),
): Promise<PreparedReplyItem[]> {
  if (!hasPreparedReplies(tx)) return [];
  const setting = await readProactivity(tx, actor.membershipId);
  const rows = z.array(itemRowSchema.extend({ connected: z.boolean() })).parse(
    (
      await tx.client.query(
        `SELECT r.*,(i.status='connected' AND i.account_id=r.account_id
             AND i.scopes @> $3::text[]) IS TRUE AS connected
           FROM ${table(tx, 'prepared_replies')} r JOIN ${table(tx, 'integrations')} i ON i.id=r.integration_id
           WHERE r.membership_id=$1 AND r.user_id=$2 AND r.status IN ('ready','sending','unknown')
           ORDER BY r.received_at DESC,r.id LIMIT 100`,
        [actor.membershipId, actor.userId, replySendScopes],
      )
    ).rows,
  );
  return rows.flatMap(row => {
    const { content, prepared_at: preparedAt } = row;
    if (!content || !preparedAt || !['ready', 'sending', 'unknown'].includes(row.status)) return [];
    if (
      row.status === 'ready' &&
      !interruptsNow(setting, { preparedAt, receivedAt: row.received_at, blocked: row.urgent }, now)
    )
      return [];
    return [
      preparedReplyItemSchema.parse({
        id: row.id,
        kind: 'prepared_reply',
        revision: row.revision,
        status: row.status,
        from: content.from,
        replyToDiffers: content.replyToDiffers,
        subject: content.subject,
        message: content.message,
        reply: content.reply,
        check: content.check,
        urgent: row.urgent,
        needsReconnect: !row.connected,
        problem: row.reason === 'not-sent' ? 'not-sent' : null,
        threadUrl: `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(row.thread_id)}`,
        receivedAt: row.received_at.toISOString(),
        createdAt: preparedAt.toISOString(),
      }),
    ];
  });
}
