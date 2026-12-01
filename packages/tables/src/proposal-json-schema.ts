import { z } from 'zod';
import { toJsonSchema } from './json-schema.ts';
import {
  archivePlanSchema,
  importPlanSchema,
  proposalPlansSchema,
  restorePlanSchema,
  schemaPlanSchema,
} from './proposal-contracts.ts';
import { transformOutputsSchema } from './transforms.ts';

export function tableProposalJsonSchema() {
  return toJsonSchema(
    z.strictObject({
      plans: proposalPlansSchema(
        z.discriminatedUnion('kind', [
          schemaPlanSchema.extend({ transforms: transformOutputsSchema }),
          importPlanSchema,
          archivePlanSchema,
          restorePlanSchema,
        ]),
      ).meta({ description: 'Plans reviewed and applied in order. Add rows with the row tools, not with a plan.' }),
    }),
  );
}
