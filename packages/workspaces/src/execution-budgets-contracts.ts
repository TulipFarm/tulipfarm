import { z } from 'zod';
import {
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
  taskToolCallsBudgetSchema,
  type ExecutionBudgetSettings,
} from '@tulipfarm/workspace-storage/execution-budgets-contracts';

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
  taskToolCallsBudgetSchema,
  type ExecutionBudgetSettings,
};

const revision = z.number().int().nonnegative();

export const workspaceExecutionBudgetsSchema = executionBudgetSettingsSchema.extend({
  canManage: z.boolean(),
});

export type WorkspaceExecutionBudgets = z.infer<typeof workspaceExecutionBudgetsSchema>;

export const saveWorkspaceExecutionBudgetsSchema = z.strictObject({
  expectedRevision: revision,
  taskToolCalls: taskToolCallsBudgetSchema,
  taskActiveMilliseconds: taskActiveMillisecondsBudgetSchema,
  taskCredits: taskCreditsBudgetSchema,
  planSliceToolCalls: planSliceToolCallsBudgetSchema,
});

export type SaveWorkspaceExecutionBudgets = z.infer<typeof saveWorkspaceExecutionBudgetsSchema>;
