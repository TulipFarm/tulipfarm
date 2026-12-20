import { z } from 'zod';

export const requirementVerifierSchema = z.enum(['readback', 'person']);
export const readbackTargetSchema = z.strictObject({
  tableId: z.uuid(),
  recordId: z.uuid(),
  fieldId: z.uuid(),
  expected: z.string().trim().min(1).max(500),
});
export const reconciliationObservationSchema = z.enum(['completed', 'not-performed', 'still-unknown']);
