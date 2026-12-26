import { z } from 'zod';
import { AccessDenied, requireTablePermission, type HumanActor } from '@tulipfarm/access';
import { openBotDirectMessage, postBotMessage, type slackCredentialCipher } from '@tulipfarm/slack';
import { formatTaskKey, taskNumberOf } from '@tulipfarm/tables/task-keys';
import { readAssistantNames } from '@tulipfarm/conversations/assistant-name';
import { rowTitle } from './row-assignments.ts';
import { tasksTableId } from './task-reminders.ts';
import { agentCompatibility, relation, type AgentStorage } from './store.ts';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';
import { taskClarificationFieldSchema, type TaskClarificationField } from './task-clarification-contracts.ts';

const kindText: Record<string, string> = {
  assigned: 'Assigned to you',
  waiting: 'Waiting for you',
  finished: 'Agent finished',
  failed: 'Agent failed',
  mention: 'You were mentioned',
  reminder: 'Reminder',
};

const milestoneText: Record<string, string> = {
  working: 'Working',
  waiting: 'Needs you',
  done: 'Done',
  failed: 'Failed',
};

const originUpdateSchema = z.object({
  id: z.uuid(),
  table_id: z.uuid(),
  row_id: z.uuid(),
  milestone: z.enum(['working', 'waiting', 'done', 'failed']),
  summary: z.string(),
  slack_channel: z.string(),
  slack_thread_ts: z.string(),
});

const claimedSchema = z.object({
  id: z.uuid(),
  kind: z.string(),
  table_id: z.uuid(),
  row_id: z.uuid(),
  source_id: z.string().nullable(),
  summary: z.string().nullable(),
  membership_id: z.uuid(),
  user_id: z.string(),
  slack_user_id: z.string(),
});

const claimedWorkflowFailureSchema = z.object({
  workflow_id: z.uuid(),
  latest_run_id: z.uuid(),
  step_id: z.string().nullable(),
  error_code: z.string().nullable(),
  summary: z.string(),
  failure_count: z.number(),
  auto_paused: z.boolean(),
  notify_paused: z.boolean(),
  workflow_name: z.string(),
  membership_id: z.uuid(),
  slack_user_id: z.string(),
});

