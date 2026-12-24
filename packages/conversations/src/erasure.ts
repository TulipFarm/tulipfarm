import { createHash } from 'node:crypto';
import { z } from 'zod';
import { lockAuthorization, uuidSchema, type AuthorizationTransaction } from '@tulipfarm/access';
import { removeExecutionObject, type ExecutionObjectBytes } from '@tulipfarm/execution';
import { errorAttributes, log } from '@tulipfarm/observability';
import { planDocumentObjectPath } from '@tulipfarm/plan-documents';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import type { AttachmentBytes } from './attachments.ts';
import type { ConversationRuntime } from './runtime.ts';

export const chatRetentionDays = 30;
const erasureVersion = 186;
const batch = 5;

export type ChatObjectBytes = AttachmentBytes & Pick<ExecutionObjectBytes, 'retireExecutionChunk'>;

const rowFilesSchema = z.array(
  z.object({ id: uuidSchema, object_key: uuidSchema, size: z.coerce.number().int(), sha256: z.string() }),
);
const storedSchema = z
  .object({
    copies: z.array(uuidSchema),
    attachments: z.array(uuidSchema),
    documents: z.array(z.string()),
    sandbox: z.array(
      z.object({ areaId: uuidSchema, objectId: uuidSchema, size: z.number().int(), sha256: z.string() }),
    ),
  })
  .nullable();

export function createConversationErasure(runtime: ConversationRuntime, bytes: ChatObjectBytes | null) {
  const cursors = new Map<string, string>();
  const table = (tx: AuthorizationTransaction, name: string) => qualified(tx.schema, name);
  const transaction = <T>(workspaceId: string, operation: (tx: AuthorizationTransaction) => Promise<T>) =>
    runtime.transaction(workspaceId, commonCompatibility, async tx => {
      await lockAuthorization(tx);
      return operation(tx);
    });

  async function due(workspaceId: string) {
    return runtime.transaction(workspaceId, commonCompatibility, async tx => {
      if (((tx as { commonVersion?: number }).commonVersion ?? 0) < erasureVersion) return [];
      const { rows } = await tx.client.query(
        `SELECT id FROM ${table(tx, 'tf_conversations')}
         WHERE deleted_at < clock_timestamp() - make_interval(days => $1) AND erased_at IS NULL
           AND ($2::uuid IS NULL OR id > $2) ORDER BY id LIMIT $3`,
        [chatRetentionDays, cursors.get(workspaceId) ?? null, batch],
      );
      return z.array(z.object({ id: uuidSchema })).parse(rows);
    });
  }

  async function copyRowFiles(workspaceId: string, conversationId: string, store: ChatObjectBytes) {
    const files = await transaction(workspaceId, async tx =>
      rowFilesSchema.parse(
        (
          await tx.client.query(
            `SELECT r.id,r.object_key,r.size,r.sha256 FROM ${table(tx, 'tf_row_attachments')} r
             JOIN ${table(tx, 'tf_conversation_attachments')} a ON a.id=r.chat_attachment_id
             WHERE a.conversation_id=$1 ORDER BY r.id`,
            [conversationId],
          )
        ).rows,
      ),
    );
    for (const file of files) {
      const content = await store.read(`${workspaceId}/${file.object_key}`, file.size);
      if (content.length !== file.size || createHash('sha256').update(content).digest('hex') !== file.sha256)
        throw new Error('A table file could not be copied out of a deleted chat');
      await store.putIfAbsent(`${workspaceId}/${file.id}`, content);
    }
    return files.map(file => file.id);
  }

  async function erase(workspaceId: string, conversationId: string) {
    const copied = bytes ? await copyRowFiles(workspaceId, conversationId, bytes) : [];
    const stored = await transaction(workspaceId, async tx => {
      const value = storedSchema.parse(
        (
          await tx.client.query(`SELECT ${table(tx, 'tf_erase_conversation_files')}($1,$2::uuid[]) AS stored`, [
            conversationId,
            copied,
          ])
        ).rows[0].stored,
      );
      if (!bytes && value && Object.values(value).some(items => items.length))
        throw new Error('A deleted chat has stored files but no object storage is configured');
      return value;
    });
    if (!stored) return false;
    if (bytes) {
      for (const key of [...stored.copies, ...stored.attachments]) await bytes.remove(`${workspaceId}/${key}`);
      for (const key of stored.documents) await bytes.remove(planDocumentObjectPath(workspaceId, key));
      const signal = new AbortController().signal;
      for (const object of stored.sandbox) await removeExecutionObject(bytes, { workspaceId, ...object }, signal);
    }
    return transaction(workspaceId, async tx =>
      z
        .boolean()
        .parse(
          (await tx.client.query(`SELECT ${table(tx, 'tf_erase_conversation')}($1) AS erased`, [conversationId]))
            .rows[0].erased,
        ),
    );
  }

  async function sweep(workspaceId: string, stopped: () => boolean = () => false) {
    const chats = await due(workspaceId);
    let erased = 0;
    for (const chat of chats) {
      if (stopped()) return erased;
      try {
        if (await erase(workspaceId, chat.id)) erased++;
      } catch (error) {
        log('error', 'activity', 'call_failed', {
          ...errorAttributes(error),
          operation: 'chat.erase',
          'workspace.id': workspaceId,
          'conversation.id': chat.id,
        });
      }
      cursors.set(workspaceId, chat.id);
    }
    if (chats.length < batch) cursors.delete(workspaceId);
    return erased;
  }

  return { sweep };
}
