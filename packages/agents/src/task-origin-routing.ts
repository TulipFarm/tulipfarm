import { randomUUID } from 'node:crypto';
import { AccessDenied, requireTablePermission, type HumanActor } from '@tulipfarm/access';
import { formatTaskKey, taskNumberOf } from '@tulipfarm/tables/task-keys';
import { findTaskByDeliveredMessage, listActiveOriginTasks } from '@tulipfarm/tables/task-origin';
import { privateTaskVisible } from '@tulipfarm/tables/task-privacy';
import { deliverComment, rowTitle } from './row-assignments.ts';
import { relation, type AgentTransaction } from './store.ts';
import { taskOfKey } from './task-tools.ts';

const taskKeyPattern = /\bTUL-(\d+)\b/i;

export type RouteOriginReplyInput = {
  text: string;
  slackChannel?: string | undefined;
  replyToTs?: string | undefined;
};

export type RouteOriginReplyResult =
  | { routed: true; tableId: string; rowId: string; key: string | null }
  | { routed: false };

async function resolveTarget(
  tx: AgentTransaction,
  actor: HumanActor,
  input: RouteOriginReplyInput,
): Promise<{ tableId: string; rowId: string; key: string | null } | null> {
  if (input.slackChannel && input.replyToTs) {
    const byMessage = await findTaskByDeliveredMessage(tx, input.slackChannel, input.replyToTs);
    if (byMessage) {
      const readable = await requireTablePermission(tx, actor, byMessage.tableId, 'table.row.read').then(
        () => true,
        error => {
          if (error instanceof AccessDenied) return false;
          throw error;
        },
      );
      if (readable && (await privateTaskVisible(tx, actor.membershipId, byMessage.tableId, byMessage.rowId))) {
        const number = await taskNumberOf(tx, byMessage.tableId, byMessage.rowId);
        return { ...byMessage, key: number === null ? null : formatTaskKey(number) };
      }
    }
  }
  const match = taskKeyPattern.exec(input.text);
  if (match) {
    try {
      const found = await taskOfKey(tx, actor, match[0].toUpperCase());
      return { tableId: found.tableId, rowId: found.record.id, key: found.key };
    } catch {
      return null;
    }
  }
  return null;
}

export async function routeOriginReply(
  tx: AgentTransaction,
  actor: HumanActor,
  input: RouteOriginReplyInput,
): Promise<RouteOriginReplyResult> {
  const body = input.text.trim();
  if (!body) return { routed: false };
  const target = await resolveTarget(tx, actor, input);
  if (!target) return { routed: false };
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_row_thread_items')}(id,table_id,row_id,kind,author_membership_id,body)
     VALUES($1,$2,$3,'comment',$4,$5)`,
    [randomUUID(), target.tableId, target.rowId, actor.membershipId, body.slice(0, 20000)],
  );
  await deliverComment(
    tx,
    target.tableId,
    target.rowId,
    { membershipId: actor.membershipId, agentId: null, agentWritten: false },
    body,
  );
  return { routed: true, tableId: target.tableId, rowId: target.rowId, key: target.key };
}

export async function activeOriginTasksContext(
  tx: AgentTransaction,
  actor: HumanActor,
  conversationId: string,
): Promise<string | null> {
  const active = await listActiveOriginTasks(tx, conversationId, actor.membershipId);
  if (!active.length) return null;
  const lines: string[] = [];
  for (const item of active) {
    const readable = await requireTablePermission(tx, actor, item.tableId, 'table.row.read').then(
      () => true,
      error => {
        if (error instanceof AccessDenied) return false;
        throw error;
      },
    );
    if (!readable) continue;
    const row = await rowTitle(tx, item.tableId, item.rowId);
    if (!row) continue;
    const number = await taskNumberOf(tx, item.tableId, item.rowId);
    const label = number === null ? item.rowId : formatTaskKey(number);
    lines.push(`- ${label} (${item.runState}): ${row.title ?? 'Untitled task'}`);
  }
  if (!lines.length) return null;
  return `Active tasks linked to this conversation:\n${lines.join('\n')}`;
}