const plain = (value: string) =>
  value
    .replace(/[[\]<>*_`~|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export function createInboxSlackNotifier(options: {
  runtime: AgentStorage;
  appId: string;
  cipher: ReturnType<typeof slackCredentialCipher>;
  rowLink: (workspaceId: string, tableId: string, rowId: string) => Promise<string | undefined>;
  taskLink?: (workspaceId: string, key: string) => Promise<string | undefined>;
  workflowLink?: (workspaceId: string, workflowId: string, runId?: string) => Promise<string | undefined>;
  fixWorkflowLink?: (
    workspaceId: string,
    input: { workflowId: string; runId: string; error?: string | null; stepId?: string | null },
  ) => Promise<string | undefined>;
  fixTaskLink?: (workspaceId: string, taskId: string) => Promise<string | undefined>;
  fetcher?: typeof fetch;
}) {
  const { runtime } = options;

  async function claim(workspaceId: string, taskKeys: boolean) {
    return runtime.transaction(workspaceId, agentCompatibility, async tx => {
      if (
        !(await tx.client.query('SELECT to_regclass($1) IS NOT NULL AS ok', [relation(tx, 'tf_inbox_slack_muted')]))
          .rows[0]?.ok
      )
        return null;
      const installed = z
        .object({ id: z.uuid(), generation: z.number(), bot_credential: z.unknown() })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT id,generation,bot_credential FROM ${relation(tx, 'tf_slack_installations')} WHERE app_id=$1 AND state='active'`,
              [options.appId],
            )
          ).rows[0],
        );
      await tx.client.query(
        `UPDATE ${relation(tx, 'tf_inbox_items')} SET notified_at=clock_timestamp()
        WHERE notified_at IS NULL AND (done_at IS NOT NULL OR resolved_at IS NOT NULL OR created_at<clock_timestamp()-interval '1 hour' OR $1)`,
        [!installed],
      );
      if (!installed) return null;
      const items = z.array(claimedSchema).parse(
        (
          await tx.client.query(
            `WITH due AS (
              SELECT i.id FROM ${relation(tx, 'tf_inbox_items')} i
              WHERE i.notified_at IS NULL AND i.done_at IS NULL AND i.resolved_at IS NULL
              ORDER BY i.created_at LIMIT 20 FOR UPDATE SKIP LOCKED
            ), marked AS (
              UPDATE ${relation(tx, 'tf_inbox_items')} i SET notified_at=clock_timestamp() FROM due WHERE i.id=due.id
              RETURNING i.*
            )
            SELECT m.id,m.kind,m.table_id,m.row_id,m.source_id,m.summary,m.membership_id,ms.user_id,s.slack_user_id
            FROM marked m
            JOIN ${relation(tx, 'tf_memberships')} ms ON ms.id=m.membership_id AND ms.removed_at IS NULL
            JOIN ${relation(tx, 'tf_slack_identities')} s ON s.membership_id=m.membership_id AND s.installation_id=$1
              AND s.generation=$2 AND s.state<>'revoked'
            WHERE NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_inbox_slack_muted')} x WHERE x.membership_id=m.membership_id AND x.kind=m.kind)
            ORDER BY m.created_at`,
            [installed.id, installed.generation],
          )
        ).rows,
      );
      const messages = [];
      const tasksId = taskKeys ? await tasksTableId(tx) : null;
      const hasClarifications = await relationInstalled(tx.client, relation(tx, 'tf_row_clarifications'));
      for (const item of items) {
        const actor: HumanActor = { kind: 'human', userId: item.user_id, membershipId: item.membership_id };
        const readable = await requireTablePermission(tx, actor, item.table_id, 'table.row.read').then(
          () => true,
          error => {
            if (error instanceof AccessDenied) return false;
            throw error;
          },
        );
        const row = readable ? await rowTitle(tx, item.table_id, item.row_id) : null;
        const number = row && item.table_id === tasksId ? await taskNumberOf(tx, item.table_id, item.row_id) : null;
        let clarification: {
          id: string;
          title: string;
          summary: string | null;
          fields: TaskClarificationField[];
        } | null = null;
        if (row && item.kind === 'waiting' && hasClarifications) {
          const found = (
            await tx.client.query(
              `SELECT id, title, summary, fields FROM ${relation(tx, 'tf_row_clarifications')}
               WHERE table_id = $1 AND row_id = $2 AND status = 'open'
               ORDER BY created_at DESC LIMIT 1`,
              [item.table_id, item.row_id],
            )
          ).rows[0] as { id: string; title: string; summary: string | null; fields: unknown } | undefined;
          if (found) {
            const parsedFields = z.array(taskClarificationFieldSchema).safeParse(found.fields);
            if (parsedFields.success) {
              clarification = {
                id: found.id,
                title: found.title,
                summary: found.summary,
                fields: parsedFields.data,
              };
            }
          }
        }
        if (row) messages.push({ item, row, key: number === null ? null : formatTaskKey(number), clarification });
      }
      const assistantNameOf = await readAssistantNames(
        tx,
        items.map(item => item.membership_id),
      );
      return { installed, messages, assistantNameOf };
    });
  }

  async function claimOriginUpdates(workspaceId: string, taskKeys: boolean) {
    return runtime.transaction(workspaceId, agentCompatibility, async tx => {
      if (!(await relationInstalled(tx.client, relation(tx, 'tf_task_origin_updates')))) return null;
      const installed = z
        .object({ id: z.uuid(), generation: z.number(), bot_credential: z.unknown() })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT id,generation,bot_credential FROM ${relation(tx, 'tf_slack_installations')} WHERE app_id=$1 AND state='active'`,
              [options.appId],
            )
          ).rows[0],
        );
      if (!installed) return null;
      const updates = z.array(originUpdateSchema).parse(
        (
          await tx.client.query(
            `WITH due AS (
              SELECT u.id FROM ${relation(tx, 'tf_task_origin_updates')} u
              JOIN ${relation(tx, 'tf_task_origin_channels')} c
                ON c.table_id = u.table_id AND c.row_id = u.row_id
              WHERE u.delivered_at IS NULL
                AND c.channel_kind = 'slack'
                AND c.slack_installation_id = $1
                AND c.slack_generation = $2
                AND c.slack_channel IS NOT NULL
                AND c.slack_thread_ts IS NOT NULL
              ORDER BY u.created_at LIMIT 20 FOR UPDATE OF u SKIP LOCKED
            ), marked AS (
              UPDATE ${relation(tx, 'tf_task_origin_updates')} u SET delivered_at = clock_timestamp()
              FROM due WHERE u.id = due.id
              RETURNING u.id, u.table_id, u.row_id, u.milestone, u.summary, u.created_at
            )
            SELECT m.id, m.table_id, m.row_id, m.milestone, m.summary, c.slack_channel, c.slack_thread_ts
            FROM marked m
            JOIN ${relation(tx, 'tf_task_origin_channels')} c
              ON c.table_id = m.table_id AND c.row_id = m.row_id
            ORDER BY m.created_at`,
            [installed.id, installed.generation],
          )
        ).rows,
      );
      const tasksId = taskKeys ? await tasksTableId(tx) : null;
      const messages = [];
      for (const update of updates) {
        const row = await rowTitle(tx, update.table_id, update.row_id);
        if (!row) continue;
        const number = update.table_id === tasksId ? await taskNumberOf(tx, update.table_id, update.row_id) : null;
        messages.push({ update, row, key: number === null ? null : formatTaskKey(number) });
      }
      return { installed, messages };
    });
  }

  async function claimWorkflowFailures(workspaceId: string) {
    return runtime.transaction(workspaceId, agentCompatibility, async tx => {
      if (!(await relationInstalled(tx.client, relation(tx, 'tf_workflow_failure_notifications')))) return null;
      const installed = z
        .object({ id: z.uuid(), generation: z.number(), bot_credential: z.unknown() })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT id,generation,bot_credential FROM ${relation(tx, 'tf_slack_installations')} WHERE app_id=$1 AND state='active'`,
              [options.appId],
            )
          ).rows[0],
        );
      if (!installed) {
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_workflow_failure_notifications')}
          SET notified_at=COALESCE(notified_at,clock_timestamp()),
              paused_notified_at=CASE WHEN auto_paused THEN COALESCE(paused_notified_at,clock_timestamp()) ELSE paused_notified_at END
          WHERE resolved_at IS NULL AND (notified_at IS NULL OR (auto_paused AND paused_notified_at IS NULL))`,
        );
        return null;
      }
      const failures = z.array(claimedWorkflowFailureSchema).parse(
        (
          await tx.client.query(
            `WITH due AS (
              SELECT workflow_id,(auto_paused AND paused_notified_at IS NULL) AS notify_paused
              FROM ${relation(tx, 'tf_workflow_failure_notifications')}
              WHERE resolved_at IS NULL AND (notified_at IS NULL OR (auto_paused AND paused_notified_at IS NULL))
              ORDER BY updated_at LIMIT 20 FOR UPDATE SKIP LOCKED
            ), marked AS (
              UPDATE ${relation(tx, 'tf_workflow_failure_notifications')} fn
              SET notified_at=COALESCE(fn.notified_at,clock_timestamp()),
                  paused_notified_at=CASE WHEN due.notify_paused THEN clock_timestamp() ELSE fn.paused_notified_at END
              FROM due WHERE fn.workflow_id=due.workflow_id
              RETURNING fn.workflow_id,fn.latest_run_id,fn.step_id,fn.error_code,fn.summary,fn.failure_count,fn.auto_paused,due.notify_paused,fn.recipient_membership_id
            )
            SELECT m.workflow_id,m.latest_run_id,m.step_id,m.error_code,m.summary,m.failure_count,m.auto_paused,m.notify_paused,
              COALESCE(NULLIF(rev.definition->>'name',''),'Workflow') AS workflow_name,
              ms.id AS membership_id,s.slack_user_id
            FROM marked m
            JOIN ${relation(tx, 'tf_workflows')} w ON w.id=m.workflow_id
            JOIN ${relation(tx, 'tf_workflow_revisions')} rev ON rev.workflow_id=w.id AND rev.id=w.revision
            JOIN ${relation(tx, 'tf_memberships')} ms ON ms.id=COALESCE(m.recipient_membership_id,w.sponsor_membership_id,rev.author_membership_id) AND ms.removed_at IS NULL
            JOIN ${relation(tx, 'tf_slack_identities')} s ON s.membership_id=ms.id AND s.installation_id=$1
              AND s.generation=$2 AND s.state<>'revoked'
            WHERE NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_inbox_slack_muted')} x WHERE x.membership_id=ms.id AND x.kind='failed')
            ORDER BY m.workflow_id`,
            [installed.id, installed.generation],
          )
        ).rows,
      );
      const assistantNameOf = await readAssistantNames(
        tx,
        failures.map(failure => failure.membership_id),
      );
      return { installed, failures, assistantNameOf };
    });
  }

  async function retryWorkflowFailure(workspaceId: string, workflowId: string, notifyPaused: boolean) {
    await runtime.transaction(workspaceId, agentCompatibility, tx =>
      tx.client.query(
        notifyPaused
          ? `UPDATE ${relation(tx, 'tf_workflow_failure_notifications')} SET paused_notified_at=NULL WHERE workflow_id=$1`
          : `UPDATE ${relation(tx, 'tf_workflow_failure_notifications')} SET notified_at=NULL WHERE workflow_id=$1`,
        [workflowId],
      ),
    );
  }

  async function retry(workspaceId: string, itemId: string) {
    await runtime.transaction(workspaceId, agentCompatibility, tx =>
      tx.client.query(`UPDATE ${relation(tx, 'tf_inbox_items')} SET notified_at=NULL WHERE id=$1`, [itemId]),
    );
  }

  async function retryOriginUpdate(workspaceId: string, updateId: string) {
    await runtime.transaction(workspaceId, agentCompatibility, tx =>
      tx.client.query(`UPDATE ${relation(tx, 'tf_task_origin_updates')} SET delivered_at=NULL WHERE id=$1`, [updateId]),
    );
  }

  async function recordOriginDeliveredTs(workspaceId: string, updateId: string, ts: string) {
    await runtime.transaction(workspaceId, agentCompatibility, tx =>
      tx.client.query(`UPDATE ${relation(tx, 'tf_task_origin_updates')} SET delivered_ts=$2 WHERE id=$1`, [
        updateId,
        ts,
      ]),
    );
  }

  async function notify(workspaceId: string) {
    let sent = 0;
    const claimed = await claim(workspaceId, Boolean(options.taskLink));
    if (claimed?.messages.length) {
      const token = options.cipher.decrypt(
        { workspaceId, installationId: claimed.installed.id, generation: claimed.installed.generation, kind: 'bot' },
        claimed.installed.bot_credential,
      );
      for (const { item, row, key, clarification } of claimed.messages) {
        try {
          const link =
            key && options.taskLink
              ? await options.taskLink(workspaceId, key)
              : await options.rowLink(workspaceId, item.table_id, item.row_id);
          const name = plain(key ? `${key} ${row.title ?? 'Untitled task'}` : (row.title ?? 'Untitled row'));
          const fixLink =
            item.kind === 'failed' && item.source_id && options.fixTaskLink
              ? await options.fixTaskLink(workspaceId, item.source_id)
              : undefined;
          const text = [
            `*${kindText[item.kind] ?? 'Inbox'}*: ${plain(item.summary ?? '')}`.replace(/: $/, ''),
            `${link ? `[${name}](${link})` : name} in ${plain(row.table)}${fixLink ? ` · [Fix with ${claimed.assistantNameOf(item.membership_id)}](${fixLink})` : ''}`,
          ].join('\n');
          const clarificationBlocks = clarification
            ? [
                {
                  type: 'section' as const,
                  text: {
                    type: 'mrkdwn' as const,
                    text: [
                      `*${plain(clarification.title)}*`,
                      ...(clarification.summary ? [plain(clarification.summary)] : []),
                      ...clarification.fields.map(f => `• ${plain(f.label)}`),
                    ].join('\n'),
                  },
                },
                {
                  type: 'actions' as const,
                  elements: [
                    {
                      type: 'button' as const,
                      action_id: `tf_task_clarify:${clarification.id}`,
                      style: 'primary' as const,
                      text: { type: 'plain_text' as const, text: 'Answer in Slack' },
                      value: clarification.id,
                    },
                  ],
                },
              ]
            : undefined;
          const channel = await openBotDirectMessage(token, item.slack_user_id, options.fetcher);
          const outcome = await postBotMessage({
            token,
            channel,
            text,
            ...(clarificationBlocks ? { blocks: clarificationBlocks as never } : {}),
            ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          });
          if (outcome.kind === 'sent') sent += 1;
          else if (outcome.kind === 'retry') await retry(workspaceId, item.id);
        } catch {}
      }
    }
    const originClaimed = await claimOriginUpdates(workspaceId, Boolean(options.taskLink));
    if (originClaimed?.messages.length) {
      const token = options.cipher.decrypt(
        {
          workspaceId,
          installationId: originClaimed.installed.id,
          generation: originClaimed.installed.generation,
          kind: 'bot',
        },
        originClaimed.installed.bot_credential,
      );
      for (const { update, row, key } of originClaimed.messages) {
        try {
          const link =
            key && options.taskLink
              ? await options.taskLink(workspaceId, key)
              : await options.rowLink(workspaceId, update.table_id, update.row_id);
          const name = plain(key ? `${key} ${row.title ?? 'Untitled task'}` : (row.title ?? 'Untitled task'));
          const text = [
            `*${milestoneText[update.milestone] ?? update.milestone}* · ${link ? `[${name}](${link})` : name}`,
            plain(update.summary),
          ]
            .filter(Boolean)
            .join('\n');
          const outcome = await postBotMessage({
            token,
            channel: update.slack_channel,
            rootTs: update.slack_thread_ts,
            text,
            ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          });
          if (outcome.kind === 'sent') {
            sent += 1;
            await recordOriginDeliveredTs(workspaceId, update.id, outcome.ts);
          } else if (outcome.kind === 'retry') {
            await retryOriginUpdate(workspaceId, update.id);
          }
        } catch {}
      }
    }
    const workflowClaimed = await claimWorkflowFailures(workspaceId);
    if (workflowClaimed?.failures.length) {
      const token = options.cipher.decrypt(
        {
          workspaceId,
          installationId: workflowClaimed.installed.id,
          generation: workflowClaimed.installed.generation,
          kind: 'bot',
        },
        workflowClaimed.installed.bot_credential,
      );
      for (const failure of workflowClaimed.failures) {
        try {
          const wfLink = options.workflowLink
            ? await options.workflowLink(workspaceId, failure.workflow_id, failure.latest_run_id)
            : undefined;
          const fixLink = options.fixWorkflowLink
            ? await options.fixWorkflowLink(workspaceId, {
                workflowId: failure.workflow_id,
                runId: failure.latest_run_id,
                error: failure.error_code,
                stepId: failure.step_id,
              })
            : undefined;
          const wfName = plain(failure.workflow_name);
          const heading = failure.notify_paused
            ? `*Workflow paused after ${failure.failure_count} consecutive failures*: ${wfName}`
            : `*Workflow failing*: ${wfName}`;
          const links = [
            ...(fixLink ? [`[Fix with ${workflowClaimed.assistantNameOf(failure.membership_id)}](${fixLink})`] : []),
            ...(wfLink ? [`[Open workflow](${wfLink})`] : []),
          ].join(' · ');
          const text = [
            heading,
            plain(failure.summary),
            ...(failure.notify_paused
              ? ['Paused automatically so it stops failing. Fix the issue and turn the workflow back on.']
              : []),
            ...(links ? [links] : []),
          ].join('\n');
          const channel = await openBotDirectMessage(token, failure.slack_user_id, options.fetcher);
          const outcome = await postBotMessage({
            token,
            channel,
            text,
            ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          });
          if (outcome.kind === 'sent') sent += 1;
          else if (outcome.kind === 'retry')
            await retryWorkflowFailure(workspaceId, failure.workflow_id, failure.notify_paused);
        } catch {}
      }
    }
    return sent;
  }

  return { notify };
}
