import { z } from 'zod';
import {
  normalizeDestination as normalizeTransportDestination,
  normalizeEndpoint,
  type DestinationAddresses,
  type PrivateHost,
} from '@tulipfarm/workspace-mcp-transport';
import {
  MAX_DESTINATIONS,
  MAX_VALUE_BYTES,
  secretKindSchema,
  type SecretKind,
  placementSchema,
  type Placement,
  placementFits,
  destinationInputSchema,
  type DestinationInput,
  requestFieldSchema,
  secretValueSchema,
  type SecretValue,
  originSchema,
  grantSchema,
  variableNameSchema,
  type SecretOrigin,
  type SecretGrant,
} from './tool-contracts.ts';
export {
  MAX_DESTINATIONS,
  MAX_VALUE_BYTES,
  TEMPORARY_LIFETIME_MS,
  MAX_VARIABLE_NAME_LENGTH,
  secretKinds,
  secretKindSchema,
  type SecretKind,
  headerNamePattern,
  isReservedHeaderName,
  headerNameSchema,
  cookieNamePattern,
  queryNamePattern,
  bodyFieldPattern,
  variableNameSchema,
  suggestVariableName,
  numberedVariableName,
  secretValueSchema,
  type SecretValue,
  valueParts,
  originSchema,
  type SecretOrigin,
  sameOrigin,
  granteeSchema,
  grantSchema,
  type SecretGrant,
  placementSchema,
  type Placement,
  type PlacementKind,
  placementKinds,
  requestPlacementKinds,
  placementFits,
  destinationInputSchema,
  type DestinationInput,
  fieldIdSchema,
  requestFieldSchema,
  type RequestField,
  secretFieldRequiresNewValue,
  secretsRequestCallSchema,
  secretsListCallSchema,
} from './tool-contracts.ts';

export type SecretErrorCode =
  | 'disabled'
  | 'invalid-input'
  | 'conflict'
  | 'variable-name-taken'
  | 'not-found'
  | 'unavailable'
  | 'expired'
  | 'destination-denied'
  | 'placement-unsupported'
  | 'placement-required'
  | 'credential-unavailable';

export class SecretError extends Error {
  readonly code: SecretErrorCode;
  constructor(code: SecretErrorCode, message: string = code) {
    super(message);
    this.name = 'SecretError';
    this.code = code;
  }
}

export function parseValue(kind: SecretKind, input: unknown): SecretValue {
  const value = secretValueSchema.parse(input);
  if ((kind === 'username-password') !== 'username' in value) throw new SecretError('invalid-input');
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_VALUE_BYTES) throw new SecretError('invalid-input');
  return value;
}

export type Destination = { kind: 'host'; value: string } | { kind: 'endpoint'; value: string };

const addressesOf = (privateHosts: readonly PrivateHost[]): DestinationAddresses =>
  privateHosts.length ? { privateHosts } : 'public';

export function normalizeDestination(input: DestinationInput, privateHosts: readonly PrivateHost[] = []): Destination {
  try {
    if (input.kind === 'endpoint')
      return { kind: 'endpoint', value: normalizeEndpoint(input.url, addressesOf(privateHosts)) };
    const host = input.host.replace(/^https:\/\//i, '').replace(/\/$/, '');
    if (!host || /[/?#@:]/.test(host)) throw new Error();
    if (privateHosts.some(entry => entry.host === host)) return { kind: 'host', value: host };
    const url = new URL(normalizeEndpoint(`https://${host}/`));
    return { kind: 'host', value: url.hostname };
  } catch {
    throw new SecretError('destination-denied');
  }
}

export function normalizeDestinations(
  inputs: readonly DestinationInput[],
  privateHosts: readonly PrivateHost[] = [],
): Destination[] {
  if (!inputs.length || inputs.length > MAX_DESTINATIONS) throw new SecretError('invalid-input');
  const unique = new Map<string, Destination>();
  for (const input of inputs) {
    const destination = normalizeDestination(destinationInputSchema.parse(input), privateHosts);
    unique.set(`${destination.kind}:${destination.value}`, destination);
  }
  return [...unique.values()].sort((a, b) => `${a.kind}:${a.value}`.localeCompare(`${b.kind}:${b.value}`));
}

export function destinationAllows(
  destinations: readonly Destination[],
  url: string,
  privateHosts: readonly PrivateHost[] = [],
): boolean {
  const addresses = addressesOf(privateHosts);
  let host: string;
  try {
    host = normalizeTransportDestination(url, addresses).hostname;
  } catch {
    return false;
  }
  let endpoint: string | null;
  try {
    endpoint = normalizeEndpoint(url, addresses);
  } catch {
    endpoint = null;
  }
  return destinations.some(destination =>
    destination.kind === 'host' ? destination.value === host : destination.value === endpoint,
  );
}

export const lifetimeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('saved') }),
  z.strictObject({ kind: z.literal('conversation'), origin: originSchema }),
]);
export type Lifetime = z.infer<typeof lifetimeSchema>;

export const secretNameSchema = z.string().trim().min(1).max(80);

export const createSecretInputSchema = z.strictObject({
  requestId: z.uuid(),
  name: secretNameSchema,
  variableName: variableNameSchema.optional(),
  kind: secretKindSchema,
  value: z.unknown(),
  placement: placementSchema,
  placementSource: z.enum(['agent', 'member']).default('member'),
  destinations: z.array(destinationInputSchema).min(1).max(MAX_DESTINATIONS),
  lifetime: lifetimeSchema.default({ kind: 'saved' }),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  grants: z.array(grantSchema).max(50).default([]),
});
export type CreateSecretInput = z.input<typeof createSecretInputSchema>;

export const secretNamesInputSchema = z
  .strictObject({ name: secretNameSchema.optional(), variableName: variableNameSchema.optional() })
  .refine(input => input.name !== undefined || input.variableName !== undefined, 'Give a name or a variable name');
export type SecretNamesInput = z.input<typeof secretNamesInputSchema>;

export type SecretStatus = 'active' | 'suspended' | 'expired' | 'deleted';
export type SecretSummary = {
  id: string;
  name: string;
  variableName: string;
  kind: SecretKind;
  placement: Placement;
  placementSource: 'agent' | 'member';
  lifetime: 'saved' | 'conversation';
  origin: SecretOrigin | null;
  destinations: Destination[];
  grants: SecretGrant[];
  ownerMembershipId: string;
  status: SecretStatus;
  version: number;
  policyVersion: number;
  expiresAt: string | null;
  createdAt: string;
  replacedAt: string | null;
  lastUsedAt: string | null;
  canManage: boolean;
};

export type SecretEvent = {
  operation: string;
  actorMembershipId: string | null;
  details: Record<string, unknown>;
  createdAt: string;
};

export const secretRequestInputSchema = z
  .strictObject({
    purpose: z.string().trim().min(1).max(500),
    fields: z.array(requestFieldSchema).min(1).max(5),
    destinations: z.array(destinationInputSchema).min(1).max(MAX_DESTINATIONS),
  })
  .refine(input => new Set(input.fields.map(field => field.id)).size === input.fields.length, 'Duplicate field ID')
  .refine(
    input => input.fields.every(field => !field.placement || placementFits(field.kind, field.placement)),
    'Placement does not fit the kind',
  );
export type SecretRequestInput = z.input<typeof secretRequestInputSchema>;
