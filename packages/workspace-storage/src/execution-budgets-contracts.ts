import { z } from 'zod';

export const DEFAULT_TASK_TOOL_CALLS = 2000 as const;
export const DEFAULT_TASK_ACTIVE_MILLISECONDS = 7200000 as const;
export const DEFAULT_TASK_CREDITS = 20000 as const;
export const DEFAULT_PLAN_SLICE_TOOL_CALLS = 32 as const;

export const MAX_CONFIGURABLE_TASK_TOOL_CALLS = 20000 as const;
export const MAX_CONFIGURABLE_TASK_ACTIVE_MILLISECONDS = 86400000 as const;
export const MAX_CONFIGURABLE_TASK_CREDITS = 200000 as const;
export const MAX_CONFIGURABLE_PLAN_SLICE_TOOL_CALLS = 20000 as const;

export const taskToolCallsBudgetSchema = z.number().int().min(1).max(MAX_CONFIGURABLE_TASK_TOOL_CALLS);
export const taskActiveMillisecondsBudgetSchema = z
  .number()
  .int()
  .min(1000)
  .max(MAX_CONFIGURABLE_TASK_ACTIVE_MILLISECONDS);
export const taskCreditsBudgetSchema = z.number().int().min(1).max(MAX_CONFIGURABLE_TASK_CREDITS);
export const planSliceToolCallsBudgetSchema = z.number().int().min(1).max(MAX_CONFIGURABLE_PLAN_SLICE_TOOL_CALLS);

export const executionBudgetSettingsSchema = z.object({
  revision: z.number().int().nonnegative(),
  taskToolCalls: taskToolCallsBudgetSchema,
  taskActiveMilliseconds: taskActiveMillisecondsBudgetSchema,
  taskCredits: taskCreditsBudgetSchema,
  planSliceToolCalls: planSliceToolCallsBudgetSchema,
});

export type ExecutionBudgetSettings = z.infer<typeof executionBudgetSettingsSchema>;

export const defaultExecutionBudgetSettings: ExecutionBudgetSettings = Object.freeze({
  revision: 0,
  taskToolCalls: DEFAULT_TASK_TOOL_CALLS,
  taskActiveMilliseconds: DEFAULT_TASK_ACTIVE_MILLISECONDS,
  taskCredits: DEFAULT_TASK_CREDITS,
  planSliceToolCalls: DEFAULT_PLAN_SLICE_TOOL_CALLS,
});

export const taskLimitsFromExecutionBudgets = (
  budgets: Pick<ExecutionBudgetSettings, 'taskToolCalls' | 'taskActiveMilliseconds' | 'taskCredits'>,
) => ({
  toolCalls: budgets.taskToolCalls,
  activeMilliseconds: budgets.taskActiveMilliseconds,
  credits: budgets.taskCredits,
});
