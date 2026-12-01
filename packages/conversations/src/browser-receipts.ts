import { z } from 'zod';

export function browserNotOpened(row: { tool: string; output?: unknown }) {
  if (!row.tool.startsWith('browser.')) return {};
  const output = z
    .object({
      result: z.object({ error: z.enum(['browser-busy', 'capacity', 'out-of-credits', 'credit-allowance-used']) }),
    })
    .safeParse(row.output);
  return output.success ? { browserNotOpened: true as const } : {};
}
