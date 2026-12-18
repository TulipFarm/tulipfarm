import { z } from 'zod';
import {
  createWorkspaceMcpHttpContracts,
  mcpOAuthClientAuthMethodSchema,
  mcpOwnershipSchema,
  mcpRevisionSchema,
  mcpVersionSchema,
} from '@tulipfarm/workspace-mcp/http-contracts';

const id = mcpRevisionSchema;
const version = mcpVersionSchema;
const text = z.string();
const shared = createWorkspaceMcpHttpContracts({ id, strict: false, withDefaults: true });

export const capabilitiesSchema = shared.capabilitiesSchema;
export type Capabilities = Extract<z.infer<typeof capabilitiesSchema>, { enabled: true }>;
export const catalogEntrySchema = shared.catalogEntrySchema;
export const catalogSchema = shared.catalogSchema;
export type CatalogEntry = z.infer<typeof catalogEntrySchema>;
export const packageSchema = shared.packageSchema;
export type McpPackage = z.infer<typeof packageSchema>;
export const packageLabel = (pkg: McpPackage) =>
  `${pkg.registry === 'npm' ? 'npm' : 'PyPI'} · ${pkg.name}@${pkg.version}`;
export const integrationSchema = shared.integrationSchema;
export type Integration = z.infer<typeof integrationSchema>;
export const grantSchema = shared.grantSchema;
export const integrationDetailSchema = shared.integrationDetailSchema;
export type IntegrationDetail = z.infer<typeof integrationDetailSchema>;
export const authSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({ kind: z.literal('bearer'), token: z.string().min(1) }),
  z.object({
    kind: z.literal('headers'),
    headers: z
      .array(z.object({ name: z.string().min(1), value: z.string().min(1) }))
      .min(1)
      .max(10),
  }),
  z.object({ kind: z.literal('secrets'), secretIds: z.array(id).min(1).max(10) }),
  z.object({
    kind: z.literal('hosted'),
    env: z
      .array(
        z.union([
          z.object({ name: z.string().min(1), value: z.string() }),
          z.object({ name: z.string().min(1), secretId: id, reveal: z.boolean().optional() }),
        ]),
      )
      .max(20),
  }),
  z.object({
    kind: z.literal('oauth'),
    client: z
      .object({
        clientId: id,
        authMethod: mcpOAuthClientAuthMethodSchema,
        clientSecret: text.optional(),
      })
      .optional(),
  }),
]);
export const setupInputSchema = z.object({
  requestId: id,
  name: z.string().trim().min(1).max(120),
  endpoint: z.url().optional(),
  package: packageSchema.optional(),
  egress: z.array(z.string()).optional(),
  ownership: mcpOwnershipSchema,
  shareWithWorkspace: z.boolean().optional(),
  catalogEntryId: id.optional(),
  auth: authSchema,
  expectedVersion: version.optional(),
});
export type SetupInput = z.infer<typeof setupInputSchema>;
export const setupResultSchema = shared.setupResultSchema;
export type SetupResult = z.infer<typeof setupResultSchema>;
export const bindingSchema = shared.bindingSchema;
export const selectionSchema = shared.selectionSchema;
export type Selection = z.infer<typeof selectionSchema>;
export type SelectionOrigin = {
  kind: 'chat' | 'task' | 'task-draft';
  id: string;
  agentId?: string | undefined;
  activationId?: string | undefined;
};
export const permissionSlotSchema = shared.permissionSlotSchema;
export type PermissionSlot = z.infer<typeof permissionSlotSchema>;
export const agentPermissionsSchema = shared.permissionsSchema;
export type AgentPermissions = z.infer<typeof agentPermissionsSchema>;
export const actionSchema = shared.actionSchema;
export type Action = z.infer<typeof actionSchema>;
export const actionsSchema = shared.actionListSchema;
