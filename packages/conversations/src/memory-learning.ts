import type { HumanActor } from '@tulipfarm/access';
import { savePersonalMemorySchema } from '@tulipfarm/memory-core/personal-memory-contracts';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import type { PersonalMemoryTransaction } from './keep-personal-memory.ts';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';

export const memoryLearningVersion = 98;

export type MemoryEdit =
  | { readonly kind: 'add'; readonly before: null; readonly after: string }
  | { readonly kind: 'change'; readonly before: string; readonly after: string }
  | { readonly kind: 'remove'; readonly before: string; readonly after: null };

export async function memoryLearningInstalled(tx: PersonalMemoryTransaction) {
  if (tx.commonVersion !== undefined) return tx.commonVersion >= memoryLearningVersion;
  return Boolean(await relationInstalled(tx.client, qualified(tx.schema, 'tf_memory_learning')));
}

function occurrences(text: string, part: string) {
  let count = 0;
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) count++;
  return count;
}

const bareLine = /^\s*(?:[-*+]|\d+[.)])?\s*$/;

export function applyMemoryEdit(text: string, edit: MemoryEdit): string | undefined {
  let next: string;
  if (edit.kind === 'add') {
    if (text.includes(edit.after.trim())) return undefined;
    const kept = text.replace(/\s+$/, '');
    next = kept ? `${kept}\n${edit.after.trim()}` : edit.after.trim();
  } else {
    if (occurrences(text, edit.before) !== 1) return undefined;
    const at = text.indexOf(edit.before);
    const lineStart = text.lastIndexOf('\n', at) + 1;
    const lineEnd = text.indexOf('\n', at + edit.before.length);
    const end = lineEnd === -1 ? text.length : lineEnd;
    const line = text.slice(lineStart, at) + (edit.after ?? '') + text.slice(at + edit.before.length, end);
    const removed = edit.kind === 'remove' && bareLine.test(line);
    next = removed
      ? text.slice(0, lineStart) + text.slice(lineEnd === -1 ? end : end + 1)
      : text.slice(0, lineStart) + line + text.slice(end);
    next = next.replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '');
  }
  if (next === text || !savePersonalMemorySchema.safeParse({ content: next, expectedRevision: 0 }).success)
    return undefined;
  return next;
}

const table = (tx: PersonalMemoryTransaction, name: string) => qualified(tx.schema, name);

export async function lockMemoryLearning(tx: PersonalMemoryTransaction, actor: HumanActor) {
  await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 761041))', [
    `${tx.schema}:${actor.membershipId}`,
  ]);
}

export async function recordDirectMemoryChange(tx: PersonalMemoryTransaction, actor: HumanActor) {
  if (!(await memoryLearningInstalled(tx))) return;
  await tx.client.query(
    `INSERT INTO ${table(tx, 'tf_memory_learning')} (membership_id,manual_at) VALUES ($1,clock_timestamp())
    ON CONFLICT (membership_id) DO UPDATE SET manual_at=EXCLUDED.manual_at`,
    [actor.membershipId],
  );
}

export async function lastDirectMemoryChange(tx: PersonalMemoryTransaction, actor: HumanActor) {
  const result = await tx.client.query<{ manual_at: string }>(
    `SELECT manual_at::text AS manual_at FROM ${table(tx, 'tf_memory_learning')} WHERE membership_id=$1`,
    [actor.membershipId],
  );
  return result.rows[0]?.manual_at ?? null;
}
