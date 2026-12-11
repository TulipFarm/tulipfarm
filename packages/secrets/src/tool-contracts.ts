import { z } from 'zod';

export const MAX_DESTINATIONS = 10;
export const MAX_VALUE_BYTES = 16 * 1024;
export const TEMPORARY_LIFETIME_MS = 24 * 60 * 60 * 1000;

export const secretKinds = ['api-key', 'token', 'password', 'username-password', 'header'] as const;
export const secretKindSchema = z.enum(secretKinds);
export type SecretKind = z.infer<typeof secretKindSchema>;

const reservedHeaders = new Set([
  'authorization',
  'proxy-authorization',
  'host',
  'cookie',
  'cookie2',
  'set-cookie',
  'connection',
  'content-length',
  'content-type',
  'accept',
  'accept-encoding',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'origin',
  'referer',
  'user-agent',
  'expect',
  'forwarded',
  'via',
  'range',
  'traceparent',
  'tracestate',
]);
export const headerNamePattern = /^[a-z][a-z0-9-]{0,63}$/;
export const isReservedHeaderName = (name: string) =>
  reservedHeaders.has(name) || /^(?:proxy-|sec-|mcp-|x-forwarded-|x-http-method)/.test(name);
export const headerNameSchema = z
  .string()
  .transform(name => name.toLowerCase())
  .refine(name => headerNamePattern.test(name) && !isReservedHeaderName(name), 'Header name is not allowed');
export const cookieNamePattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
export const queryNamePattern = /^[A-Za-z0-9._~-]{1,64}$/;
export const bodyFieldPattern = /^[A-Za-z0-9_-]{1,64}(?:\.[A-Za-z0-9_-]{1,64}){0,3}$/;
const cookieNameSchema = z.string().regex(cookieNamePattern);
const queryNameSchema = z.string().regex(queryNamePattern);
const bodyFieldSchema = z.string().regex(bodyFieldPattern);

export const MAX_VARIABLE_NAME_LENGTH = 64;
export const variableNameSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'Use letters, digits and underscores, starting with a letter');

const variableNameSuffixes: Record<SecretKind, string> = {
  'api-key': '_KEY',
  token: '_TOKEN',
  password: '_PASSWORD',
  'username-password': '_LOGIN',
  header: '_HEADER',
};

export function suggestVariableName(name: string, kind: SecretKind): string {
  let slug = name
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  if (!slug || /^[0-9]/.test(slug)) slug = `SECRET_${slug}`.replace(/_+$/, '');
  const suffix = /(?:^|_)(?:KEY|TOKEN|PASSWORD|LOGIN|SECRET|HEADER)$/.test(slug) ? '' : variableNameSuffixes[kind];
  return slug.slice(0, MAX_VARIABLE_NAME_LENGTH - suffix.length).replace(/_+$/, '') + suffix;
}

export function numberedVariableName(base: string, number: number): string {
  const suffix = number > 1 ? `_${number}` : '';
  return base.slice(0, MAX_VARIABLE_NAME_LENGTH - suffix.length).replace(/_+$/, '') + suffix;
}

const secretValueText = z
  .string()
  .min(1)
  .refine(value => !/[\r\n\0]/.test(value), 'Value cannot contain line breaks');
export const secretValueSchema = z.union([
  z.strictObject({ value: secretValueText }),
  z.strictObject({ username: secretValueText, password: secretValueText }),
]);
export type SecretValue = z.infer<typeof secretValueSchema>;

export function valueParts(value: SecretValue): string[] {
  return 'value' in value ? [value.value] : [value.username, value.password];
}

export const originSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('chat'), conversationId: z.uuid() }),
  z.strictObject({ kind: z.literal('task'), taskId: z.uuid(), runId: z.uuid() }),
]);
export type SecretOrigin = z.infer<typeof originSchema>;
export const sameOrigin = (a: SecretOrigin, b: SecretOrigin) =>
  a.kind === 'chat'
    ? b.kind === 'chat' && a.conversationId === b.conversationId
    : b.kind === 'task' && a.taskId === b.taskId && a.runId === b.runId;

