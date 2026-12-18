import { z } from 'zod';

export const mcpVersionSchema = z.number().int().nonnegative();
export const mcpRevisionSchema = z.string().min(1).max(512);
export const mcpTimeSchema = z.iso.datetime({ offset: true });
export const mcpRegistrySchema = z.enum(['npm', 'pypi']);
export const mcpOwnershipSchema = z.enum(['personal', 'shared']);
export const mcpAuthMethodSchema = z.enum([
  'none',
  'headers',
  'bearer',
  'oauth',
  'secret-bearer',
  'secret-headers',
  'hosted',
]);
export const mcpIntegrationKindSchema = z.enum(['remote', 'hosted']);
export const mcpIntegrationStatusSchema = z.enum([
  'setup',
  'oauth-pending',
  'registration-required',
  'discovering',
  'review-required',
  'ready',
  'disabled',
  'disconnected',
  'error',
]);
export const mcpCatalogCompatibilitySchema = z.enum(['eligible', 'unknown', 'unsupported']);
export const mcpCatalogAuthenticationSchema = z.enum(['none', 'headers', 'bearer', 'oauth', 'unknown']);
export const mcpToolCompatibilitySchema = z.enum(['compatible', 'unsupported']);
export const mcpToolReviewSchema = z.enum(['new', 'reviewed', 'changed']);
export const mcpGrantKindSchema = z.enum(['member', 'team']);
export const mcpOAuthClientAuthMethodSchema = z.enum(['none', 'client_secret_basic', 'client_secret_post']);
export const mcpActionStatusSchema = z.enum([
  'awaiting-approval',
  'ready',
  'dispatched',
  'succeeded',
  'rejected',
  'cancelled',
  'expired',
  'invalidated',
  'outcome-unknown',
]);
export const mcpReconciliationOutcomeSchema = z.enum(['completed', 'not-performed', 'still-unknown']);
export const mcpReceiptOutcomeSchema = z.enum(['succeeded', 'unknown', 'not-dispatched']);
export const mcpSelectionKindSchema = z.enum(['chat', 'task', 'task-draft']);
export const mcpLifecycleOperationSchema = z.enum(['enable', 'disable', 'disconnect', 'delete']);

export const mcpCatalogPackageStrictSchema = z.strictObject({
  registry: mcpRegistrySchema,
  name: z.string().max(512),
  version: z.string().max(256),
  environment: z
    .array(
      z.strictObject({
        name: z.string().max(128),
        description: z.string().max(4096),
        required: z.boolean(),
        secret: z.boolean(),
      }),
    )
    .max(20),
});

