import { qualified } from './names.ts';
import type { SqlClient } from './transactions.ts';
import {
  reviewActionSchema,
  reviewPolicySchema,
  type ReviewAction,
  type ReviewPolicy,
} from './action-review-contracts.ts';
export {
  reviewActionSchema,
  reviewPolicySchema,
  type ReviewAction,
  type ReviewPolicy,
} from './action-review-contracts.ts';

export async function readReviewPolicy(tx: {
  client: SqlClient;
  schema: string;
  commonVersion?: number;
}): Promise<ReviewPolicy> {
  if (
    tx.commonVersion !== undefined &&
    Number.isInteger(tx.commonVersion) &&
    tx.commonVersion >= 1 &&
    tx.commonVersion < 113
  )
    return { mode: 'legacy', revision: 0, rule: null, interpretation: null, actions: [] };
  const result = await tx.client.query(
    `SELECT mode, revision, rule, interpretation, actions FROM ${qualified(tx.schema, 'tf_action_review')} WHERE id = 1 FOR SHARE`,
  );
  const parsed = reviewPolicySchema.safeParse(result.rows[0]);
  if (!parsed.success) throw new Error('Invalid workspace action review policy');
  const policy = parsed.data;
  if (
    policy.mode === 'ask'
      ? !policy.rule || !policy.interpretation || !policy.actions.length
      : policy.rule !== null || policy.interpretation !== null || policy.actions.length !== 0
  )
    throw new Error('Inconsistent workspace action review policy');
  return policy;
}

type ReviewTransaction = Parameters<typeof readReviewPolicy>[0];

export async function isAutoMode(tx: ReviewTransaction, minimumVersion = 113) {
  return (tx.commonVersion ?? minimumVersion) >= minimumVersion && (await readReviewPolicy(tx)).mode === 'auto';
}

export type ActionRisk = 'low' | 'high';

export async function runsWithoutAsking(tx: ReviewTransaction, risk: ActionRisk) {
  if ((tx.commonVersion ?? 113) < 113) return false;
  const { mode } = await readReviewPolicy(tx);
  return mode === 'auto' || (mode === 'risk' && risk === 'low');
}

export const autoExternalCallsVersion = 177;

export function autoModeSql(tx: Pick<ReviewTransaction, 'schema' | 'commonVersion'>, minimumVersion = 113) {
  return (tx.commonVersion ?? minimumVersion) < minimumVersion
    ? 'false'
    : `EXISTS (SELECT 1 FROM ${qualified(tx.schema, 'tf_action_review')} WHERE id=1 AND mode='auto')`;
}

export type PermissionMode = 'auto' | 'risk' | 'ask';

export function permissionModeSql(tx: Pick<ReviewTransaction, 'schema' | 'commonVersion'>) {
  return (tx.commonVersion ?? 113) < 113
    ? `'ask'`
    : `COALESCE((SELECT CASE WHEN mode IN ('auto','risk') THEN mode ELSE 'ask' END FROM ${qualified(tx.schema, 'tf_action_review')} WHERE id=1),'ask')`;
}

export function runsWithoutAskingSql(tx: Pick<ReviewTransaction, 'schema' | 'commonVersion'>, lowRisk: string) {
  return (tx.commonVersion ?? 113) < 113
    ? 'false'
    : `EXISTS (SELECT 1 FROM ${qualified(tx.schema, 'tf_action_review')} WHERE id=1 AND (mode='auto' OR (mode='risk' AND (${lowRisk}))))`;
}

export function mcpPolicyAllows(tx: Pick<ReviewTransaction, 'schema' | 'commonVersion'>, action: string) {
  const table = (name: string) => qualified(tx.schema, name);
  return `EXISTS (
    SELECT 1 FROM ${table('tf_mcp_policy_evaluations')} pe WHERE pe.action_id=${action}.id
      AND (${autoModeSql(tx, autoExternalCallsVersion)} OR ${action}.origin->>'kind'<>'named-task' AND EXISTS (
        SELECT 1 FROM ${table('tf_mcp_tool_policies')} tp
        WHERE tp.integration_id=${action}.integration_id AND tp.name=${action}.tool_name AND tp.standing_exception
      )))`;
}

export function shouldAsk(policy: ReviewPolicy, action: ReviewAction) {
  reviewActionSchema.parse(action);
  switch (policy.mode) {
    case 'auto':
      return false;
    case 'ask':
      return policy.actions.includes(action);
    case 'risk':
      return action === 'delete-row';
    case 'legacy':
      return !['create-row', 'update-row', 'delete-row'].includes(action);
    default:
      throw new Error('Invalid workspace action review mode');
  }
}