export const granteeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('member'), membershipId: z.uuid() }),
  z.strictObject({ kind: z.literal('team'), teamId: z.uuid() }),
  z.strictObject({ kind: z.literal('workspace') }),
]);
export const grantSchema = z.strictObject({ grantee: granteeSchema, role: z.enum(['use', 'manage']) });
export type SecretGrant = z.infer<typeof grantSchema>;

export const placementSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('bearer') }),
  z.strictObject({ kind: z.literal('basic') }),
  z.strictObject({ kind: z.literal('header'), name: headerNameSchema }),
  z.strictObject({ kind: z.literal('cookie'), name: cookieNameSchema }),
  z.strictObject({ kind: z.literal('query'), name: queryNameSchema }),
  z.strictObject({
    kind: z.literal('body'),
    format: z.enum(['json', 'form']),
    fields: z.array(bodyFieldSchema).min(1).max(2),
  }),
  z.strictObject({ kind: z.literal('browser') }),
]);
export type Placement = z.infer<typeof placementSchema>;
export type PlacementKind = Placement['kind'];
export const placementKinds = ['bearer', 'basic', 'header', 'cookie', 'query', 'body', 'browser'] as const;
export const requestPlacementKinds = ['bearer', 'basic', 'header', 'cookie', 'query', 'body'] as const;

export function placementFits(kind: SecretKind, placement: Placement): boolean {
  if (placement.kind === 'browser') return kind === 'password' || kind === 'username-password';
  if (placement.kind === 'body') {
    const fields = new Set(placement.fields);
    if (fields.size !== placement.fields.length) return false;
    return placement.fields.length === (kind === 'username-password' ? 2 : 1);
  }
  if (kind === 'username-password') return placement.kind === 'basic';
  return true;
}

export const destinationInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('host'), host: z.string().min(1).max(253) }),
  z.strictObject({ kind: z.literal('endpoint'), url: z.string().min(1).max(4096) }),
]);
export type DestinationInput = z.infer<typeof destinationInputSchema>;

export const fieldIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
export const requestFieldSchema = z.strictObject({
  id: fieldIdSchema,
  label: z.string().trim().min(1).max(80),
  kind: secretKindSchema,
  placement: placementSchema.optional(),
  requireNew: z
    .boolean()
    .optional()
    .describe(
      'Set to true when the member must generate or paste a brand-new secret (for example replacing a failing, expired, or wrong-type token) instead of reusing an existing saved secret.',
    ),
});
export type RequestField = z.infer<typeof requestFieldSchema>;

const newSecretIntentPattern =
  /\b(?:new|classic|replace|replacement|rotate|rotated|regenerate|create|generate|fresh)\b/i;

export function secretFieldRequiresNewValue(
  purpose: string,
  field: Pick<RequestField, 'label' | 'kind' | 'requireNew'>,
): boolean {
  if (field.requireNew === true) return true;
  if (field.requireNew === false) return false;
  if (field.kind !== 'token' && field.kind !== 'api-key') return false;
  return newSecretIntentPattern.test(purpose) || newSecretIntentPattern.test(field.label);
}

export const secretsRequestCallSchema = z
  .strictObject({
    tool: z.literal('secrets.request'),
    purpose: z.string().trim().min(1).max(500).describe('Why the secret is needed, shown to the member.'),
    fields: z
      .array(requestFieldSchema)
      .min(1)
      .max(5)
      .describe(
        'What to ask for. Set placement only when the API documentation or an authentication hint shows how the secret is sent; otherwise the member chooses. For a website sign-in in the browser, ask for a username-password (or password) field with placement {"kind":"browser"}.',
      ),
    destinations: z
      .array(destinationInputSchema)
      .min(1)
      .max(MAX_DESTINATIONS)
      .describe('The hosts or exact endpoints the secret may be sent to.'),
  })
  .refine(input => new Set(input.fields.map(field => field.id)).size === input.fields.length, 'Duplicate field ID')
  .refine(
    input => input.fields.every(field => !field.placement || placementFits(field.kind, field.placement)),
    'Placement does not fit the kind',
  );
export const secretsListCallSchema = z.strictObject({ tool: z.literal('secrets.list') });
