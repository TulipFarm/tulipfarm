import { createHash } from 'node:crypto';
import { canonical } from '@tulipfarm/workflow-snippets/canonical';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import type { AuthorizationTransaction } from '@tulipfarm/access';
import { ToolExecutionError, type ToolErrorCategory } from '@tulipfarm/access';

const workflowErrorCategories: Partial<Record<string, ToolErrorCategory>> = {
  'table-step-access-denied': 'Denied',
  'agent-step-access-denied': 'Denied',
  'record-source-denied': 'Denied',
  'sponsor-required': 'Denied',
  'sponsor-must-be-self': 'Denied',
  'sponsor-access-lost': 'Denied',
  'manager-handoff-required': 'Denied',
  'automation-receipt-missing': 'Denied',
  'automation-sponsorship-stale': 'Denied',
  'trigger-not-found': 'NotFound',
  'invalid-schedule': 'Validation',
  'schedule-in-past': 'Validation',
  'record-field-unavailable': 'Validation',
  'table-step-field-unavailable': 'Validation',
  'trigger-not-webhook': 'Validation',
  'command-conflict': 'Conflict',
  'stale-generation': 'Conflict',
  'revision-conflict': 'Conflict',
  'stale-revision': 'Conflict',
  'trigger-kind-changed': 'Conflict',
  'request-conflict': 'Conflict',
  'workflow-archived': 'Conflict',
  'workflow-not-archived': 'Conflict',
  'workflow-disabled': 'Denied',
  'workflow-inactive': 'Conflict',
  'trigger-disabled': 'Conflict',
  'wait-closed': 'Conflict',
  'run-not-retryable': 'Conflict',
  'run-outcome-unresolved': 'Conflict',
  'limit-reached': 'Conflict',
  'automation-source-stale': 'Conflict',
  'automation-destination-stale': 'Conflict',
  'automation-revision-stale': 'Conflict',
  'automation-draft-stale': 'Conflict',
  'automation-digest-conflict': 'Conflict',
  'automation-already-reviewed': 'Conflict',
};

export class WorkflowConflict extends ToolExecutionError {
  constructor(code = 'workflow-conflict') {
    super(Object.hasOwn(workflowErrorCategories, code) ? workflowErrorCategories[code] : undefined, code);
  }
}

export const workflowLimits = { workspace: 100, member: 25, workflow: 10, parked: 100 } as const;
export class WorkflowLimitReached extends WorkflowConflict {
  readonly scope: 'member' | 'workspace' | 'workflow' | 'parked';
  constructor(scope: 'member' | 'workspace' | 'workflow' | 'parked') {
    super('limit-reached');
    this.scope = scope;
  }
}

type AdministrativeInput = {
  commandId: string;
  expectedGeneration: number;
  generation: number;
  membershipId: string;
  operation: string;
  target: string;
  request: unknown;
};
export async function administrativeReplay(tx: AuthorizationTransaction, input: AdministrativeInput) {
  const table = qualified(tx.schema, 'tf_workflow_commands');
  const hash = createHash('sha256')
    .update(canonical([input.membershipId, input.operation, input.target, input.expectedGeneration, input.request]))
    .digest('hex');
  const previous = (await tx.client.query(`SELECT request_hash FROM ${table} WHERE id=$1`, [input.commandId])).rows[0];
  if (previous) {
    if (previous.request_hash !== hash) throw new WorkflowConflict('command-conflict');
    return true;
  }
  if (input.expectedGeneration !== input.generation) throw new WorkflowConflict('stale-generation');
  return false;
}

export async function administrativeCommand(
  tx: AuthorizationTransaction,
  input: AdministrativeInput,
  apply: () => Promise<void>,
) {
  if (await administrativeReplay(tx, input)) return;
  const table = qualified(tx.schema, 'tf_workflow_commands');
  const hash = createHash('sha256')
    .update(canonical([input.membershipId, input.operation, input.target, input.expectedGeneration, input.request]))
    .digest('hex');
  await apply();
  await tx.client.query(`INSERT INTO ${table} (id,request_hash) VALUES ($1,$2)`, [input.commandId, hash]);
}
