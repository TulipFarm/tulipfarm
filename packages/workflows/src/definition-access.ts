import { z } from 'zod';
import {
  AccessDenied,
  canAccessTable,
  requireWorkflowDefinitionSources,
  type AuthorizationTransaction,
  type HumanActor,
} from '@tulipfarm/access';
import { requireAgentStepReader } from './agent-steps.ts';
import { requireGrant } from './authorization.ts';
import { definitionSchema, idSchema, isTableStep, type Definition, type Trigger } from './contracts.ts';
import { authorizeIntegration, authorizeProviderTrigger } from './providers.ts';
import { requireRecordReader } from './record-triggers.ts';
import { table, type GmailTriggerAccess, type GmailTriggerActor } from './service-helpers.ts';
import { requireTableStepReader } from './table-steps.ts';

export type DefinitionAccess = ReturnType<typeof createDefinitionAccess>;

export async function gmailActor(tx: AuthorizationTransaction, membershipId: string): Promise<GmailTriggerActor> {
  const member = (
    await tx.client.query(`SELECT id, user_id FROM ${table(tx, 'tf_memberships')} WHERE id=$1 AND removed_at IS NULL`, [
      membershipId,
    ])
  ).rows[0];
  if (!member) throw new AccessDenied();
  return { membershipId: idSchema.parse(member.id), userId: z.string().parse(member.user_id) };
}

export function createDefinitionAccess(verifyGmail?: GmailTriggerAccess['verifyAccess']) {
  async function requireGmailAccess(
    tx: AuthorizationTransaction,
    trigger: Extract<Trigger, { kind: 'gmail' }>,
    membershipId: string,
  ) {
    if (verifyGmail) await verifyGmail(tx, await gmailActor(tx, membershipId), trigger.integrationId);
  }
  async function authorizeSource(tx: AuthorizationTransaction, trigger: Trigger, membershipId: string) {
    if (trigger.kind === 'provider') await authorizeProviderTrigger(tx, trigger, membershipId);
    if (trigger.kind === 'record' || trigger.kind === 'row') await requireRecordReader(tx, membershipId, trigger);
    if (trigger.kind === 'gmail') await requireGmailAccess(tx, trigger, membershipId);
  }
  async function requireDefinitionSources(tx: AuthorizationTransaction, definition: Definition, membershipId: string) {
    for (const trigger of definition.triggers) await authorizeSource(tx, trigger, membershipId);
    await requireTableStepReader(tx, membershipId, definition);
    for (const step of definition.steps)
      if (step.kind === 'http' && step.credential)
        await authorizeIntegration(tx, step.credential.integrationId, membershipId);
  }
  async function requireDefinitionProvenance(
    tx: AuthorizationTransaction,
    actor: HumanActor,
    workflowId: string,
    revision: string,
  ) {
    const row = (
      await tx.client.query(
        `SELECT definition FROM ${table(tx, 'tf_workflow_revisions')} WHERE workflow_id=$1 AND id=$2`,
        [workflowId, revision],
      )
    ).rows[0];
    if (!row) throw new AccessDenied();
    const parsed = definitionSchema.parse(row.definition);
    if (!parsed.triggers.some(trigger => trigger.kind === 'gmail')) {
      await requireWorkflowDefinitionSources(tx, actor, [{ kind: 'workflow-definition', workflowId, revision }]);
      return;
    }
    await requireGrant(tx, actor.membershipId, workflowId, 'read');
    for (const trigger of parsed.triggers) {
      await authorizeSource(tx, trigger, actor.membershipId);
    }
    for (const step of parsed.steps) {
      if (isTableStep(step) && !(await canAccessTable(tx, actor, step.tableId, 'table.row.read')))
        throw new AccessDenied();
      if (step.kind === 'http' && step.credential)
        await authorizeProviderTrigger(
          tx,
          { kind: 'provider', integrationId: step.credential.integrationId, event: 'created', minutes: 5 },
          actor.membershipId,
        );
    }
  }
  async function requireDefinitionRevision(
    tx: AuthorizationTransaction,
    actor: HumanActor,
    workflowId: string,
    revision: string,
  ) {
    await requireGrant(tx, actor.membershipId, workflowId, 'read');
    const row = (
      await tx.client.query(
        `SELECT s.definition,s.current,s.current OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_runs')} r WHERE r.workflow_id=$1 AND r.revision=$2 AND ((r.sponsorship_id IS NULL AND r.membership_id=$3 AND (r.request_key LIKE 'manual:%' OR r.request_key LIKE 'event:%')) OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_run_audience')} a WHERE a.run_id=r.id AND a.membership_id=$3))) AS visible FROM (SELECT d.definition,d.id=w.revision OR d.id IS NOT DISTINCT FROM w.active_revision AS current FROM ${table(tx, 'tf_workflows')} w JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=w.id WHERE w.id=$1 AND d.id=$2) s`,
        [workflowId, revision, actor.membershipId],
      )
    ).rows[0];
    if (!row?.visible) throw new AccessDenied();
    const definition = definitionSchema.parse(row.definition);
    await requireDefinitionSources(tx, definition, actor.membershipId);
    if (!row.current) await requireAgentStepReader(tx, actor.membershipId, definition);
    await requireDefinitionProvenance(tx, actor, workflowId, revision);
    return definition;
  }
  return {
    authorizeSource,
    requireDefinitionSources,
    requireDefinitionProvenance,
    requireDefinitionRevision,
    requireGmailAccess,
  };
}
