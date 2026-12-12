import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { AppId, MembershipId } from './ids.ts';

export const privateAppApiPrefix = '/_tulipfarm/v1';
export const privateAppViewerHeader = 'tulipfarm-private-app-viewer';

const allowedResourceMethods: Readonly<Record<string, ReadonlySet<string>>> = {
  me: new Set(['GET']),
  tables: new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  files: new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  workflows: new Set(['GET', 'POST']),
  agents: new Set(['GET', 'POST']),
};

export function normalizePrivateAppApiSubpath(pathname: string): string | null {
  if (!pathname.startsWith(`${privateAppApiPrefix}/`)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname.slice(privateAppApiPrefix.length));
  } catch {
    return null;
  }
  if (!decoded.startsWith('/') || decoded.includes('\0') || decoded.includes('\\')) return null;
  const segments = decoded.slice(1).split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return null;
  return `/${segments.join('/')}`;
}

export function isAllowedPrivateAppApiPath(method: string, subpath: string): boolean {
  if (!subpath.startsWith('/') || subpath.includes('\0') || subpath.includes('\\')) return false;
  const segments = subpath.slice(1).split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return false;
  const [resource] = segments;
  if (!resource) return false;
  if (resource === 'me' && segments.length > 1) return false;
  const methods = allowedResourceMethods[resource];
  return methods ? methods.has(method.toUpperCase()) : false;
}

const viewerPayloadSchema = z.strictObject({
  workspaceId: z.uuid(),
  appId: z.uuid(),
  membershipId: z.uuid(),
  mode: z.enum(['draft', 'live']),
  mintedAt: z.number().int().positive(),
});

export type PrivateAppViewerClaim = {
  readonly workspaceId: string;
  readonly appId: AppId;
  readonly membershipId: MembershipId;
  readonly mode: 'draft' | 'live';
  readonly mintedAt: number;
};

export const privateAppViewerTtlSeconds = 60;

export function signPrivateAppViewer(secret: Buffer, claim: PrivateAppViewerClaim): string {
  const payload = Buffer.from(JSON.stringify(claim), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

export function verifyPrivateAppViewer(
  secret: Buffer,
  header: unknown,
  nowSeconds = Math.floor(Date.now() / 1000),
): PrivateAppViewerClaim | null {
  if (typeof header !== 'string') return null;
  const dot = header.indexOf('.');
  if (dot <= 0 || dot !== header.lastIndexOf('.')) return null;
  const payload = header.slice(0, dot);
  const presented = header.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  const presentedBytes = Buffer.from(presented, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  if (presentedBytes.length !== expectedBytes.length || !timingSafeEqual(presentedBytes, expectedBytes)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const checked = viewerPayloadSchema.safeParse(parsed);
  if (!checked.success) return null;
  if (Math.abs(nowSeconds - checked.data.mintedAt) > privateAppViewerTtlSeconds) return null;
  return {
    workspaceId: checked.data.workspaceId,
    appId: checked.data.appId as AppId,
    membershipId: checked.data.membershipId as MembershipId,
    mode: checked.data.mode,
    mintedAt: checked.data.mintedAt,
  };
}
