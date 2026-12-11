import { z } from 'zod';
import {
  MAX_DESTINATIONS,
  MAX_VALUE_BYTES,
  TEMPORARY_LIFETIME_MS,
  bodyFieldPattern,
  cookieNamePattern,
  headerNamePattern,
  isReservedHeaderName,
  placementFits,
  placementKinds,
  queryNamePattern,
  secretKinds,
  suggestVariableName,
  valueParts,
  variableNameSchema,
  type DestinationInput,
  type Placement,
  type PlacementKind,
  type SecretGrant,
  type SecretKind,
  type SecretValue,
} from '@tulipfarm/secrets/tool-contracts';

export {
  MAX_DESTINATIONS,
  TEMPORARY_LIFETIME_MS,
  placementFits,
  placementKinds,
  secretKinds,
  suggestVariableName,
  variableNameSchema,
  type DestinationInput,
  type Placement,
  type PlacementKind,
  type SecretGrant,
  type SecretKind,
  type SecretValue,
};

export const kindLabels: Record<SecretKind, string> = {
  'api-key': 'API key',
  token: 'Token',
  password: 'Password',
  'username-password': 'Username and password',
  header: 'Header value',
};

export const placementSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('bearer') }),
  z.object({ kind: z.literal('basic') }),
  z.object({ kind: z.literal('header'), name: z.string() }),
  z.object({ kind: z.literal('cookie'), name: z.string() }),
  z.object({ kind: z.literal('query'), name: z.string() }),
  z.object({ kind: z.literal('body'), format: z.enum(['json', 'form']), fields: z.array(z.string()).min(1).max(2) }),
  z.object({ kind: z.literal('browser') }),
]);

export const placementOptions: Record<PlacementKind, { label: string; hint: string }> = {
  bearer: { label: 'As a bearer token', hint: 'Most APIs. Authorization: Bearer …' },
  header: { label: 'In a header', hint: 'Like X-Api-Key' },
  basic: { label: 'As a basic sign-in', hint: 'Username and password' },
  query: { label: 'In the web address', hint: 'Like ?key=…' },
  cookie: { label: 'In a cookie', hint: 'For sites that sign in with a cookie' },
  body: { label: 'In the request body', hint: 'A JSON or form field' },
  browser: { label: 'In the site’s sign-in form', hint: 'Typed in for you in the browser' },
};

const destinationSchema = z.object({
  kind: z.enum(['host', 'endpoint']),
  value: z.string(),
  plainHttp: z.boolean().optional(),
});
export type Destination = z.infer<typeof destinationSchema>;

const granteeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('member'), membershipId: z.uuid() }),
  z.object({ kind: z.literal('team'), teamId: z.uuid() }),
  z.object({ kind: z.literal('workspace') }),
]);
export const grantSchema = z.object({ grantee: granteeSchema, role: z.enum(['use', 'manage']) });

const originSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('chat'), conversationId: z.uuid() }),
  z.object({ kind: z.literal('task'), taskId: z.uuid(), runId: z.uuid() }),
]);

export const capabilitiesSchema = z.object({ enabled: z.boolean() });
export const secretSummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  variableName: z.string(),
  kind: z.enum(secretKinds),
  placement: placementSchema,
  placementSource: z.enum(['agent', 'member']),
  lifetime: z.enum(['saved', 'conversation']),
  origin: originSchema.nullable(),
  destinations: z.array(destinationSchema),
  grants: z.array(grantSchema),
  ownerMembershipId: z.uuid(),
  status: z.enum(['active', 'suspended', 'expired', 'deleted']),
  version: z.number().int(),
  policyVersion: z.number().int(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
  replacedAt: z.string().nullable(),
  lastUsedAt: z.string().nullable(),
  canManage: z.boolean(),
});
export type SecretSummary = z.infer<typeof secretSummarySchema>;
export const secretListSchema = z.object({ secrets: z.array(secretSummarySchema) });
export const secretHistorySchema = z.object({
  events: z.array(
    z.object({
      operation: z.string(),
      actorMembershipId: z.uuid().nullable(),
      details: z.record(z.string(), z.unknown()),
      createdAt: z.string(),
    }),
  ),
});
export type SecretEvent = z.infer<typeof secretHistorySchema>['events'][number];

