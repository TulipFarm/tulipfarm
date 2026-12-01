export const primaryTaskCount = 3;

export function fillTasks<T extends { id: string; label: string }>(
  saved: T[],
  general: T[],
  minimum = primaryTaskCount,
) {
  const extra = general.filter(task => !saved.some(item => item.id === task.id || item.label === task.label));
  return [...saved, ...extra.slice(0, Math.max(0, minimum - saved.length))];
}

export function prioritizeTasks<T>(tasks: T[], limit = primaryTaskCount) {
  return { primary: tasks.slice(0, limit), more: tasks.slice(limit) };
}
