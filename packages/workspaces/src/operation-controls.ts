import { z } from 'zod';
import { operationDefinitionSchema, operationPreviewSchema } from './operation-contracts.ts';

const field = z.string().trim().min(1).max(256);
const choice = z.object({ id: field, name: z.string() });
const source = choice.extend({
  packageName: z.string().nullable(),
  fields: z.array(choice.extend({ kind: z.string() })),
});
export const mappingSchema = z.strictObject({
  tableId: field,
  label: field,
  metric: field,
  status: field.nullable(),
  filter: z.strictObject({ field, value: field }).nullable(),
  destination: z.strictObject({ kind: z.enum(['member', 'team']), id: z.uuid() }),
});
export type OperationMapping = z.infer<typeof mappingSchema>;
export const policySchema = z.object({
  definition: operationDefinitionSchema,
  mapping: mappingSchema,
});
export type OperationPolicy = z.infer<typeof policySchema>;
const generation = z.number().int().nonnegative();
const target = { id: z.uuid(), generation };
const publication = { ...target, draftRevision: generation, mapping: mappingSchema };
export const controlCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...target, action: z.literal('group'), projectId: z.uuid().nullable() }),
  z.strictObject({ ...target, action: z.literal('share'), shared: z.boolean() }),
  z.strictObject({ ...publication, action: z.literal('inspect') }),
  z.strictObject({ ...publication, action: z.literal('publish'), review: field, replace: z.boolean() }),
  z.strictObject({ ...publication, action: z.literal('request'), review: field }),
  z.strictObject({ action: z.literal('respond'), requestId: z.uuid(), approve: z.boolean() }),
  z.strictObject({ ...target, action: z.enum(['pause', 'resume']) }),
  z.strictObject({
    action: z.enum(['include', 'dismiss', 'approve', 'complete']),
    ...target,
    workId: z.uuid(),
    workGeneration: generation,
  }),
]);
export type ControlCommand = z.infer<typeof controlCommandSchema>;
export const operationStatusSchema = z.enum(['draft', 'active', 'paused', 'replaced']);
export const controlStateSchema = z.object({
  generation,
  published: generation,
  state: operationStatusSchema,
  projectId: z.uuid().nullable(),
  shared: z.boolean(),
  policy: policySchema.nullable(),
  projects: z.array(choice),
  sources: z.array(source),
  destinations: z.array(choice.extend({ kind: z.enum(['member', 'team']) })),
});
export type OperationControlState = z.infer<typeof controlStateSchema>;
const result = z.object({ record: z.string(), outcome: z.string(), reason: z.string() });
export const reviewSchema = z.object({
  review: field,
  proposals: z.array(result),
  conflicts: z.array(z.string()),
  external: z.array(z.string()),
  needsPermission: z.boolean(),
  requested: z.boolean(),
});
export type OperationReview = z.infer<typeof reviewSchema>;
export const operationInboxSchema = z.object({
  shared: z.array(
    z.object({
      id: z.uuid(),
      project: z.string(),
      owner: z.string(),
      definition: operationDefinitionSchema,
      sample: operationPreviewSchema.nullable(),
    }),
  ),
  requests: z.array(z.object({ id: z.uuid(), title: z.string(), revision: generation, proposed: z.string() })),
  work: z.array(
    result.extend({
      ...target,
      workId: z.uuid(),
      workGeneration: generation,
      revision: generation,
      title: z.string(),
      state: z.enum(['review', 'routed', 'held', 'backlog', 'missed']),
      paused: z.boolean(),
      owner: z.boolean(),
    }),
  ),
});
export type OperationQueue = z.infer<typeof operationInboxSchema>;
