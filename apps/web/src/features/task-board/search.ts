import { z } from 'zod';

export const taskShows = ['all', 'mine', 'agents'] as const;
export type TaskShow = (typeof taskShows)[number];

export const taskScopes = ['all', 'only-me', 'shared'] as const;
export type TaskScope = (typeof taskScopes)[number];

export const taskBoardSearchSchema = z.object({
  task: z.uuid().optional().catch(undefined),
  show: z.enum(taskShows).optional().catch(undefined),
  scope: z.enum(taskScopes).optional().catch(undefined),
  q: z.string().max(200).optional().catch(undefined),
});
export type TaskBoardSearch = z.infer<typeof taskBoardSearchSchema>;

export const taskPageSearchSchema = taskBoardSearchSchema.omit({ task: true });
export type TaskPageSearch = z.infer<typeof taskPageSearchSchema>;
