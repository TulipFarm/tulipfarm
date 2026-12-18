import { qualified } from './names.ts';
import { commonCompatibility, type SqlClient } from './runtime.ts';
import {
  defaultExecutionBudgetSettings,
  executionBudgetSettingsSchema,
  type ExecutionBudgetSettings,
} from './execution-budgets-contracts.ts';

export {
  DEFAULT_PLAN_SLICE_TOOL_CALLS,
  DEFAULT_TASK_ACTIVE_MILLISECONDS,
  DEFAULT_TASK_CREDITS,
  DEFAULT_TASK_TOOL_CALLS,
  defaultExecutionBudgetSettings,
  executionBudgetSettingsSchema,
  MAX_CONFIGURABLE_PLAN_SLICE_TOOL_CALLS,
  MAX_CONFIGURABLE_TASK_ACTIVE_MILLISECONDS,
  MAX_CONFIGURABLE_TASK_CREDITS,
  MAX_CONFIGURABLE_TASK_TOOL_CALLS,
  planSliceToolCallsBudgetSchema,
  taskActiveMillisecondsBudgetSchema,
  taskCreditsBudgetSchema,
  taskLimitsFromExecutionBudgets,
  taskToolCallsBudgetSchema,
  type ExecutionBudgetSettings,
} from './execution-budgets-contracts.ts';

export const EXECUTION_BUDGETS_COMMON_VERSION = 153;

export type ExecutionBudgetTransaction = {
  readonly client: SqlClient;
  readonly schema: string;
  readonly commonVersion?: number;
};

export type ExecutionBudgetRuntime = {
  transaction<T>(
    workspaceId: string,
    compatibility: { readonly minimum: number; readonly maximum: number },
    action: (tx: ExecutionBudgetTransaction) => Promise<T>,
  ): Promise<T>;
};

export async function readExecutionBudgetSettings(tx: ExecutionBudgetTransaction): Promise<ExecutionBudgetSettings> {
  if (tx.commonVersion !== undefined && tx.commonVersion < EXECUTION_BUDGETS_COMMON_VERSION) {
    return defaultExecutionBudgetSettings;
  }
  const { rows } = await tx.client.query<{
    revision: number;
    task_tool_calls: number;
    task_active_milliseconds: number;
    task_credits: number;
    plan_slice_tool_calls: number;
  }>(
    `SELECT revision, task_tool_calls, task_active_milliseconds, task_credits, plan_slice_tool_calls
     FROM ${qualified(tx.schema, 'tf_execution_budgets')}
     WHERE id = 1`,
  );
  const row = rows[0];
  if (!row) return defaultExecutionBudgetSettings;
  return executionBudgetSettingsSchema.parse({
    revision: row.revision,
    taskToolCalls: row.task_tool_calls,
    taskActiveMilliseconds: row.task_active_milliseconds,
    taskCredits: row.task_credits,
    planSliceToolCalls: row.plan_slice_tool_calls,
  });
}

export async function loadWorkspaceExecutionBudgets(
  runtime: ExecutionBudgetRuntime,
  workspaceId: string,
): Promise<ExecutionBudgetSettings> {
  return runtime.transaction(workspaceId, commonCompatibility, tx => readExecutionBudgetSettings(tx));
}
