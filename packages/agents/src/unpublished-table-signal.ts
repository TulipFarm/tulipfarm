import { z } from 'zod';
import { type HumanActor } from '@tulipfarm/access';
import type { TableProposalError } from '@tulipfarm/tables/proposal-contracts';
import { withHuman } from './saved-policy.ts';
import { relation, type AgentStorage } from './store.ts';

export type UnpublishedTableExecution = {
  proposalId: string;
  phase: string;
  errorCode: TableProposalError['code'] | (string & {}) | null;
  displayName: string;
};

const blockedTableInstructions: Partial<
  Record<TableProposalError['code'], (displayName: string, errorCode: string) => string>
> = {
  'table-activation-unavailable': displayName =>
    `Table "${displayName}" failed to activate because of a temporary conflict (error: table-activation-unavailable) and is not live yet. Do not treat it as missing or wire dependent workflows or rows to it; tell the person they can select Resume unfinished work on the proposal or approve a retry.`,
  'table-creation-definition-changed': displayName =>
    `Table "${displayName}" failed to activate because its stored schema definition did not match the approved proposal (error: table-creation-definition-changed). The table is not live yet. Do not wire dependent workflows or rows to it; explain the failure clearly and offer to create a fresh proposal.`,
  'proposal-stale': (displayName, errorCode) =>
    `Table "${displayName}" failed to apply (error: ${errorCode}) and is not live yet. Do not wire dependent workflows or rows to it; inspect current tables and propose a fresh table creation if needed, or explain the failure clearly to the person.`,
  'proposal-conflict': (displayName, errorCode) =>
    `Table "${displayName}" failed to apply (error: ${errorCode}) and is not live yet. Do not wire dependent workflows or rows to it; inspect current tables and propose a fresh table creation if needed, or explain the failure clearly to the person.`,
};

export function formatUnpublishedTableSignal(tableId: string, execution: UnpublishedTableExecution) {
  if (execution.phase === 'blocked') {
    const formatter = execution.errorCode
      ? blockedTableInstructions[execution.errorCode as TableProposalError['code']]
      : undefined;
    const instruction = formatter
      ? formatter(execution.displayName, execution.errorCode!)
      : `Table "${execution.displayName}" failed to apply${execution.errorCode ? ` (error: ${execution.errorCode})` : ''} and is not live yet. Do not treat it as missing or wire dependent workflows or rows to it; explain the failure clearly and offer to retry or propose a fresh table.`;
    return {
      error: 'table-creation-failed' as const,
      tableId,
      tableName: execution.displayName,
      proposalId: execution.proposalId,
      phase: 'blocked' as const,
      executionErrorCode: execution.errorCode,
      instruction,
    };
  }
  return {
    error: 'table-still-applying' as const,
    tableId,
    tableName: execution.displayName,
    proposalId: execution.proposalId,
    phase: execution.phase,
    instruction: `Table "${execution.displayName}" is still being created and applied (phase: ${execution.phase}). Wait briefly and check schema.status again before wiring dependent workflows or writing rows.`,
  };
}

export async function unpublishedTableSignal(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  tableId: string,
) {
  if (!z.uuid().safeParse(tableId).success) return null;
  const execution = await withHuman(runtime, workspaceId, actor, 'read', async tx => {
    const row = (
      await tx.client.query<{
        proposal_id: string;
        phase: string;
        error_code: string | null;
        display_name: string;
      }>(
        `SELECT
           e.proposal_id,
           e.phase,
           e.error_code,
           COALESCE(
             c.display_name,
             (
               SELECT plan->'after'->>'label'
               FROM jsonb_array_elements(p.manifest->'plans') plan
               WHERE plan->'input'->>'tableId' = ($1::uuid)::text
               LIMIT 1
             ),
             'Untitled table'
           ) AS display_name
         FROM ${relation(tx, 'tf_table_executions')} e
         JOIN ${relation(tx, 'tf_table_proposals')} p ON p.id = e.proposal_id
         LEFT JOIN ${relation(tx, 'tf_table_catalog')} c ON c.id = e.table_id
         WHERE e.table_id = $1::uuid
           AND (c.id IS NULL OR c.applied_revision IS NULL)
           AND p.redacted_at IS NULL
           AND p.membership_id = $2
           AND p.user_id = $3
         ORDER BY e.created_at DESC
         LIMIT 1`,
        [tableId, actor.membershipId, actor.userId],
      )
    ).rows[0];
    if (!row) return null;
    return {
      proposalId: row.proposal_id,
      phase: row.phase,
      errorCode: row.error_code,
      displayName: row.display_name,
    };
  }).catch((error: unknown) => {
    const code =
      typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code
        : undefined;
    if (code?.startsWith('42')) throw error;
    return null;
  });
  return execution ? formatUnpublishedTableSignal(tableId, execution) : null;
}
