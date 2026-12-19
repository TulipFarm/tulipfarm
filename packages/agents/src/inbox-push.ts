import { z } from 'zod';
import { AccessDenied, type HumanActor } from '@tulipfarm/access';
import { formatTaskKey, taskNumberOf } from '@tulipfarm/tables/task-keys';
import { rowTitle } from './row-assignments.ts';
import { requireRow } from './row-work.ts';
import { agentCompatibility, hasPushDeliveries, relation, type AgentStorage } from './store.ts';
import { tasksTableId } from './task-reminders.ts';
import { sendWebPush, vapidConfigSchema, type VapidConfig } from './web-push.ts';

const kindTitles: Record<string, string> = {
  assigned: 'Assigned to you',
  waiting: 'Waiting for you',
  finished: 'Agent finished',
  failed: 'Agent failed',
  mention: 'You were mentioned',
  reminder: 'Reminder',
};

type PushEvent = {
  key: string;
  itemId?: string;
  createdAt?: string;
  payload: { title: string; body: string; url: string; tag: string; kind: string };
};

const claimSchema = z.object({
  id: z.uuid(),
  endpoint: z.string(),
  p256dh: z.string(),
  auth: z.string(),
  event_key: z.string(),
  attempts: z.number(),
  item_id: z.uuid().nullable(),
  table_id: z.uuid().nullable(),
  row_id: z.uuid().nullable(),
  conversation_id: z.uuid().nullable(),
  kind: z.string(),
  summary: z.string().nullable(),
});
type Claim = z.infer<typeof claimSchema>;
const cleanText = (value: string) => value.replace(/\s+/g, ' ').trim();

export function webPushPublicKeyFromEnvironment(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env.WEB_PUSH_VAPID_PUBLIC_KEY?.trim();
  return key ? key : null;
}

export function webPushConfigFromEnvironment(env: NodeJS.ProcessEnv = process.env): VapidConfig | null {
  const publicKey = webPushPublicKeyFromEnvironment(env);
  const privateKey = env.WEB_PUSH_VAPID_PRIVATE_KEY?.trim();
  if (!publicKey || !privateKey) return null;
  const subject = env.WEB_PUSH_VAPID_SUBJECT?.trim() || 'mailto:notifications@tulipfarm.ai';
  return vapidConfigSchema.parse({ publicKey, privateKey, subject });
}

