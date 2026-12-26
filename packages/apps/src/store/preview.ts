import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AppId, MembershipId } from '../ids.ts';
import { livePreviewKeyOf } from '../names.ts';
import { appRole } from './grants.ts';
import { failed, rows, table, type AppResult, type AppTransaction, type SqlClient } from './sql.ts';

export const previewTicketSeconds = 60;
export const previewSessionSeconds = 12 * 60 * 60;

export type PreviewHost = { readonly previewKey: string; readonly workspaceId: string; readonly appId: AppId };

export type PreviewMode = 'draft' | 'live';

const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
const secret = () => randomBytes(32).toString('base64url');

export async function registerPreviewHost(platform: SqlClient, host: PreviewHost) {
  await platform.query(
    `INSERT INTO app.app_preview_hosts (preview_key, workspace_id, app_id) VALUES ($1, $2, $3)
     ON CONFLICT (preview_key) DO NOTHING`,
    [host.previewKey, host.workspaceId, host.appId],
  );
  const [row] = (
    await platform.query<{ workspace_id: string; app_id: string }>(
      'SELECT workspace_id, app_id FROM app.app_preview_hosts WHERE preview_key = $1',
      [host.previewKey],
    )
  ).rows;
  if (row?.workspace_id !== host.workspaceId || row.app_id !== host.appId)
    throw new Error(`Draft host ${host.previewKey} belongs to another app`);
}

export async function admitPreview(
  tx: AppTransaction,
  appId: AppId,
  userId: string,
  mode: PreviewMode = 'draft',
): Promise<
  AppResult<{ readonly membershipId: MembershipId; readonly previewKey: string; readonly mode: PreviewMode }>
> {
  const [member] = await rows<{ id: MembershipId }>(
    tx,
    `SELECT id FROM ${table(tx, 'tf_memberships')} WHERE user_id = $1 AND removed_at IS NULL`,
    [userId],
  );
  if (!member) return failed('not-found', 'App not found');
  const [app] = await rows<{ kind: 'private' | 'public'; preview_key: string | null }>(
    tx,
    `SELECT kind, preview_key FROM ${table(tx, 'tf_apps')} WHERE id = $1 AND archived_at IS NULL`,
    [appId],
  );
  const role = app ? await appRole(tx, appId, member.id) : null;
  if (!app || !role) return failed('not-found', 'App not found');
  if (mode === 'live') {
    if (app.kind !== 'private') return failed('not-found', 'Only private apps use isolated viewer origins');
    if (role !== 'edit' && role !== 'use') return failed('forbidden', 'You do not have access to this app');
    if (app.preview_key === null) return failed('not-found', 'This app has no isolated host');
    return { ok: true, membershipId: member.id, previewKey: livePreviewKeyOf(app.preview_key), mode };
  }
  if (role !== 'edit') return failed('forbidden', 'Only editors can open the draft of this app');
  if (app.preview_key === null) return failed('not-found', 'This app has no draft host');
  return { ok: true, membershipId: member.id, previewKey: app.preview_key, mode };
}

export async function issuePreviewTicket(
  platform: SqlClient,
  input: { readonly previewKey: string; readonly authSessionId: string; readonly membershipId: MembershipId },
): Promise<{ readonly ticket: string }> {
  await platform.query(
    `DELETE FROM app.app_preview_sessions WHERE auth_session_id = $1
       AND (expires_at <= clock_timestamp() OR (redeemed_at IS NULL AND ticket_expires_at <= clock_timestamp()))`,
    [input.authSessionId],
  );
  const ticket = secret();
  await platform.query(
    `INSERT INTO app.app_preview_sessions
       (id, preview_key, auth_session_id, membership_id, ticket_sha256, ticket_expires_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, clock_timestamp() + make_interval(secs => $6),
       clock_timestamp() + make_interval(secs => $7))`,
    [
      randomUUID(),
      input.previewKey,
      input.authSessionId,
      input.membershipId,
      digest(ticket),
      previewTicketSeconds,
      previewSessionSeconds,
    ],
  );
  return { ticket };
}
