import { z } from 'zod';

export const requirementVerifierSchema = z.enum(['readback', 'person']);
export const reconciliationObservationSchema = z.enum(['completed', 'not-performed', 'still-unknown']);
