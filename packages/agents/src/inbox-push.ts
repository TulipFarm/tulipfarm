import { z } from 'zod';
import { AccessDenied, requireTablePermission, type HumanActor } from '@tulipfarm/access';
import { formatTaskKey, taskNumberOf } from '@tulipfarm/tables/task-keys';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';
import { rowTitle } from './row-assignments.ts';
import { agentCompatibility, relation, type AgentStorage } from './store.ts';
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

const claimedItemSchema = z.object({
  id: z.uuid(),
  kind: z.string(),
  table_id: z.uuid(),
  row_id: z.uuid(),
  summary: z.string().nullable(),
  membership_id: z.uuid(),
  user_id: z.string(),
});

const claimedWorkflowFailureSchema = z.object({
  workflow_id: z.uuid(),
  latest_run_id: z.uuid(),
  summary: z.string(),
  failure_count: z.number(),
  auto_paused: z.boolean(),
  notify_paused: z.boolean(),
  workflow_name: z.string(),
  membership_id: z.uuid(),
});

const subscriptionRowSchema = z.object({
  id: z.uuid(),
  membership_id: z.uuid(),
  endpoint: z.string(),
  p256dh: z.string(),
  auth: z.string(),
});

type PushDelivery = {
  membershipId: string;
  payload: { title: string; body: string; url: string; tag: string; kind: string };
};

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
  workflowLink?: (workspaceId: string, workflowId: string, runId?: string) => Promise<string | undefined>;
  fetcher?: typeof fetch;
}) {
  const { runtime, vapid } = options;

  async function loadSubscriptionsByMembership(
    workspaceId: string,
    membershipIds: readonly string[],
  ): Promise<Map<string, z.infer<typeof subscriptionRowSchema>[]>> {
    if (!membershipIds.length) return new Map();
    const rows = await runtime.transaction(workspaceId, agentCompatibility, async tx => {
      if (!(await relationInstalled(tx.client, relation(tx, 'tf_web_push_subscriptions')))) return [];
      return z.array(subscriptionRowSchema).parse(
        (
          await tx.client.query(
            `SELECT id, membership_id, endpoint, p256dh, auth
             FROM ${relation(tx, 'tf_web_push_subscriptions')}
             WHERE membership_id = ANY($1::uuid[])`,
            [[...new Set(membershipIds)]],
          )
        ).rows,
      );
    });
    const byMembership = new Map<string, z.infer<typeof subscriptionRowSchema>[]>();
    for (const row of rows) {
      const list = byMembership.get(row.membership_id) ?? [];
      list.push(row);
      byMembership.set(row.membership_id, list);
    }
    return byMembership;
  }

  async function claimRowItems(workspaceId: string) {
    return runtime.transaction(workspaceId, agentCompatibility, async tx => {
      if (
        !(await relationInstalled(tx.client, relation(tx, 'tf_web_push_subscriptions'))) ||
        !(await relationInstalled(tx.client, relation(tx, 'tf_inbox_push_muted')))
      )
        return null;
      await tx.client.query(
        `UPDATE ${relation(tx, 'tf_inbox_items')}
         SET push_notified_at = clock_timestamp()
         WHERE push_notified_at IS NULL
           AND (done_at IS NOT NULL OR resolved_at IS NOT NULL OR created_at < clock_timestamp() - interval '1 hour')`,
      );
      const items = z.array(claimedItemSchema).parse(
        (
          await tx.client.query(
            `WITH due AS (
              SELECT i.id
              FROM ${relation(tx, 'tf_inbox_items')} i
              WHERE i.push_notified_at IS NULL AND i.done_at IS NULL AND i.resolved_at IS NULL
              ORDER BY i.created_at LIMIT 20 FOR UPDATE SKIP LOCKED
            ), marked AS (
              UPDATE ${relation(tx, 'tf_inbox_items')} i
              SET push_notified_at = clock_timestamp()
              FROM due WHERE i.id = due.id
              RETURNING i.*
            )
            SELECT m.id, m.kind, m.table_id, m.row_id, m.summary, m.membership_id, ms.user_id
            FROM marked m
            JOIN ${relation(tx, 'tf_memberships')} ms ON ms.id = m.membership_id AND ms.removed_at IS NULL
            WHERE EXISTS (
              SELECT 1 FROM ${relation(tx, 'tf_web_push_subscriptions')} s WHERE s.membership_id = m.membership_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM ${relation(tx, 'tf_inbox_push_muted')} x
              WHERE x.membership_id = m.membership_id AND x.kind = m.kind
            )
            ORDER BY m.created_at`,
          )
        ).rows,
      );
      const tasksId = await tasksTableId(tx);
      const messages = [];
      for (const item of items) {
        const actor: HumanActor = { kind: 'human', userId: item.user_id, membershipId: item.membership_id };
        const readable = await requireTablePermission(tx, actor, item.table_id, 'table.row.read').then(
          () => true,
          error => {
            if (error instanceof AccessDenied) return false;
            throw error;
          },
        );
        if (!readable) continue;
        const row = await rowTitle(tx, item.table_id, item.row_id);
        if (!row) continue;
        const number = item.table_id === tasksId ? await taskNumberOf(tx, item.table_id, item.row_id) : null;
        messages.push({ item, row, key: number === null ? null : formatTaskKey(number) });
      }
      return messages;
    });
  }

  async function claimWorkflowFailures(workspaceId: string) {
    return runtime.transaction(workspaceId, agentCompatibility, async tx => {
      if (
        !(await relationInstalled(tx.client, relation(tx, 'tf_workflow_failure_notifications'))) ||
        !(await relationInstalled(tx.client, relation(tx, 'tf_web_push_subscriptions'))) ||
        !(await relationInstalled(tx.client, relation(tx, 'tf_inbox_push_muted')))
      )
        return null;
      await tx.client.query(
        `UPDATE ${relation(tx, 'tf_workflow_failure_notifications')}
         SET push_notified_at = COALESCE(push_notified_at, clock_timestamp()),
             push_paused_notified_at = CASE WHEN auto_paused THEN COALESCE(push_paused_notified_at, clock_timestamp()) ELSE push_paused_notified_at END
         WHERE (push_notified_at IS NULL OR (auto_paused AND push_paused_notified_at IS NULL))
           AND (resolved_at IS NOT NULL OR updated_at < clock_timestamp() - interval '1 hour')`,
      );
      return z.array(claimedWorkflowFailureSchema).parse(
        (
          await tx.client.query(
            `WITH due AS (
              SELECT n.workflow_id, (n.auto_paused AND n.push_paused_notified_at IS NULL) AS notify_paused
              FROM ${relation(tx, 'tf_workflow_failure_notifications')} n
              WHERE n.resolved_at IS NULL
                AND (n.push_notified_at IS NULL OR (n.auto_paused AND n.push_paused_notified_at IS NULL))
              ORDER BY n.updated_at LIMIT 20 FOR UPDATE SKIP LOCKED
            ), marked AS (
              UPDATE ${relation(tx, 'tf_workflow_failure_notifications')} n
              SET push_notified_at = COALESCE(n.push_notified_at, clock_timestamp()),
                  push_paused_notified_at = CASE WHEN due.notify_paused THEN clock_timestamp() ELSE n.push_paused_notified_at END
              FROM due WHERE n.workflow_id = due.workflow_id
              RETURNING n.*, due.notify_paused
            )
            SELECT m.workflow_id, m.latest_run_id, m.summary, m.failure_count, m.auto_paused,
                   m.notify_paused, COALESCE(NULLIF(rev.definition->>'name', ''), 'Workflow') AS workflow_name,
                   ms.id AS membership_id
            FROM marked m
            JOIN ${relation(tx, 'tf_workflows')} w ON w.id = m.workflow_id
            JOIN ${relation(tx, 'tf_workflow_revisions')} rev ON rev.workflow_id = w.id AND rev.id = w.revision
            JOIN ${relation(tx, 'tf_memberships')} ms ON ms.id = COALESCE(m.recipient_membership_id, w.sponsor_membership_id, rev.author_membership_id) AND ms.removed_at IS NULL
            WHERE EXISTS (
              SELECT 1 FROM ${relation(tx, 'tf_web_push_subscriptions')} s WHERE s.membership_id = ms.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM ${relation(tx, 'tf_inbox_push_muted')} x
              WHERE x.membership_id = ms.id AND x.kind = 'failed'
            )
            ORDER BY m.workflow_id`,
          )
        ).rows,
      );
    });
  }

  async function deliver(workspaceId: string, deliveries: readonly PushDelivery[]) {
    if (!deliveries.length) return 0;
    const byMembership = await loadSubscriptionsByMembership(
      workspaceId,
      deliveries.map(d => d.membershipId),
    );
    const goneIds = new Set<string>();
    const deliveredIds = new Set<string>();
    let sent = 0;

    for (const delivery of deliveries) {
      const subs = byMembership.get(delivery.membershipId) ?? [];
      for (const sub of subs) {
        if (goneIds.has(sub.id)) continue;
        try {
          const result = await sendWebPush({
            subscription: { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
            payload: delivery.payload,
            vapid,
            urgency: delivery.payload.kind === 'waiting' || delivery.payload.kind === 'failed' ? 'high' : 'normal',
            ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          });
          if (result.status === 'sent') {
            sent++;
            deliveredIds.add(sub.id);
          } else if (result.status === 'gone') {
            goneIds.add(sub.id);
          }
        } catch {}
      }
    }

    if (goneIds.size || deliveredIds.size) {
      await runtime.transaction(workspaceId, agentCompatibility, async tx => {
        if (goneIds.size) {
          await tx.client.query(`DELETE FROM ${relation(tx, 'tf_web_push_subscriptions')} WHERE id = ANY($1::uuid[])`, [
            [...goneIds],
          ]);
        }
        if (deliveredIds.size) {
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_web_push_subscriptions')}
             SET last_delivered_at = clock_timestamp()
             WHERE id = ANY($1::uuid[])`,
            [[...deliveredIds]],
          );
        }
      });
    }

    return sent;
  }

  return {
    async notify(workspaceId: string): Promise<number> {
      const deliveries: PushDelivery[] = [];

      const rowMessages = await claimRowItems(workspaceId);
      if (rowMessages) {
        for (const { item, row, key } of rowMessages) {
          const link =
            (key && options.taskLink ? await options.taskLink(workspaceId, key) : undefined) ??
            (await options.rowLink(workspaceId, item.table_id, item.row_id));
          const title = kindTitles[item.kind] ?? 'Inbox';
          const rowText = cleanText(row.title ?? 'Inbox item');
          const label = key ? `${key} · ${rowText}` : rowText;
          const body = item.summary ? `${label} — ${cleanText(item.summary)}` : label;
          deliveries.push({
            membershipId: item.membership_id,
            payload: {
              title,
              body: body.slice(0, 240),
              url: link ?? '/',
              tag: `inbox:${item.kind}:${item.row_id}`,
              kind: item.kind,
            },
          });
        }
      }

      const workflowFailures = await claimWorkflowFailures(workspaceId);
      if (workflowFailures) {
        for (const item of workflowFailures) {
          const link = options.workflowLink
            ? await options.workflowLink(workspaceId, item.workflow_id, item.latest_run_id)
            : undefined;
          const title = item.notify_paused
            ? `Workflow paused: ${cleanText(item.workflow_name)}`
            : `Workflow failed: ${cleanText(item.workflow_name)}`;
          deliveries.push({
            membershipId: item.membership_id,
            payload: {
              title: title.slice(0, 120),
              body: cleanText(item.summary).slice(0, 240),
              url: link ?? '/',
              tag: `workflow-failure:${item.workflow_id}`,
              kind: 'failed',
            },
          });
        }
      }

      return deliver(workspaceId, deliveries);
    },
  };
}
