import { z } from 'zod';
import { definitionSchema } from '@tulipfarm/workflows/contracts';

export const workflowDefinitionSchema = z.strictObject({
  formatVersion: z.literal(1),
  id: z.uuid().toLowerCase(),
  definition: definitionSchema,
});

export type WorkflowSoulDocument = z.infer<typeof workflowDefinitionSchema>;

export function serializeWorkflowDocument(input: z.input<typeof workflowDefinitionSchema>): string {
  return `${JSON.stringify(workflowDefinitionSchema.parse(input), null, 2)}\n`;
}
