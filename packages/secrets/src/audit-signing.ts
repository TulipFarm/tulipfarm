import { z } from 'zod';
import { encryptCompact, parseKeyring } from '@tulipfarm/keyring';
import { normalizeDestination } from '@tulipfarm/workspace-mcp-transport';

export const auditDestinationSchema = z.strictObject({
  endpoint: z
    .string()
    .max(255)
    .refine(value => {
      try {
        return normalizeDestination(value).origin === value;
      } catch {
        return false;
      }
    }),
  region: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  bucket: z.string().regex(/^(?!\d+\.\d+\.\d+\.\d+$)(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
  prefix: z
    .string()
    .max(256)
    .regex(/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/)
    .default('audit'),
});

export function auditTestEndpoint(env: NodeJS.ProcessEnv) {
  const port = env.TULIPFARM_AUDIT_TEST_S3_PORT;
  if (env.NODE_ENV !== 'development' || !port || !/^[1-9]\d{3,4}$/.test(port)) return;
  if (Number(port) < 1024 || Number(port) > 65535) return;
  return `http://127.0.0.1:${port}`;
}

export function auditDestinationFor(env: NodeJS.ProcessEnv) {
  const endpoint = auditTestEndpoint(env);
  return endpoint
    ? auditDestinationSchema.extend({ endpoint: auditDestinationSchema.shape.endpoint.or(z.literal(endpoint)) })
    : auditDestinationSchema;
}

export const auditSigningKeysSchema = z.strictObject({
  accessKeyId: z.string().regex(/^[A-Za-z0-9_-]{3,128}$/),
  secretAccessKey: z
    .string()
    .min(8)
    .max(512)
    .regex(/^[!-~]+$/),
});

export type AuditBinding = {
  workspaceId: string;
  secretId: string;
  destination: z.output<typeof auditDestinationSchema>;
};

export function auditBinding({ workspaceId, secretId, destination }: AuditBinding, env: NodeJS.ProcessEnv) {
  const { endpoint, region, bucket, prefix } = auditDestinationFor(env).parse(destination);
  return Buffer.from(
    JSON.stringify(['workspace-audit-s3-v1', workspaceId, secretId, endpoint, region, bucket, prefix]),
  );
}

export function sealAuditSigningKeys(binding: AuditBinding, keys: unknown, env: NodeJS.ProcessEnv) {
  return encryptCompact(
    JSON.stringify(auditSigningKeysSchema.parse(keys)),
    parseKeyring(env, 'INTEGRATION_CREDENTIAL'),
    auditBinding(binding, env),
  );
}