export function createWorkspaceMcpHttpContracts<Id extends z.ZodType<string>>(options: {
  id: Id;
  strict: boolean;
  withDefaults?: boolean;
}) {
  const { id, strict, withDefaults = false } = options;
  const obj = <Shape extends z.ZodRawShape>(shape: Shape) => (strict ? z.strictObject(shape) : z.object(shape));
  const withDefault = <T extends z.ZodType>(schema: T, fallback: z.output<T>) =>
    withDefaults ? schema.default(fallback as never) : schema;
  const revision = mcpRevisionSchema;
  const version = mcpVersionSchema;
  const time = mcpTimeSchema;

  const packageSchema = obj({
    registry: mcpRegistrySchema,
    name: z.string(),
    version: z.string(),
    arguments: z.array(z.string()).optional(),
  });

  const catalogPackageSchema = strict
    ? mcpCatalogPackageStrictSchema
    : z.object({
        registry: mcpRegistrySchema,
        name: z.string(),
        version: z.string(),
        environment: z.array(
          z.object({ name: z.string(), description: z.string(), required: z.boolean(), secret: z.boolean() }),
        ),
      });

  const capabilitiesSchema = z.discriminatedUnion('enabled', [
    obj({ enabled: z.literal(false) }),
    obj({
      enabled: z.literal(true),
      canManageShared: z.boolean(),
      integrationsEnabled: z.boolean(),
      dispatchEnabled: z.boolean(),
      hosted: withDefault(z.boolean(), false),
    }),
  ]);

  const catalogEntrySchema = obj({
    id: revision,
    name: z.string(),
    description: z.string(),
    version: z.string(),
    endpoint: z.string(),
    ...(strict ? { transport: z.enum(['streamable-http', 'sse']).nullable() } : {}),
    package: withDefault(catalogPackageSchema.nullable(), null),
    compatibility: mcpCatalogCompatibilitySchema,
    reason: z.string().nullable(),
    authentication: mcpCatalogAuthenticationSchema,
  });

  const catalogSchema = obj({
    source: z.literal('Official MCP Registry'),
    snapshotVersion: z.string(),
    syncedAt: time.nullable(),
    stale: z.boolean(),
    nextCursor: z.string().nullable(),
    entries: strict ? z.array(catalogEntrySchema).max(100) : z.array(catalogEntrySchema),
  });

  const integrationSchema = obj({
    id,
    name: z.string(),
    ownership: mcpOwnershipSchema,
    endpoint: z.string(),
    accountLabel: z.string().nullable(),
    authMethod: mcpAuthMethodSchema,
    kind: withDefault(mcpIntegrationKindSchema, 'remote'),
    package: withDefault(packageSchema.nullable(), null),
    egress: withDefault(z.array(z.string()).nullable(), null),
    status: mcpIntegrationStatusSchema,
    version,
    authorizationEpoch: version,
    canManage: z.boolean(),
    canUse: z.boolean(),
    paused: withDefault(z.boolean(), false),
    barrier: obj({
      actionId: id,
      digest: revision.optional(),
      toolName: z.string().optional(),
      dispatchedAt: time.nullable().optional(),
    }).nullable(),
    pause: obj({
      requesterName: z.string().nullable(),
      dispatchedAt: time.nullable(),
      inFlight: z.boolean(),
      canAdminUnpause: z.boolean(),
    })
      .nullable()
      .optional(),
    statusReason: z.string().nullable(),
    reauthorizationRequired: z.boolean().optional(),
  });

  const grantSchema = obj({ kind: mcpGrantKindSchema, id });

  const toolViewSchema = obj({
    name: z.string(),
    title: withDefault(z.string().nullable(), null),
    description: z.string(),
    readOnly: withDefault(z.boolean(), false),
    destructive: withDefault(z.boolean(), false),
    revision,
    previousRevision: revision.nullable(),
    inputSchema: z.json(),
    outputSchema: z.json().nullable(),
    compatibility: mcpToolCompatibilitySchema,
    reason: z.string().nullable(),
    review: mcpToolReviewSchema,
    enabled: z.boolean(),
    standingException: z.boolean(),
  });

  const integrationDetailSchema = obj({
    integration: integrationSchema,
    tools: strict ? z.array(toolViewSchema).max(200) : z.array(toolViewSchema),
    grants: z.array(grantSchema),
    workspace: withDefault(z.boolean(), false),
    managers: withDefault(z.array(grantSchema), []),
    grantOptions: z.array(grantSchema.extend({ label: z.string(), detail: z.string().optional() })),
    descriptor: z.discriminatedUnion('kind', [
      obj({ kind: z.literal('chat-only'), reason: z.string() }),
      obj({ kind: z.literal('reviewable'), id: revision, label: z.string(), identity: z.string() }),
      obj({ kind: z.literal('approved'), id: revision, label: z.string(), identity: z.string() }),
    ]),
  });

  const setupResultSchema = z.discriminatedUnion('kind', [
    obj({ kind: z.literal('saved'), integration: integrationSchema }),
    obj({ kind: z.literal('oauth'), integration: integrationSchema, authorizationUrl: z.url() }),
    obj({ kind: z.literal('oauth-paste'), integration: integrationSchema, authorizationUrl: z.url() }),
    obj({
      kind: z.literal('registration-required'),
      integration: integrationSchema,
      registration: obj({ instructions: z.string(), redirectUri: z.url(), clientMetadataUrl: z.url() }),
    }),
  ]);

  const bindingSchema = obj({ integrationId: id, slotId: revision.nullable() });

  const selectionSchema = obj({
    id,
    version,
    bindings: z.array(bindingSchema),
    stale: z.boolean(),
    choices: z.array(
      obj({
        integration: integrationSchema,
        slotId: revision.nullable(),
        slotLabel: z.string().nullable(),
        unavailableReason: z.string().nullable(),
      }),
    ),
  });

  const permissionSlotSchema = obj({
    slotId: revision,
    serverIdentity: revision,
    label: strict ? z.string().max(120) : z.string(),
    binding: z.discriminatedUnion('kind', [
      obj({ kind: z.literal('personal') }),
      obj({ kind: z.literal('shared'), integrationId: id }),
    ]),
    tools: strict
      ? z.array(obj({ name: z.string().min(1).max(256), revision })).max(100)
      : z.array(obj({ name: z.string(), revision })),
  });

  const permissionsSchema = obj({
    savedRevision: revision,
    activeRevision: revision.nullable(),
    canEdit: z.boolean(),
    slots: z.array(permissionSlotSchema),
    choices: z.array(permissionSlotSchema),
  });

  const reconciliationSchema = obj({
    outcome: mcpReconciliationOutcomeSchema,
    notes: z.string(),
    observedAt: time,
    observer: z.string(),
    administrative: z.boolean(),
  });

  const receiptSchema = obj({
    dispatchedAt: time.nullable(),
    receivedAt: time.nullable(),
    outcome: mcpReceiptOutcomeSchema,
    text: z.string().nullable(),
    structured: z.json().nullable(),
  });

  const actionBase = {
    id,
    digest: revision,
    integrationId: id,
    integrationName: z.string(),
    status: mcpActionStatusSchema,
    expiresAt: time,
    canDecide: z.boolean(),
    canReconcile: z.boolean(),
    integrationPaused: z.boolean(),
    reconciliation: reconciliationSchema.nullable(),
    receipt: receiptSchema.nullable(),
  };

  const actionSchema = z.discriminatedUnion('visibility', [
    obj({
      ...actionBase,
      visibility: z.literal('full'),
      exact: obj({
        origin: obj({ kind: z.enum(['chat', 'task']), id }),
        requester: z.string(),
        endpoint: z.string(),
        accountLabel: z.string().nullable(),
        package: withDefault(packageSchema.nullable(), null),
        authorizationEpoch: version,
        toolName: z.string(),
        toolRevision: revision,
        arguments: z.json(),
        sourceLabels: z.array(z.string()),
        outboundConsentRequired: z.boolean(),
        standingExceptionApplied: z.boolean(),
      }),
    }),
    obj({
      ...actionBase,
      visibility: z.literal('requester-metadata'),
      canDecide: z.literal(false),
      receipt: z.null(),
      reconciliation: reconciliationSchema.extend({ notes: z.literal('') }).nullable(),
    }),
  ]);

  const actionListSchema = obj({
    actions: strict ? z.array(actionSchema).max(100) : z.array(actionSchema),
    nextCursor: (strict ? id : z.string()).nullable(),
  });

  return {
    packageSchema,
    capabilitiesSchema,
    catalogEntrySchema,
    catalogSchema,
    integrationSchema,
    grantSchema,
    toolViewSchema,
    integrationDetailSchema,
    setupResultSchema,
    bindingSchema,
    selectionSchema,
    permissionSlotSchema,
    permissionsSchema,
    actionSchema,
    actionListSchema,
  };
}
