import { z } from 'zod';

export const modelIdentifierSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
export const modelFamilyIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,99}$/);