export function createInboxPushNotifier(options: {
  runtime: AgentStorage;
  vapid: VapidConfig;
  rowLink: (workspaceId: string, tableId: string, rowId: string) => Promise<string | undefined>;
  taskLink?: (workspaceId: string, key: string) => Promise<string | undefined>;
  chatLink?: (workspaceId: string, chatId: string) => Promise<string | undefined>;
  snoozeLink?: (workspaceId: string, userId: string, itemId: string) => Promise<string | undefined>;
  attentionItems?: (workspaceId: string, userId: string, membershipId: string) => Promise<readonly PushEvent[]>;
  fetcher?: typeof fetch;
}) {
  const { runtime, vapid } = options;

  async function claim(workspaceId: string, actor: HumanActor, attention: readonly PushEvent[] | undefined) {
    return runtime.transaction(workspaceId, agentCompatibility, async tx => {
      const ledger = relation(tx, 'tf_push_deliveries');
      const snoozes = relation(tx, 'tf_inbox_snoozes');
      const subscriptions = relation(tx, 'tf_web_push_subscriptions');
      const events = (attention ?? []).map(({ key, itemId, createdAt, payload }) => ({
        key,
        item: itemId,
        at: createdAt,
        kind: payload.kind,
      }));
      const result = await tx.client.query(
        `WITH events(event_key,item_id,kind,at,table_id,row_id,conversation_id,summary) AS (
           SELECT 'row:'||i.id||':'||extract(epoch FROM i.created_at),i.id,i.kind,i.created_at,i.table_id,i.row_id,NULL::uuid,i.summary
           FROM ${relation(tx, 'tf_inbox_items')} i
           WHERE i.membership_id=$1 AND i.done_at IS NULL AND i.resolved_at IS NULL AND i.push_notified_at IS NULL
           UNION ALL
           SELECT 'chat:'||f.id,f.id,'reminder',f.finished_at,NULL,NULL,f.conversation_id,f.browser_reminder
           FROM ${relation(tx, 'tf_follow_ups')} f
           JOIN ${relation(tx, 'tf_conversations')} c ON c.id=f.conversation_id AND c.deleted_at IS NULL AND c.kind='private'
           WHERE f.membership_id=$1 AND f.status='fired' AND f.browser_reminder IS NOT NULL
             AND f.reminder_done_at IS NULL AND f.push_notified_at IS NULL
           UNION ALL
           SELECT 'attention:'||a.key,a.item,a.kind,a.at,NULL,NULL,NULL,NULL
           FROM jsonb_to_recordset($2::jsonb) AS a(key text,item uuid,kind text,at timestamptz)
         ), active AS (
           SELECT e.*,s.wake_at>now() AS snoozed FROM events e
           LEFT JOIN ${snoozes} s ON s.membership_id=$1 AND s.item_id=e.item_id
           UNION ALL
           SELECT 'wake:'||s.item_id||':'||extract(epoch FROM s.wake_at),s.item_id,'reminder',s.wake_at,NULL,NULL,NULL,NULL,
             EXISTS (SELECT 1 FROM events original JOIN ${relation(tx, 'tf_inbox_push_muted')} mute
               ON mute.kind=original.kind AND mute.membership_id=s.membership_id WHERE original.item_id=s.item_id)
           FROM ${snoozes} s WHERE s.membership_id=$1 AND s.wake_at<=now()
         ), obsolete AS (
           UPDATE ${ledger} d SET status='skipped',next_attempt_at=NULL,updated_at=now()
           WHERE d.membership_id=$1 AND d.next_attempt_at IS NOT NULL
             AND (d.status='retry' OR d.next_attempt_at<=now())
             AND ($4 OR d.event_key NOT LIKE 'attention:%')
             AND NOT EXISTS(SELECT 1 FROM active a WHERE a.event_key=d.event_key)
         ), eligible AS (
           SELECT s.id,a.event_key,a.kind,
             CASE WHEN a.snoozed OR m.kind IS NOT NULL THEN 'skipped' ELSE 'sending' END AS status
           FROM active a JOIN ${subscriptions} s ON s.membership_id=$1 AND (a.at IS NULL OR s.created_at<=a.at)
           JOIN ${relation(tx, 'tf_memberships')} ms ON ms.id=s.membership_id AND ms.removed_at IS NULL AND ms.user_id=$3
           LEFT JOIN ${relation(tx, 'tf_inbox_push_muted')} m ON m.membership_id=$1 AND m.kind=a.kind
           LEFT JOIN ${ledger} d ON d.membership_id=$1 AND d.subscription_id=s.id AND d.event_key=a.event_key
           WHERE d.event_key IS NULL OR d.next_attempt_at<=now()
           ORDER BY a.at,a.event_key,s.id LIMIT 20
         ), claimed AS (
           INSERT INTO ${ledger} AS d(membership_id,subscription_id,event_key,kind,status,attempts,next_attempt_at)
           SELECT $1,id,event_key,kind,status,1,CASE WHEN status='sending' THEN now()+interval '5 minutes' END FROM eligible
           ON CONFLICT (membership_id,subscription_id,event_key) DO UPDATE
           SET status=excluded.status,attempts=d.attempts+1,updated_at=now(),next_attempt_at=excluded.next_attempt_at
           WHERE d.next_attempt_at<=now()
           RETURNING subscription_id,event_key,attempts,status
         )
         SELECT s.id,s.endpoint,s.p256dh,s.auth,a.*,c.attempts FROM claimed c
         JOIN active a USING(event_key) JOIN ${subscriptions} s ON s.id=c.subscription_id
         WHERE c.status='sending'`,
        [actor.membershipId, JSON.stringify(events), actor.userId, attention !== undefined],
      );
      return z.array(claimSchema).parse(result.rows);
    });
  }

  async function payloadFor(
    workspaceId: string,
    actor: HumanActor,
    item: Claim,
    attention: readonly PushEvent[],
  ): Promise<PushEvent['payload'] | undefined> {
    if (item.event_key.startsWith('attention:'))
      return attention.find(event => `attention:${event.key}` === item.event_key)?.payload;
    if (item.conversation_id && item.summary) {
      const url = await options.chatLink?.(workspaceId, item.conversation_id);
      if (url) return { title: 'Reminder', body: item.summary, tag: `reminder-${item.item_id}`, kind: 'reminder', url };
      return;
    }
    const { table_id: tableId, row_id: rowId } = item;
    if (!tableId || !rowId) {
      const url = item.item_id && (await options.snoozeLink?.(workspaceId, actor.userId, item.item_id));
      if (url)
        return {
          title: 'Reminder',
          body: 'A snoozed item is back in your Inbox.',
          tag: item.event_key,
          kind: 'reminder',
          url,
        };
      return;
    }
    const row = await runtime.transaction(workspaceId, agentCompatibility, async tx => {
      await requireRow(tx, actor, tableId, rowId);
      const info = await rowTitle(tx, tableId, rowId);
      if (!info) return;
      const number = tableId === (await tasksTableId(tx)) ? await taskNumberOf(tx, tableId, rowId) : null;
      return { title: cleanText(info.title ?? 'Inbox item'), key: number === null ? null : formatTaskKey(number) };
    });
    if (!row) return;
    const url =
      (row.key ? await options.taskLink?.(workspaceId, row.key) : undefined) ??
      (await options.rowLink(workspaceId, tableId, rowId));
    const label = row.key ? `${row.key} · ${row.title}` : row.title;
    return {
      title: kindTitles[item.kind] ?? 'Inbox',
      body: (item.summary ? `${label} — ${cleanText(item.summary)}` : label).slice(0, 240),
      url: url ?? '/',
      tag: item.event_key,
      kind: item.kind,
    };
  }

  async function send(workspaceId: string, actor: HumanActor, item: Claim, attention: readonly PushEvent[]) {
    let status: 'accepted' | 'retry' | 'failed' | 'skipped' = 'skipped';
    let gone = false;
    let payload;
    try {
      payload = await payloadFor(workspaceId, actor, item, attention);
    } catch (error) {
      if (!(error instanceof AccessDenied)) throw error;
    }
    if (payload) {
      const result = await sendWebPush({
        subscription: { endpoint: item.endpoint, p256dh: item.p256dh, auth: item.auth },
        payload,
        vapid,
        urgency: item.kind === 'waiting' || item.kind === 'failed' ? 'high' : 'normal',
        ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      }).catch(() => ({ status: 'retry' as const }));
      gone = result.status === 'gone';
      status = result.status === 'sent' ? 'accepted' : result.status === 'retry' ? 'retry' : 'failed';
    }
    await runtime.transaction(workspaceId, agentCompatibility, async tx => {
      const updated = await tx.client.query(
        `UPDATE ${relation(tx, 'tf_push_deliveries')} SET status=$5,updated_at=clock_timestamp(),
           next_attempt_at=CASE WHEN $5='retry' THEN clock_timestamp()+make_interval(secs=>$6) END
         WHERE membership_id=$1 AND subscription_id=$2 AND event_key=$3 AND attempts=$4 AND status='sending'`,
        [
          actor.membershipId,
          item.id,
          item.event_key,
          item.attempts,
          status,
          Math.min(3600, 10 * 2 ** Math.min(item.attempts, 9)),
        ],
      );
      if (!updated.rowCount) return;
      const subscriptions = relation(tx, 'tf_web_push_subscriptions');
      if (gone)
        await tx.client.query(`DELETE FROM ${subscriptions} WHERE id=$1 AND membership_id=$2`, [
          item.id,
          actor.membershipId,
        ]);
      if (status === 'accepted')
        await tx.client.query(
          `UPDATE ${subscriptions} SET last_delivered_at=clock_timestamp() WHERE id=$1 AND membership_id=$2`,
          [item.id, actor.membershipId],
        );
    });
    return status === 'accepted' ? 1 : 0;
  }

  return {
    async notify(workspaceId: string): Promise<number> {
      const members = await runtime.transaction(workspaceId, agentCompatibility, async tx => {
        if (!hasPushDeliveries(tx)) return [];
        const rows = await tx.client.query(
          `SELECT DISTINCT m.id,m.user_id FROM ${relation(tx, 'tf_memberships')} m
           JOIN ${relation(tx, 'tf_web_push_subscriptions')} s ON s.membership_id=m.id
           WHERE m.removed_at IS NULL`,
        );
        return z.array(z.object({ id: z.uuid(), user_id: z.string() })).parse(rows.rows);
      });
      let sent = 0;
      const errors: unknown[] = [];
      for (const { id: membershipId, user_id: userId } of members) {
        try {
          const actor: HumanActor = { kind: 'human', membershipId, userId };
          let attention: readonly PushEvent[] | undefined;
          try {
            const events = (await options.attentionItems?.(workspaceId, userId, membershipId)) ?? [];
            attention = [...new Map(events.map(event => [event.key, event])).values()];
          } catch (error) {
            errors.push(error);
          }
          const claims = await claim(workspaceId, actor, attention);
          for (const item of claims) {
            try {
              sent += await send(workspaceId, actor, item, attention ?? []);
            } catch (error) {
              errors.push(error);
            }
          }
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'Inbox notification sweep incomplete');
      return sent;
    },
  };
}