export const secretRequestViewSchema = z.object({
  id: z.uuid(),
  status: z.enum(['waiting', 'provided', 'declined', 'expired', 'cancelled']),
  revision: z.number().int(),
  expiresAt: z.string(),
  purpose: z.string(),
  destinations: z.array(destinationSchema),
  fields: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      kind: z.enum(secretKinds),
      placement: placementSchema.nullable(),
      requireNew: z.boolean().optional(),
      options: z.array(
        z.object({
          secretId: z.uuid(),
          name: z.string(),
          lifetime: z.enum(['saved', 'conversation']),
          placement: placementSchema,
          expiresAt: z.string().nullable(),
        }),
      ),
    }),
  ),
  declineReason: z.string().nullable(),
});
export type SecretRequestView = z.infer<typeof secretRequestViewSchema>;
export const taskSecretRequestsSchema = z.object({
  requests: z.array(
    z.object({
      id: z.uuid(),
      status: z.enum(['waiting', 'provided', 'declined', 'expired', 'cancelled']),
      revision: z.number().int(),
      expiresAt: z.string(),
      purpose: z.string(),
      declineReason: z.string().nullable(),
      references: z.array(z.object({ referenceId: z.uuid(), fieldId: z.string(), name: z.string(), kind: z.string() })),
    }),
  ),
});
export type TaskSecretRequest = z.infer<typeof taskSecretRequestsSchema>['requests'][number];
export type SecretRequestField = SecretRequestView['fields'][number];

export type SubmitField =
  | { fieldId: string; secretId: string }
  | {
      fieldId: string;
      value: SecretValue;
      name?: string;
      lifetime: 'conversation' | 'saved';
      expiresAt?: string | null;
      placement?: Placement;
    };

export function placementPhrase(placement: Placement) {
  switch (placement.kind) {
    case 'bearer':
      return 'as a bearer token';
    case 'basic':
      return 'as a basic sign-in';
    case 'header':
      return placement.name ? `in the ${placement.name} header` : 'in a header';
    case 'cookie':
      return placement.name ? `in the ${placement.name} cookie` : 'in a cookie';
    case 'query':
      return placement.name ? `in the ${placement.name} query parameter` : 'in the address';
    case 'body':
      return 'in the request body';
    case 'browser':
      return 'through the site’s sign-in form';
  }
}

export function destinationHosts(destinations: Destination[]) {
  const hosts = [
    ...new Set(
      destinations.map(destination => {
        if (destination.kind === 'host') return destination.value;
        try {
          return new URL(destination.value).host;
        } catch {
          return destination.value;
        }
      }),
    ),
  ];
  if (hosts.length <= 2) return hosts.join(' and ');
  return `${hosts[0]} and ${hosts.length - 1} more`;
}

export function destinationLabel(destination: Destination) {
  return destination.kind === 'host' ? `${destination.value} (any address on this host)` : destination.value;
}

export function placementError(kind: SecretKind, placement: Placement): string | null {
  if (placement.kind === 'header') {
    const name = placement.name.toLowerCase();
    if (!headerNamePattern.test(name)) return 'Use letters, numbers and hyphens, starting with a letter.';
    if (isReservedHeaderName(name)) return 'This header is reserved. Choose another name or another way to send it.';
  }
  if (placement.kind === 'cookie' && !cookieNamePattern.test(placement.name))
    return 'Enter a cookie name without spaces.';
  if (placement.kind === 'query' && !queryNamePattern.test(placement.name))
    return 'Enter a parameter name without spaces.';
  if (placement.kind === 'body') {
    if (placement.fields.some(field => !bodyFieldPattern.test(field)))
      return 'Use letters, numbers, hyphens and underscores. Use dots for nested fields.';
    if (new Set(placement.fields).size !== placement.fields.length) return 'Use two different field names.';
  }
  if (!placementFits(kind, placement))
    return placement.kind === 'browser'
      ? 'Only a password or a username and password can be typed into the sign-in form. Choose another way to send it.'
      : kind === 'username-password'
        ? 'Send a username and password as a basic sign-in, in two body fields or in the site’s sign-in form.'
        : 'Send a username and password with basic sign-in or two body fields.';
  return null;
}

export function valueError(value: SecretValue) {
  const parts = valueParts(value);
  if (parts.some(part => !part)) return 'Enter a value.';
  if (parts.some(part => /[\r\n\0]/.test(part))) return 'Values cannot contain line breaks.';
  if (new TextEncoder().encode(JSON.stringify(value)).length > MAX_VALUE_BYTES) return 'This value is too long.';
  return null;
}

export function destinationInput(text: string): DestinationInput {
  const value = text.trim();
  return /^https?:\/\//i.test(value) ? { kind: 'endpoint', url: value } : { kind: 'host', host: value };
}
