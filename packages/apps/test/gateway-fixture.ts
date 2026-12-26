import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { PrivateAppViewerClaim } from '../src/index.ts';
import {
  liveRequestSeconds,
  type LiveAppRequest,
  type RequestHandle,
  type RequestHandleKey,
  type SqlClient,
} from '../src/store/index.ts';

const digest = (handle: string) => createHash('sha256').update(handle).digest();

export function signRequestHandle(key: RequestHandleKey, appId: string): RequestHandle {
  const mintedAt = Buffer.alloc(4);
  mintedAt.writeUInt32BE(Math.floor(Date.now() / 1000));
  const body = Buffer.concat([Buffer.from(appId.replaceAll('-', ''), 'hex'), mintedAt, randomBytes(12)]);
  const mac = createHmac('sha256', key.accepted[0]!).update(body).digest().subarray(0, 16);
  return `tfr_${Buffer.concat([body, mac]).toString('base64url')}` as RequestHandle;
}

export async function mintRequestHandle(platform: SqlClient, key: RequestHandleKey, request: LiveAppRequest) {
  const handle = signRequestHandle(key, request.appId);
  await platform.query(
    `INSERT INTO app.app_live_requests (handle_sha256, workspace_id, app_id, release_id, expires_at)
     VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(secs => $5))`,
    [digest(handle), request.workspaceId, request.appId, request.releaseId, liveRequestSeconds],
  );
  return handle;
}

export async function renewRequestHandle(platform: SqlClient, handle: string) {
  const renewed = await platform.query(
    `UPDATE app.app_live_requests SET expires_at = clock_timestamp() + make_interval(secs => $2)
     WHERE handle_sha256 = $1 AND expires_at > clock_timestamp()`,
    [digest(handle), liveRequestSeconds],
  );
  return renewed.rowCount === 1;
}

export const closeRequestHandle = (platform: SqlClient, handle: string) =>
  platform.query('DELETE FROM app.app_live_requests WHERE handle_sha256 = $1', [digest(handle)]);

export function signPrivateAppViewer(secret: Buffer, claim: PrivateAppViewerClaim) {
  const payload = Buffer.from(JSON.stringify(claim), 'utf8').toString('base64url');
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}
