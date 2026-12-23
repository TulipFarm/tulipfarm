import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { GetObjectCommand, NoSuchKey } from '@aws-sdk/client-s3';
import type { AppFailure } from '../app.ts';
import type { AppBuildId, AppId, MembershipId } from '../ids.ts';
import { livePreviewKeyOf } from '../names.ts';
import { draftServerOf, type DraftHost, type DraftServer } from './draft-hosts.ts';
import { appRole } from './grants.ts';
import type { AppSourceStorage } from './repository.ts';
import { failed, rows, table, type AppResult, type AppTransaction, type SqlClient } from './sql.ts';

export const previewTicketSeconds = 60;
export const previewSessionSeconds = 12 * 60 * 60;

export { previewKeyPattern } from '../names.ts';

export type PreviewHost = { readonly previewKey: string; readonly workspaceId: string; readonly appId: AppId };

export type PreviewMode = 'draft' | 'live';

export type PreviewSession = {
  readonly workspaceId: string;
  readonly appId: AppId;
  readonly membershipId: MembershipId;
  readonly previewKey?: string;
};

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

export async function redeemPreviewTicket(
  platform: SqlClient,
  previewKey: string,
  ticket: string,
): Promise<{ readonly token: string } | null> {
  const token = secret();
  const redeemed = await platform.query(
    `UPDATE app.app_preview_sessions SET token_sha256 = $3, redeemed_at = clock_timestamp()
     WHERE ticket_sha256 = $1 AND preview_key = $2 AND redeemed_at IS NULL
       AND ticket_expires_at > clock_timestamp()`,
    [digest(ticket), previewKey, digest(token)],
  );
  return redeemed.rowCount === 1 ? { token } : null;
}

export async function readPreviewSession(
  platform: SqlClient,
  previewKey: string,
  token: string,
): Promise<PreviewSession | null> {
  const [row] = (
    await platform.query<{ workspace_id: string; app_id: string; membership_id: string }>(
      `SELECT h.workspace_id, h.app_id, p.membership_id
       FROM app.app_preview_sessions p
       JOIN app.app_preview_hosts h ON h.preview_key = p.preview_key
       JOIN app.sessions s ON s.id = p.auth_session_id
       WHERE p.token_sha256 = $1 AND p.preview_key = $2
         AND p.expires_at > clock_timestamp() AND s.expires_at > clock_timestamp()`,
      [digest(token), previewKey],
    )
  ).rows;
  return row
    ? {
        workspaceId: row.workspace_id,
        appId: row.app_id as AppId,
        membershipId: row.membership_id as MembershipId,
        previewKey,
      }
    : null;
}

export type PreviewBuild = { readonly buildId: AppBuildId; readonly manifestKey: string };

export type PreviewTarget =
  | { readonly kind: 'files'; readonly build: PreviewBuild | null }
  | { readonly kind: 'server'; readonly host: DraftServer };

