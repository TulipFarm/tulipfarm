import { z } from 'zod';
import {
  createWorkspaceMcpHttpContracts,
  mcpLifecycleOperationSchema,
  mcpOAuthClientAuthMethodSchema,
  mcpOwnershipSchema,
  mcpReconciliationOutcomeSchema,
  mcpRegistrySchema,
  mcpRevisionSchema,
  mcpSelectionKindSchema,
  mcpVersionSchema,
} from '@tulipfarm/workspace-mcp/http-contracts';
import { mcpHttpId } from './workspace-mcp-http.ts';

const version = mcpVersionSchema;
const revision = mcpRevisionSchema;
const shared = createWorkspaceMcpHttpContracts({ id: mcpHttpId, strict: true });

export const mcpCapabilitiesSchema = shared.capabilitiesSchema;
export const mcpCatalogSchema = shared.catalogSchema;
export const mcpCatalogQuery = z.strictObject({
  search: z.string().trim().max(200).default(''),
  cursor: z.string().max(512).optional(),
});
export const mcpIntegrationSchema = shared.integrationSchema;
export const mcpGrantSchema = shared.grantSchema;
export const mcpToolViewSchema = shared.toolViewSchema;
export const mcpIntegrationDetailSchema = shared.integrationDetailSchema;
export const mcpAuthenticationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('bearer'), token: z.string().min(1).max(16384) }),
  z.strictObject({
    kind: z.literal('headers'),
    headers: z
      .array(
        z.strictObject({ name: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/), value: z.string().min(1).max(16384) }),
      )
      .min(1)
      .max(10),
  }),
  z.strictObject({
    kind: z.literal('secrets'),
    secretIds: z
      .array(mcpHttpId)
      .min(1)
      .max(10)
      .refine(ids => new Set(ids).size === ids.length),
  }),
  z.strictObject({
    kind: z.literal('hosted'),
    env: z
      .array(
        z.union([
          z.strictObject({ name: z.string().min(1).max(128), value: z.string().max(4096) }),
          z.strictObject({ name: z.string().min(1).max(128), secretId: mcpHttpId, reveal: z.boolean().optional() }),
        ]),
      )
      .max(20),
  }),
  z.strictObject({
    kind: z.literal('oauth'),
    client: z
      .strictObject({
        clientId: z.string().min(1).max(2048),
        clientSecret: z.string().min(1).max(16384).optional(),
        authMethod: mcpOAuthClientAuthMethodSchema,
      })
      .optional(),
  }),
]);
export const mcpSetupSchema = z.strictObject({
  requestId: mcpHttpId,
  name: z.string().trim().min(1).max(120),
  endpoint: z.url().max(2048).optional(),
  package: z
    .strictObject({
      registry: mcpRegistrySchema,
      name: z.string().min(1).max(214),
      version: z.string().min(1).max(128),
      arguments: z.array(z.string().max(512)).max(16).optional(),
    })
    .optional(),
  egress: z.array(z.string().min(1).max(253)).max(20).optional(),
  ownership: mcpOwnershipSchema,
  shareWithWorkspace: z.boolean().optional(),
  catalogEntryId: revision.optional(),
  auth: mcpAuthenticationSchema,
  expectedVersion: version.optional(),
});
export const mcpSetupResultSchema = shared.setupResultSchema;
export const mcpMutationSchema = z.strictObject({ requestId: mcpHttpId, expectedVersion: version });
export const mcpDescriptorSchema = mcpMutationSchema.extend({ serverIdentity: z.string().regex(/^[a-f0-9]{64}$/) });
export const mcpReviewSchema = mcpMutationSchema.extend({
  tools: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(256),
        revision,
        enabled: z.boolean(),
        standingException: z.boolean(),
      }),
    )
    .max(200),
});
export const mcpGrantsSchema = mcpMutationSchema.extend({
  grants: z.array(mcpGrantSchema).max(200),
  workspace: z.boolean().optional(),
  managers: z.array(mcpGrantSchema).max(200).optional(),
});
export const mcpLifecycleSchema = mcpMutationSchema.extend({ operation: mcpLifecycleOperationSchema });
export const mcpBindingSchema = shared.bindingSchema;
export const mcpSelectionSchema = shared.selectionSchema;
export const mcpSelectionParams = z.strictObject({
  workspaceId: mcpHttpId,
  kind: mcpSelectionKindSchema,
  originId: mcpHttpId,
});
export const mcpSelectionQuery = z.strictObject({ agentId: mcpHttpId.optional() });
export const mcpSelectionInput = mcpMutationSchema.extend({
  bindings: z.array(mcpBindingSchema).max(20),
  agentId: mcpHttpId.optional(),
});
export const mcpPermissionSlotSchema = shared.permissionSlotSchema;
export const mcpPermissionsSchema = shared.permissionsSchema;
export const mcpPermissionInput = z.strictObject({
  requestId: mcpHttpId,
  expectedSavedRevision: revision,
  slots: z.array(mcpPermissionSlotSchema).max(20),
});
export const mcpActionSchema = shared.actionSchema;
export const mcpActionQuery = z.strictObject({
  kind: z.enum(['chat', 'task', 'integration']),
  originId: mcpHttpId,
  cursor: mcpHttpId.optional(),
});
export const mcpActionListSchema = shared.actionListSchema;
export const mcpDecisionSchema = z.strictObject({
  requestId: mcpHttpId,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(['approve', 'reject']),
});
export const mcpReconciliationSchema = z.strictObject({
  requestId: mcpHttpId,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  outcome: mcpReconciliationOutcomeSchema,
  notes: z.string().trim().max(4000).default(''),
});
export const mcpUnpauseSchema = z.strictObject({
  requestId: mcpHttpId,
  notes: z.string().trim().max(4000).default(''),
});
export const mcpCancelSchema = z.strictObject({ requestId: mcpHttpId });
