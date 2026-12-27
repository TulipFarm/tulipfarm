import { z } from 'zod';
import { currentMember, type AuthorizationTransaction, type HumanActor } from '@tulipfarm/access';
import { uuidSchema } from '@tulipfarm/access/contracts';
import { hasMeetingTimes } from '@tulipfarm/workspace-storage/proactivity';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import type { AppAccount, MessageApp } from './app.ts';
import { messageAppSchema, messageContentSchema, messageNoticeSchema } from './contracts.ts';
import { messageCategories, messageOutcomes } from './decisions.ts';
import { storedMeetingSchema, type StoredMeeting } from './meetings.ts';

export const table = (tx: AuthorizationTransaction, name: 'sources' | 'conversations' | 'items') =>
  qualified(tx.schema, `tf_message_${name}`);

const sourceRowSchema = z.object({
  id: z.uuid(),
  membership_id: z.uuid(),
  user_id: z.string(),
  app: messageAppSchema,
  integration_id: z.uuid(),
  account_id: z.string(),
  generation: z.number().int(),
  revision: z.number().int(),
  enabled: z.boolean(),
  agreed: z.boolean(),
  enabled_at: z.date(),
  scanned_at: z.date().nullable(),
  epoch: z.number().int(),
  lease_until: z.date().nullable(),
  last_error: messageNoticeSchema.nullable().catch(null),
});
export type SourceRow = z.infer<typeof sourceRowSchema>;

const itemRowSchema = z.object({
  id: z.uuid(),
  source_id: z.uuid(),
  app: messageAppSchema,
  integration_id: z.uuid(),
  account_id: z.string(),
  generation: z.number().int(),
  conversation_id: z.string(),
  message_id: z.string(),
  received_at: z.date(),
  first_check: z.boolean(),
  step: z.enum(['decide', 'draft']),
  requested: z.boolean(),
  status: z.enum([
    'queued',
    'working',
    'attention',
    'ready',
    'sending',
    'unknown',
    'sent',
    'dismissed',
    'superseded',
    'answered',
    'ignored',
    'skipped',
    'failed',
  ]),
  revision: z.number().int(),
  epoch: z.number().int(),
  attempts: z.number().int(),
  lease_until: z.date().nullable(),
  content: messageContentSchema.nullable(),
  outcome: z.enum(messageOutcomes).nullable(),
  category: z.enum(messageCategories).nullable(),
  urgent: z.boolean(),
  decided_at: z.date().nullable(),
  shown_at: z.date().nullable(),
  send_id: z.uuid().nullable(),
  reason: z.string().nullable(),
  meeting: storedMeetingSchema.nullable().catch(null).default(null),
});
export type ItemRow = z.infer<typeof itemRowSchema>;
export type CloseStatus = 'sent' | 'dismissed' | 'superseded' | 'answered' | 'ignored' | 'skipped';
export type CloseReason =
  | 'answered'
  | 'newer-message'
  | 'message-gone'
  | 'dismissed'
  | 'sent'
  | 'ignored'
  | 'first-check-limit'
  | 'account-changed'
  | 'too-old'
  | 'skipped';

export const openStatuses = `('queued','working','attention','ready','sending','unknown')`;
export const memberOf = (row: { user_id: string; membership_id: string }): HumanActor => ({
  kind: 'human',
  userId: row.user_id,
  membershipId: uuidSchema.parse(row.membership_id),
});

export async function loadSource(
  tx: AuthorizationTransaction,
  by: { id: string } | { membershipId: string; app: string },
) {
  const [where, values] = 'id' in by ? ['id=$1', [by.id]] : ['membership_id=$1 AND app=$2', [by.membershipId, by.app]];
  return sourceRowSchema
    .optional()
    .parse((await tx.client.query(`SELECT * FROM ${table(tx, 'sources')} WHERE ${where} FOR UPDATE`, values)).rows[0]);
}

export async function currentAccount(
  tx: AuthorizationTransaction,
  app: MessageApp,
  row: SourceRow,
  need: 'read' | 'send',
): Promise<(AppAccount & { actor: HumanActor }) | null> {
  const actor = memberOf(row);
  await currentMember(tx, actor);
  const account = await app.account(tx, actor, need);
  if (account.integrationId !== row.integration_id || account.accountId !== row.account_id) return null;
  if (account.generation !== row.generation) {
    await tx.client.query(`UPDATE ${table(tx, 'sources')} SET generation=$2 WHERE id=$1`, [row.id, account.generation]);
    await tx.client.query(
      `UPDATE ${table(tx, 'items')} SET generation=$2 WHERE source_id=$1 AND account_id=$3 AND status IN ${openStatuses}`,
      [row.id, account.generation, row.account_id],
    );
  }
  return { actor, ...account };
}

