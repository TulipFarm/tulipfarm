import { createHash } from 'node:crypto';
import { z } from 'zod';
import { appIdSchema, releaseIdSchema, type AppId, type AppReleaseId } from '../ids.ts';
import type { RequestHandle, SignedRequestHandle } from './request-handles.ts';
import type { SqlClient } from './sql.ts';

export const liveRequestSeconds = 60;

export type LiveAppRequest = {
  readonly workspaceId: string;
  readonly appId: AppId;
  readonly releaseId: AppReleaseId;
};

const liveRequestRowSchema = z
  .object({ workspace_id: z.uuid(), app_id: appIdSchema, release_id: releaseIdSchema })
  .transform(row => ({ workspaceId: row.workspace_id, appId: row.app_id, releaseId: row.release_id }));

const digest = (handle: RequestHandle) => createHash('sha256').update(handle).digest();

export async function resolveRequestHandle(
  platform: SqlClient,
  { handle, appId }: SignedRequestHandle,
): Promise<LiveAppRequest | null> {
  const [row] = (
    await platform.query(
      `SELECT workspace_id, app_id, release_id FROM app.app_live_requests
       WHERE handle_sha256 = $1 AND app_id = $2 AND expires_at > clock_timestamp()`,
      [digest(handle), appId],
    )
  ).rows;
  return row ? liveRequestRowSchema.parse(row) : null;
}
