use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use deadpool_postgres::Pool;
use rand::RngCore;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tulipfarm_db::{DbError, WorkspaceTx};
use uuid::Uuid;

use crate::names::live_preview_key_of;
use crate::private_api::PrivateAppMode;
use crate::request_handles::RequestHandleKey;

pub const PREVIEW_SESSION_SECONDS: u64 = 12 * 60 * 60;
pub const LIVE_REQUEST_SECONDS: f64 = 60.0;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewSession {
    pub workspace_id: Uuid,
    pub app_id: Uuid,
    pub membership_id: Uuid,
    pub preview_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct AppFailure {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DraftServer {
    Stopped,
    Starting,
    Ready { host_ref: String },
    Failed { failure: AppFailure },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreviewBuild {
    pub build_id: String,
    pub manifest_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreviewTarget {
    Files { build: Option<PreviewBuild> },
    Server { host: DraftServer },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreviewAccessResult {
    Ok {
        mode: PrivateAppMode,
        target: PreviewTarget,
    },
    Forbidden,
    NotFound,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppRouteStatus {
    Active,
    Paused,
    Disabled,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppRouteKind {
    Static { release_id: Option<Uuid> },
    Server,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppRoute {
    pub name: String,
    pub kind: AppRouteKind,
    pub status: AppRouteStatus,
    pub version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CurrentAppRoute {
    pub workspace_id: Uuid,
    pub app_id: Uuid,
    pub route: Option<AppRoute>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveAppRequest {
    pub workspace_id: Uuid,
    pub app_id: Uuid,
    pub release_id: Uuid,
}

fn sha256_hex(secret: &str) -> String {
    hex::encode(Sha256::digest(secret.as_bytes()))
}

fn sha256_bytes(handle: &str) -> Vec<u8> {
    Sha256::digest(handle.as_bytes()).to_vec()
}

fn random_secret() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

pub async fn redeem_preview_ticket(
    platform: &Pool,
    preview_key: &str,
    ticket: &str,
) -> Result<Option<String>, DbError> {
    let client = platform.get().await?;
    let token = random_secret();
    let ticket_hash = sha256_hex(ticket);
    let token_hash = sha256_hex(&token);
    let updated = client
        .execute(
            "UPDATE app.app_preview_sessions SET token_sha256 = $3, redeemed_at = clock_timestamp() \
             WHERE ticket_sha256 = $1 AND preview_key = $2 AND redeemed_at IS NULL \
             AND ticket_expires_at > clock_timestamp()",
            &[&ticket_hash, &preview_key, &token_hash],
        )
        .await?;
    Ok((updated == 1).then_some(token))
}

pub async fn read_preview_session(
    platform: &Pool,
    preview_key: &str,
    token: &str,
) -> Result<Option<PreviewSession>, DbError> {
    let client = platform.get().await?;
    let token_hash = sha256_hex(token);
    let row = client
        .query_opt(
            "SELECT h.workspace_id, h.app_id, p.membership_id \
             FROM app.app_preview_sessions p \
             JOIN app.app_preview_hosts h ON h.preview_key = p.preview_key \
             JOIN app.sessions s ON s.id = p.auth_session_id \
             WHERE p.token_sha256 = $1 AND p.preview_key = $2 \
             AND p.expires_at > clock_timestamp() AND s.expires_at > clock_timestamp()",
            &[&token_hash, &preview_key],
        )
        .await?;
    match row {
        Some(r) => Ok(Some(PreviewSession {
            workspace_id: r.try_get("workspace_id")?,
            app_id: r.try_get("app_id")?,
            membership_id: r.try_get("membership_id")?,
            preview_key: preview_key.to_owned(),
        })),
        None => Ok(None),
    }
}

pub async fn app_role(
    tx: &WorkspaceTx<'_>,
    app_id: Uuid,
    membership_id: Uuid,
) -> Result<Option<String>, DbError> {
    let grants = tx.table("tf_app_grants");
    let memberships = tx.table("tf_memberships");
    let member_teams = tx.table("tf_member_teams");
    let sql = format!(
        "SELECT g.role FROM {grants} g \
         JOIN {memberships} m ON m.id = $2 AND m.removed_at IS NULL \
         WHERE g.app_id = $1 AND ( \
           g.grantee = 'workspace' \
           OR g.membership_id = m.id \
           OR g.team_id IN (SELECT team_id FROM {member_teams} WHERE membership_id = m.id) \
         ) \
         ORDER BY g.role = 'edit' DESC LIMIT 1"
    );
    let row = tx.tx.query_opt(&sql, &[&app_id, &membership_id]).await?;
    match row {
        Some(r) => Ok(Some(r.try_get("role")?)),
        None => Ok(None),
    }
}

fn budget_paused_server() -> DraftServer {
    DraftServer::Failed {
        failure: AppFailure {
            code: "budget-exhausted".to_owned(),
            message: "This app is paused until it has credits to run.".to_owned(),
            retryable: false,
        },
    }
}

async fn live_preview_target(
    tx: &WorkspaceTx<'_>,
    app_id: Uuid,
    release_id: Option<Uuid>,
    budget_paused: bool,
) -> Result<PreviewTarget, DbError> {
    let releases = tx.table("tf_app_releases");
    let builds = tx.table("tf_app_builds");
    let runtimes = tx.table("tf_app_runtimes");
    let sql = format!(
        "SELECT b.id, b.manifest_key, b.recipe->>'kind' AS recipe_kind, r.host_ref \
         FROM {releases} l \
         JOIN {builds} b ON b.id = l.build_id AND b.status = 'succeeded' \
         LEFT JOIN {runtimes} r ON r.app_id = l.app_id AND r.live_release_id = l.id \
         WHERE l.id = $1 AND l.app_id = $2"
    );
    let Some(row) = tx.tx.query_opt(&sql, &[&release_id, &app_id]).await? else {
        return Ok(PreviewTarget::Files { build: None });
    };
    let recipe_kind: Option<String> = row.try_get("recipe_kind")?;
    if recipe_kind.as_deref() == Some("server") {
        let host_ref: Option<String> = row.try_get("host_ref")?;
        let host = match host_ref {
            _ if budget_paused => budget_paused_server(),
            Some(host_ref) => DraftServer::Ready { host_ref },
            None => DraftServer::Stopped,
        };
        return Ok(PreviewTarget::Server { host });
    }
    let build_id: String = row.try_get("id")?;
    let manifest_key: Option<String> = row.try_get("manifest_key")?;
    Ok(PreviewTarget::Files {
        build: manifest_key.map(|manifest_key| PreviewBuild {
            build_id,
            manifest_key,
        }),
    })
}

pub async fn read_preview_target(
    tx: &WorkspaceTx<'_>,
    session: &PreviewSession,
) -> Result<PreviewAccessResult, DbError> {
    let role = app_role(tx, session.app_id, session.membership_id).await?;
    let apps = tx.table("tf_apps");
    let Some(app) = tx
        .tx
        .query_opt(
            &format!(
                "SELECT kind, preview_key, live_release_id, editor_paused_at IS NOT NULL AS editor_paused, \
                 budget_paused_at IS NOT NULL AS budget_paused \
                 FROM {apps} WHERE id = $1 AND archived_at IS NULL AND disabled_at IS NULL"
            ),
            &[&session.app_id],
        )
        .await?
    else {
        return Ok(PreviewAccessResult::NotFound);
    };
    let budget_paused: bool = app.try_get("budget_paused")?;
    let preview_key: Option<String> = app.try_get("preview_key")?;
    if preview_key.is_some_and(|key| live_preview_key_of(&key) == session.preview_key) {
        let kind: String = app.try_get("kind")?;
        if kind != "private" || app.try_get("editor_paused")? {
            return Ok(PreviewAccessResult::NotFound);
        }
        if role.is_none() {
            return Ok(PreviewAccessResult::Forbidden);
        }
        let target = live_preview_target(
            tx,
            session.app_id,
            app.try_get("live_release_id")?,
            budget_paused,
        )
        .await?;
        return Ok(PreviewAccessResult::Ok {
            mode: PrivateAppMode::Live,
            target,
        });
    }
    if role.as_deref() != Some("edit") {
        return Ok(PreviewAccessResult::Forbidden);
    }
    let drafts = tx.table("tf_app_drafts");
    let builds = tx.table("tf_app_builds");
    let runtimes = tx.table("tf_app_runtimes");
    let releases = tx.table("tf_app_releases");
    let draft_hosts = tx.table("tf_app_draft_hosts");
    let sql = format!(
        "SELECT b.id, b.manifest_key, head.recipe->>'kind' AS head_kind, \
           (SELECT r.host_ref FROM {runtimes} r \
             JOIN {releases} l ON l.id = r.live_release_id \
             WHERE r.app_id = a.id AND r.live_release_id = a.live_release_id AND l.build_id = head.id) AS live_host_ref, \
           h.state, h.host_ref, h.failure \
         FROM {apps} a \
         JOIN {drafts} d ON d.app_id = a.id \
         LEFT JOIN {builds} b ON b.id = d.preview_build_id AND b.status = 'succeeded' \
         LEFT JOIN LATERAL (SELECT n.id, n.recipe FROM {builds} n \
                            WHERE n.app_id = a.id AND n.commit = d.head_commit \
                            ORDER BY n.created_at DESC LIMIT 1) head ON true \
         LEFT JOIN {draft_hosts} h ON h.app_id = a.id AND h.build_id = head.id \
         WHERE a.id = $1 AND a.archived_at IS NULL AND a.disabled_at IS NULL"
    );
    let Some(row) = tx.tx.query_opt(&sql, &[&session.app_id]).await? else {
        return Ok(PreviewAccessResult::NotFound);
    };
    let head_kind: Option<String> = row.try_get("head_kind")?;
    if head_kind.as_deref() == Some("server") {
        let live_host_ref: Option<String> = row.try_get("live_host_ref")?;
        let state: Option<String> = row.try_get("state")?;
        let host_ref: Option<String> = row.try_get("host_ref")?;
        let failure_json: Option<serde_json::Value> = row.try_get("failure")?;
        let host = if budget_paused {
            budget_paused_server()
        } else if let Some(host_ref) = live_host_ref {
            DraftServer::Ready { host_ref }
        } else {
            match state.as_deref() {
                None | Some("stopped") => DraftServer::Stopped,
                Some("starting") => DraftServer::Starting,
                Some("ready") => match host_ref {
                    Some(host_ref) => DraftServer::Ready { host_ref },
                    None => DraftServer::Stopped,
                },
                Some("failed") => {
                    let failure = failure_json
                        .and_then(|v| serde_json::from_value::<AppFailure>(v).ok())
                        .unwrap_or_else(|| AppFailure {
                            code: "failed".to_owned(),
                            message: "Server failed to start.".to_owned(),
                            retryable: false,
                        });
                    DraftServer::Failed { failure }
                }
                _ => DraftServer::Stopped,
            }
        };
        return Ok(PreviewAccessResult::Ok {
            mode: PrivateAppMode::Draft,
            target: PreviewTarget::Server { host },
        });
    }
    let build_id: Option<String> = row.try_get("id")?;
    let manifest_key: Option<String> = row.try_get("manifest_key")?;
    let build = match (build_id, manifest_key) {
        (Some(build_id), Some(manifest_key)) => Some(PreviewBuild {
            build_id,
            manifest_key,
        }),
        _ => None,
    };
    Ok(PreviewAccessResult::Ok {
        mode: PrivateAppMode::Draft,
        target: PreviewTarget::Files { build },
    })
}

pub async fn read_current_app_route(
    platform: &Pool,
    name: &str,
) -> Result<Option<CurrentAppRoute>, DbError> {
    let client = platform.get().await?;
    let row = client
        .query_opt(
            "SELECT workspace_id, app_id, name, kind, release_id, status, edge_version \
             FROM app.app_hostnames WHERE name = $1 AND state = 'current'",
            &[&name],
        )
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let workspace_id: Uuid = row.try_get("workspace_id")?;
    let app_id: Uuid = row.try_get("app_id")?;
    let route_name: String = row.try_get("name")?;
    let kind_str: String = row.try_get("kind")?;
    let release_id: Option<Uuid> = row.try_get("release_id")?;
    let status_str: Option<String> = row.try_get("status")?;
    let version: i64 = row.try_get("edge_version")?;
    let route = status_str.and_then(|s| {
        let status = match s.as_str() {
            "active" => AppRouteStatus::Active,
            "paused" => AppRouteStatus::Paused,
            "disabled" => AppRouteStatus::Disabled,
            _ => return None,
        };
        let kind = match kind_str.as_str() {
            "server" => AppRouteKind::Server,
            "static" => AppRouteKind::Static { release_id },
            _ => return None,
        };
        Some(AppRoute {
            name: route_name,
            kind,
            status,
            version,
        })
    });
    Ok(Some(CurrentAppRoute {
        workspace_id,
        app_id,
        route,
    }))
}

pub async fn data_view_release(
    tx: &WorkspaceTx<'_>,
    app_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    let apps = tx.table("tf_apps");
    let row = tx
        .tx
        .query_opt(
            &format!(
                "SELECT live_release_id FROM {apps} WHERE id=$1 AND kind='public' \
                 AND approval_state='approved' AND disabled_at IS NULL AND archived_at IS NULL \
                 AND editor_paused_at IS NULL AND budget_paused_at IS NULL"
            ),
            &[&app_id],
        )
        .await?;
    let release_id = match row {
        Some(r) => r.try_get::<_, Option<Uuid>>("live_release_id")?,
        None => None,
    };
    let Some(release_id) = release_id else {
        return Ok(None);
    };
    let views = tx.table("tf_app_data_views");
    let grants = tx.table("tf_app_data_view_grants");
    let found = tx
        .tx
        .query_opt(
            &format!(
                "SELECT 1 FROM {views} v JOIN {grants} g ON g.view_id=v.id \
                 WHERE v.app_id=$1 AND g.approved_by IS NOT NULL LIMIT 1"
            ),
            &[&app_id],
        )
        .await?;
    Ok(found.map(|_| release_id))
}

pub async fn mint_request_handle(
    platform: &Pool,
    key: &RequestHandleKey,
    request: &LiveAppRequest,
) -> Result<String, DbError> {
    let client = platform.get().await?;
    let handle = key.sign(request.app_id);
    let digest = sha256_bytes(&handle);
    client
        .execute(
            "INSERT INTO app.app_live_requests (handle_sha256, workspace_id, app_id, release_id, expires_at) \
             VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(secs => $5))",
            &[
                &digest,
                &request.workspace_id,
                &request.app_id,
                &request.release_id,
                &LIVE_REQUEST_SECONDS,
            ],
        )
        .await?;
    Ok(handle)
}

pub async fn renew_request_handle(platform: &Pool, handle: &str) -> Result<bool, DbError> {
    let client = platform.get().await?;
    let digest = sha256_bytes(handle);
    let updated = client
        .execute(
            "UPDATE app.app_live_requests SET expires_at = clock_timestamp() + make_interval(secs => $2) \
             WHERE handle_sha256 = $1 AND expires_at > clock_timestamp()",
            &[&digest, &LIVE_REQUEST_SECONDS],
        )
        .await?;
    Ok(updated == 1)
}

pub async fn close_request_handle(platform: &Pool, handle: &str) -> Result<(), DbError> {
    let client = platform.get().await?;
    let digest = sha256_bytes(handle);
    client
        .execute(
            "DELETE FROM app.app_live_requests WHERE handle_sha256 = $1",
            &[&digest],
        )
        .await?;
    Ok(())
}

pub async fn sweep_expired_request_handles(platform: &Pool) -> Result<u64, DbError> {
    let client = platform.get().await?;
    let deleted = client
        .execute(
            "DELETE FROM app.app_live_requests WHERE expires_at <= clock_timestamp()",
            &[],
        )
        .await?;
    Ok(deleted)
}