export async function readPreviewTarget(
  tx: AppTransaction,
  session: PreviewSession,
): Promise<AppResult<{ readonly target: PreviewTarget; readonly mode: PreviewMode }>> {
  const role = await appRole(tx, session.appId, session.membershipId);
  const [appRow] = await rows<{
    kind: 'private' | 'public';
    preview_key: string | null;
    live_release_id: string | null;
    budget_paused: boolean;
  }>(
    tx,
    `SELECT kind, preview_key, live_release_id, budget_paused_at IS NOT NULL AS budget_paused
     FROM ${table(tx, 'tf_apps')}
     WHERE id = $1 AND archived_at IS NULL AND disabled_at IS NULL`,
    [session.appId],
  );
  if (!appRow) return failed('not-found', 'App not found');
  const isLive =
    session.previewKey !== undefined &&
    appRow.preview_key !== null &&
    session.previewKey === livePreviewKeyOf(appRow.preview_key);
  if (isLive) {
    if (appRow.kind !== 'private') return failed('not-found', 'App not found');
    if (role !== 'edit' && role !== 'use') return failed('forbidden', 'You do not have access to this app');
    if (!appRow.live_release_id) return { ok: true, mode: 'live', target: { kind: 'files', build: null } };
    const [live] = await rows<{
      build_id: string;
      manifest_key: string | null;
      recipe_kind: string | null;
      host_ref: string | null;
    }>(
      tx,
      `SELECT b.id AS build_id, b.manifest_key, b.recipe->>'kind' AS recipe_kind, r.host_ref
       FROM ${table(tx, 'tf_app_releases')} l
       JOIN ${table(tx, 'tf_app_builds')} b ON b.id = l.build_id AND b.status = 'succeeded'
       LEFT JOIN ${table(tx, 'tf_app_runtimes')} r ON r.app_id = l.app_id AND r.live_release_id = l.id
       WHERE l.id = $1 AND l.app_id = $2`,
      [appRow.live_release_id, session.appId],
    );
    if (!live) return { ok: true, mode: 'live', target: { kind: 'files', build: null } };
    if (live.recipe_kind === 'server') {
      const host: DraftServer = appRow.budget_paused
        ? {
            state: 'failed',
            failure: {
              code: 'budget-exhausted',
              message: 'This app is paused until it has credits to run.',
              retryable: false,
            },
          }
        : live.host_ref !== null
          ? { state: 'ready', hostRef: live.host_ref }
          : { state: 'stopped' };
      return { ok: true, mode: 'live', target: { kind: 'server', host } };
    }
    return {
      ok: true,
      mode: 'live',
      target: {
        kind: 'files',
        build:
          live.manifest_key === null ? null : { buildId: live.build_id as AppBuildId, manifestKey: live.manifest_key },
      },
    };
  }
  if (role !== 'edit') return failed('forbidden', 'Only editors can open the draft of this app');
  const [row] = await rows<{
    id: string | null;
    manifest_key: string | null;
    head_kind: string | null;
    budget_paused: boolean;
    live_host_ref: string | null;
    state: DraftHost['state'] | null;
    host_ref: string | null;
    failure: AppFailure | null;
  }>(
    tx,
    `SELECT b.id, b.manifest_key, head.recipe->>'kind' AS head_kind, a.budget_paused_at IS NOT NULL AS budget_paused,
       (SELECT r.host_ref FROM ${table(tx, 'tf_app_runtimes')} r
         JOIN ${table(tx, 'tf_app_releases')} l ON l.id = r.live_release_id
         WHERE r.app_id = a.id AND r.live_release_id = a.live_release_id AND l.build_id = head.id) AS live_host_ref,
       h.state, h.host_ref, h.failure
     FROM ${table(tx, 'tf_apps')} a
     JOIN ${table(tx, 'tf_app_drafts')} d ON d.app_id = a.id
     LEFT JOIN ${table(tx, 'tf_app_builds')} b ON b.id = d.preview_build_id AND b.status = 'succeeded'
     LEFT JOIN LATERAL (SELECT n.id, n.recipe FROM ${table(tx, 'tf_app_builds')} n
                        WHERE n.app_id = a.id AND n.commit = d.head_commit
                        ORDER BY n.created_at DESC LIMIT 1) head ON true
     LEFT JOIN ${table(tx, 'tf_app_draft_hosts')} h ON h.app_id = a.id AND h.build_id = head.id
     WHERE a.id = $1 AND a.archived_at IS NULL AND a.disabled_at IS NULL`,
    [session.appId],
  );
  if (!row) return failed('not-found', 'App not found');
  if (row.head_kind === 'server') {
    const host: DraftServer = row.budget_paused
      ? {
          state: 'failed',
          failure: {
            code: 'budget-exhausted',
            message: 'This app is paused until it has credits to run.',
            retryable: false,
          },
        }
      : row.live_host_ref !== null
        ? { state: 'ready', hostRef: row.live_host_ref }
        : row.state === null
          ? { state: 'stopped' }
          : draftServerOf({ state: row.state, host_ref: row.host_ref, failure: row.failure });
    return { ok: true, mode: 'draft', target: { kind: 'server', host } };
  }
  return {
    ok: true,
    mode: 'draft',
    target: {
      kind: 'files',
      build:
        row.id === null || row.manifest_key === null
          ? null
          : { buildId: row.id as AppBuildId, manifestKey: row.manifest_key },
    },
  };
}

export async function readAppObject(storage: AppSourceStorage, key: string): Promise<Readable | null> {
  try {
    const object = await storage.client.send(new GetObjectCommand({ Bucket: storage.bucket, Key: key }));
    return (object.Body as Readable | undefined) ?? null;
  } catch (error) {
    if (error instanceof NoSuchKey) return null;
    throw error;
  }
}
