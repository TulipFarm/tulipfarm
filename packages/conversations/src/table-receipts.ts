import { z } from 'zod';

const refusedProposal = z.object({
  result: z.object({ error: z.string().refine(error => error !== 'review-unavailable') }),
});

export function tableNotProposed(row: { tool: string; output?: unknown }) {
  if (row.tool !== 'tables.propose') return {};
  return refusedProposal.safeParse(row.output).success ? { tableNotProposed: true as const } : {};
}
