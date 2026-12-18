export function formatWorkflowTime(value: string, timeStyle: 'short' | 'medium' = 'short') {
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle });
}