export async function loadItem(tx: AuthorizationTransaction, actor: HumanActor, id: string) {
  return itemRowSchema
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT * FROM ${table(tx, 'items')} WHERE id=$1 AND membership_id=$2 AND user_id=$3 FOR UPDATE`,
          [uuidSchema.parse(id), actor.membershipId, actor.userId],
        )
      ).rows[0],
    );
}

export async function sourceOf(tx: AuthorizationTransaction, actor: HumanActor, itemId: string) {
  const row = (
    await tx.client.query(`SELECT source_id FROM ${table(tx, 'items')} WHERE id=$1 AND membership_id=$2`, [
      uuidSchema.parse(itemId),
      actor.membershipId,
    ])
  ).rows[0];
  return z.object({ source_id: z.uuid() }).optional().parse(row)?.source_id ?? null;
}

export async function openItems(tx: AuthorizationTransaction, sourceId: string, conversationId?: string) {
  return z.array(itemRowSchema).parse(
    (
      await tx.client.query(
        `SELECT * FROM ${table(tx, 'items')} WHERE source_id=$1 AND ($2::text IS NULL OR conversation_id=$2)
           AND status IN ${openStatuses} ORDER BY received_at DESC,id FOR UPDATE`,
        [sourceId, conversationId ?? null],
      )
    ).rows,
  );
}

export async function visibleItems(tx: AuthorizationTransaction, actor: HumanActor) {
  return z.array(itemRowSchema).parse(
    (
      await tx.client.query(
        `SELECT * FROM ${table(tx, 'items')} WHERE membership_id=$1 AND user_id=$2 AND shown_at IS NOT NULL
           AND status IN ${openStatuses} ORDER BY received_at DESC,id LIMIT 200`,
        [actor.membershipId, actor.userId],
      )
    ).rows,
  );
}

export async function saveMeeting(tx: AuthorizationTransaction, itemId: string, meeting: StoredMeeting | null) {
  if (!hasMeetingTimes(tx)) return;
  await tx.client.query(`UPDATE ${table(tx, 'items')} SET meeting=$2 WHERE id=$1`, [itemId, meeting]);
}

export async function closeItem(
  tx: AuthorizationTransaction,
  id: string,
  status: CloseStatus,
  reason: CloseReason,
  notUseful = false,
) {
  await tx.client.query(
    `UPDATE ${table(tx, 'items')} SET status=$2,reason=$3,not_useful=$4,content=NULL${hasMeetingTimes(tx) ? ',meeting=NULL' : ''},sending_body=NULL,lease_until=NULL,
       epoch=epoch+1,closed_at=clock_timestamp() WHERE id=$1`,
    [id, status, reason, notUseful],
  );
}

export async function settleSending(tx: AuthorizationTransaction, app: MessageApp, item: ItemRow) {
  const status = item.send_id ? await app.sendStatus(tx, item.send_id) : 'not-sent';
  if (status === 'sent') {
    await closeItem(tx, item.id, 'sent', 'sent');
    return status;
  }
  await tx.client.query(
    `UPDATE ${table(tx, 'items')} SET status=$2,reason=$3,command_id=NULL,sending_body=NULL,
       send_id=CASE WHEN $2='unknown' THEN send_id END,lease_until=NULL,epoch=epoch+1 WHERE id=$1`,
    [item.id, status === 'unknown' ? 'unknown' : 'ready', status === 'unknown' ? null : 'not-sent'],
  );
  return status;
}

export async function recoverExpiredSends(
  tx: AuthorizationTransaction,
  appOf: (id: ItemRow['app']) => MessageApp,
  membershipId: string,
) {
  const rows = z
    .array(itemRowSchema)
    .parse(
      (
        await tx.client.query(
          `SELECT * FROM ${table(tx, 'items')} WHERE membership_id=$1 AND status='sending' AND lease_until<=clock_timestamp() FOR UPDATE`,
          [membershipId],
        )
      ).rows,
    );
  for (const row of rows) await settleSending(tx, appOf(row.app), row);
}

const usageSchema = z.object({
  decisions: z.number(),
  first_decisions: z.number(),
  drafts: z.number(),
  first_drafts: z.number(),
  waiting: z.number(),
});
export async function usageOf(tx: AuthorizationTransaction, source: SourceRow) {
  const day = `clock_timestamp()-interval '1 day'`;
  const deciding = `(step='decide' AND status='working')`;
  const drafting = `(step='draft' AND NOT requested AND status IN ('queued','working'))`;
  return usageSchema.parse(
    (
      await tx.client.query(
        `SELECT count(*) FILTER (WHERE ${deciding} OR decided_at>${day})::integer AS decisions,
                count(*) FILTER (WHERE first_check AND source_id=$2 AND (${deciding} OR decided_at>=$3))::integer AS first_decisions,
                count(*) FILTER (WHERE ${drafting} OR (NOT requested AND drafted_at>${day}))::integer AS drafts,
                count(*) FILTER (WHERE first_check AND source_id=$2 AND (${drafting} OR (NOT requested AND drafted_at>=$3)))::integer AS first_drafts,
                count(*) FILTER (WHERE source_id=$2 AND status='queued' AND step='decide')::integer AS waiting
         FROM ${table(tx, 'items')} WHERE membership_id=$1`,
        [source.membership_id, source.id, source.enabled_at],
      )
    ).rows[0],
  );
}
