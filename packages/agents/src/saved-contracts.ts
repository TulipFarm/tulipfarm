import { z } from 'zod';
import { uuidSchema } from '@tulipfarm/access/contracts';
import {
  agentDefinitionSchema,
  definitionRevisionSchema,
  maximumTaskLimits,
  scopeSchema,
  taskLimitsSchema,
} from './contracts.ts';

export const soulRevisionSchema = z.string().regex(/^[a-f0-9]{40}$/);
export const agentPermissionSchema = z.enum(['read', 'edit', 'delete', 'invoke', 'manage']);
export const saveAgentSchema = z.strictObject({
  requestId: uuidSchema,
  expectedSoulRevision: soulRevisionSchema,
  expectedSavedRevision: soulRevisionSchema.nullable(),
  owningTeamId: uuidSchema.nullable(),
  definition: agentDefinitionSchema,
});
export const agentProjectionSchema = z.strictObject({
  workspaceId: uuidSchema,
  commit: soulRevisionSchema,
  kind: z.literal('agent'),
  id: uuidSchema,
  path: z.string(),
  bucket: z.string(),
  key: z.string(),
  sha256: definitionRevisionSchema,
});
export const savedAgentSchema = z.object({
  id: uuidSchema,
  name: z.string(),
  owningTeamId: uuidSchema.nullable(),
  savedRevision: soulRevisionSchema,
  definitionRevision: definitionRevisionSchema,
});
export const agentCommandStatusSchema = z.object({
  commandId: uuidSchema,
  agentId: uuidSchema,
  status: z.enum(['preparing', 'accepted', 'conflict', 'failed']),
  savedRevision: soulRevisionSchema.nullable(),
});
export const agentPolicySchema = z.strictObject({
  version: z.number().int().nonnegative(),
  owningTeamId: uuidSchema.nullable(),
  grants: z.array(z.strictObject({ teamId: uuidSchema, permissions: z.array(agentPermissionSchema).max(5) })).max(100),
  personGrants: z
    .array(z.strictObject({ membershipId: uuidSchema, permissions: z.array(agentPermissionSchema).max(5) }))
    .max(100),
});
export const agentContextSchema = z.object({
  currentSoulRevision: z.string(),
  teams: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      canAssign: z.boolean().optional(),
      tableScope: z.array(scopeSchema.element).optional(),
    }),
  ),
  builtinSkills: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        description: z.string(),
        revision: z.literal('latest'),
        source: z.enum(['built-in', 'official']).optional(),
        category: z.string().optional(),
      }),
    )
    .default([]),
});
const agentActivationSchema = z.object({
  id: z.uuid(),
  revision: z.string(),
  scope: scopeSchema,
  effectiveScope: scopeSchema.optional(),
});
export const archivedAgentSchema = z.strictObject({ id: z.uuid(), name: z.string(), archived: z.literal(true) });
export const agentDetailSchema = savedAgentSchema.extend({
  definition: agentDefinitionSchema,
  capabilities: z.array(z.string()),
  activations: z.array(agentActivationSchema),
  replacedActivations: z.array(agentActivationSchema).optional(),
});
export const agentPolicyDetailSchema = agentPolicySchema.extend({
  enrollment: z.array(z.uuid()),
  enabled: z.boolean(),
  limits: scopeSchema,
  taskLimits: taskLimitsSchema.default(maximumTaskLimits),
  slackSender: z.enum(['user', 'app']).default('user'),
});
export const agentDataScopeSchema = z.strictObject({ version: z.number().int().nonnegative(), scope: scopeSchema });
export const agentDataScopeReceiptSchema = z.object({ saved: z.literal(true), reactivated: z.boolean() });
export const replaceAgentActivationSchema = z.strictObject({
  requestId: uuidSchema,
  revision: definitionRevisionSchema,
  scope: scopeSchema,
  expectedSavedRevision: soulRevisionSchema,
  expectedPolicyVersion: z.number().int().nonnegative(),
  expectedActivationIds: z.array(uuidSchema).max(100),
});
export const listedAgentSchema = savedAgentSchema.extend({
  pinned: z.boolean().optional(),
  hidden: z.boolean().optional(),
});
export const agentSidebarPreferenceSchema = z
  .strictObject({ pinned: z.boolean().optional(), hidden: z.boolean().optional() })
  .refine(value => value.pinned !== undefined || value.hidden !== undefined);
export const agentSidebarPreferenceReceiptSchema = z.object({ pinned: z.boolean(), hidden: z.boolean() });
export const agentListSchema = z.object({
  agents: z.array(
    listedAgentSchema.extend({
      summary: z
        .object({ instructions: z.string(), active: z.boolean(), canInvoke: z.boolean() })
        .nullable()
        .optional(),
    }),
  ),
  count: z.number().optional(),
  nextCursor: z.uuid().nullable(),
});
export const definitionSharingCandidatesSchema = z.object({
  membershipId: uuidSchema,
  people: z.array(z.object({ membershipId: uuidSchema, userId: z.string(), name: z.string(), email: z.string() })),
  teams: z.array(z.object({ id: uuidSchema, name: z.string() })),
});
export class AgentError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: {
    reason: 'requester-access-denied' | 'enrolled-team-grant-incompatible' | 'team-not-assignable';
    assetId?: string;
    permission?: string;
    compatibleTeams: { id: string; name: string }[];
  };
  constructor(code: string, status = 409, details?: AgentError['details']) {
    super(code);
    this.name = 'AgentError';
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}
