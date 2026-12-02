use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Duration, Utc};
use rand::RngCore;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_keyring::{decrypt_compact, encrypt_compact, parse_keyring_from_env};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, qualified};
use url::Url;
use uuid::Uuid;

use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/integrations/collaborators",
            get(list_integration_collaborators),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/creation-context",
            get(get_integration_creation_context),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/creation-grants/{owningTeamId}",
            get(get_integration_creation_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/creation-grants",
            put(put_integration_creation_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations",
            get(list_integrations).post(create_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/read-issue",
            post(read_integration_issue),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/{integrationId}",
            get(get_integration)
                .patch(patch_integration)
                .delete(delete_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/{integrationId}/rotate",
            post(rotate_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/{integrationId}/grants",
            put(put_integration_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/integrations/{integrationId}/owner",
            put(put_integration_owner),
        )
        .route(
            "/v1/google-workspace/availability",
            get(get_google_availability),
        )
        .route(
            "/v1/google-workspace/callback",
            get(google_oauth_callback),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace",
            get(get_google_workspace).delete(disconnect_google_workspace),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/accounts",
            get(list_google_accounts),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/begin",
            post(begin_google_workspace),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/accounts/{integrationId}",
            delete(delete_google_account),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/accounts/{integrationId}/grants",
            get(get_google_account_grants).put(put_google_account_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/files/list",
            post(google_files_list),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/files/metadata",
            post(google_files_metadata),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/files/content",
            post(google_files_content),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/catalog",
            get(google_operations_catalog),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/read",
            post(google_operations_read),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/proposals",
            get(list_google_proposals).post(create_google_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/proposals/{proposalId}",
            get(get_google_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/proposals/{proposalId}/decision",
            post(decide_google_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/operations/proposals/{proposalId}/execute",
            post(execute_google_proposal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/heartbeat",
            get(get_google_heartbeat).post(save_google_heartbeat),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/heartbeat/results",
            get(list_google_heartbeat_results),
        )
        .route(
            "/v1/workspaces/{workspaceId}/google-workspace/heartbeat/retry",
            post(retry_google_heartbeat),
        )
        .route(
            "/v1/workspaces/{workspaceId}/files/{fileId}/google-copy",
            put(put_file_google_copy),
        )
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CallbackQuery {
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

async fn list_integration_collaborators(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    let members_t = qualified(&tx.schema, "tf_memberships");
                    let teams_t = qualified(&tx.schema, "tf_teams");
                    let member_rows = client
                        .query(
                            &format!(
                                "SELECT id, user_id, role FROM {members_t} WHERE removed_at IS NULL ORDER BY created_at ASC"
                            ),
                            &[],
                        )
                        .await?;
                    let team_rows = client
                        .query(
                            &format!("SELECT id, name FROM {teams_t} ORDER BY name ASC"),
                            &[],
                        )
                        .await?;
                    let members: Vec<Value> = member_rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "membershipId": r.get::<_, Uuid>("id"),
                                "userId": r.get::<_, String>("user_id"),
                                "role": r.get::<_, String>("role"),
                            })
                        })
                        .collect();
                    let teams: Vec<Value> = team_rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "teamId": r.get::<_, Uuid>("id"),
                                "name": r.get::<_, String>("name"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "members": members, "teams": teams }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_integration_creation_context(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({
                        "membershipId": member.id,
                        "canCreate": true,
                        "teams": [],
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

fn is_admin(member: &tulipfarm_access::Membership) -> bool {
    member.role == tulipfarm_access::WorkspaceRole::Admin
}

fn encrypt_integration_token(
    workspace_id: Uuid,
    integration_id: Uuid,
    generation: i32,
    token: &str,
) -> Result<Value, ApiError> {
    let keyring = parse_keyring_from_env("INTEGRATION_CREDENTIAL").map_err(|_| {
        ApiError::service_unavailable(
            "credential-unavailable",
            "Integration credential encryption is not configured",
        )
    })?;
    let aad = serde_json::to_string(&json!([
        "connection",
        workspace_id.to_string(),
        integration_id.to_string(),
        generation
    ]))
    .map_err(|e| ApiError::internal(e.to_string()))?;
    let envelope = encrypt_compact(&keyring, token, aad.as_bytes()).map_err(|_| {
        ApiError::service_unavailable(
            "credential-unavailable",
            "Failed to encrypt integration credential",
        )
    })?;
    serde_json::to_value(envelope).map_err(|e| ApiError::internal(e.to_string()))
}

fn decrypt_integration_token(
    workspace_id: Uuid,
    integration_id: Uuid,
    generation: i32,
    credential: &Value,
) -> Result<String, ApiError> {
    let keyring = parse_keyring_from_env("INTEGRATION_CREDENTIAL").map_err(|_| {
        ApiError::service_unavailable(
            "credential-unavailable",
            "Integration credential encryption is not configured",
        )
    })?;
    let envelope: tulipfarm_keyring::CompactEnvelope = serde_json::from_value(credential.clone())
        .map_err(|_| {
        ApiError::service_unavailable(
            "credential-unavailable",
            "Stored integration credential is invalid",
        )
    })?;
    let aad = serde_json::to_string(&json!([
        "connection",
        workspace_id.to_string(),
        integration_id.to_string(),
        generation
    ]))
    .map_err(|e| ApiError::internal(e.to_string()))?;
    decrypt_compact(&keyring, &envelope, aad.as_bytes()).map_err(|_| {
        ApiError::service_unavailable(
            "credential-unavailable",
            "Failed to decrypt integration credential",
        )
    })
}

async fn integration_member_perms(
    client: &tokio_postgres::Client,
    schema: &str,
    member_id: Uuid,
    is_admin: bool,
    integration_id: Uuid,
) -> Result<(bool, bool, bool), ApiError> {
    if is_admin {
        return Ok((true, true, true));
    }
    let ipg = qualified(schema, "tf_integration_person_grants");
    let ig = qualified(schema, "tf_integration_grants");
    let mt = qualified(schema, "tf_member_teams");
    let row = client
        .query_one(
            &format!(
                "WITH perms AS ( \
                   SELECT permission FROM {ipg} WHERE integration_id = $1 AND membership_id = $2 \
                   UNION ALL \
                   SELECT g.permission FROM {ig} g JOIN {mt} mt ON mt.team_id = g.team_id \
                   WHERE g.integration_id = $1 AND mt.membership_id = $2 \
                 ) \
                 SELECT \
                   COALESCE(bool_or(permission = 'read'), false) AS can_read, \
                   COALESCE(bool_or(permission = 'use'), false) AS can_use, \
                   COALESCE(bool_or(permission = 'manage'), false) AS can_manage \
                 FROM perms"
            ),
            &[&integration_id, &member_id],
        )
        .await?;
    Ok((row.get(0), row.get(1), row.get(2)))
}

async fn load_integration_metadata(
    client: &tokio_postgres::Client,
    schema: &str,
    member_id: Uuid,
    is_admin: bool,
    row: &tokio_postgres::Row,
) -> Result<(Value, bool, bool, bool), ApiError> {
    let id: Uuid = row.get("id");
    let owning_team_id: Uuid = row.get("owning_team_id");
    let name: String = row.get("name");
    let enabled: bool = row.get("enabled");
    let generation: i32 = row.get("generation");
    let grants_version: i32 = row.get("grants_version");
    let (can_read, can_use_raw, can_manage) =
        integration_member_perms(client, schema, member_id, is_admin, id).await?;
    let can_use = enabled && can_use_raw;
    Ok((
        json!({
            "id": id,
            "name": name,
            "owningTeamId": owning_team_id,
            "enabled": enabled,
            "generation": generation,
            "grantsVersion": grants_version,
            "capabilities": {
                "read": can_read,
                "use": can_use,
                "manage": can_manage,
                "administer": can_manage,
            },
        }),
        can_read,
        can_use,
        can_manage,
    ))
}

async fn load_integration_detail(
    client: &tokio_postgres::Client,
    schema: &str,
    member_id: Uuid,
    is_admin: bool,
    integration_id: Uuid,
) -> Result<Value, ApiError> {
    let int_t = qualified(schema, "tf_integrations");
    let row = client
        .query_opt(
            &format!(
                "SELECT id, owning_team_id, name, enabled, generation, grants_version \
                 FROM {int_t} WHERE id = $1 AND deleted_at IS NULL"
            ),
            &[&integration_id],
        )
        .await?
        .ok_or_else(|| ApiError::not_found("integration-not-found", "integration not found"))?;
    let (mut meta, can_read, can_use, can_manage) =
        load_integration_metadata(client, schema, member_id, is_admin, &row).await?;
    if !can_read {
        return Err(ApiError::not_found(
            "integration-not-found",
            "integration not found",
        ));
    }

    let src_t = qualified(schema, "tf_integration_sources");
    let sg_t = qualified(schema, "tf_integration_source_grants");
    let spg_t = qualified(schema, "tf_integration_source_person_grants");
    let mt_t = qualified(schema, "tf_member_teams");
    let sources = client
        .query(
            &format!(
                "SELECT s.id, s.owner, s.repo, \
                   ($3::boolean OR EXISTS ( \
                     SELECT 1 FROM {spg_t} p WHERE p.integration_id = $1 AND p.source_id = s.id AND p.membership_id = $2 AND p.permission = 'github.issue.read' \
                   ) OR EXISTS ( \
                     SELECT 1 FROM {sg_t} g JOIN {mt_t} mt ON mt.team_id = g.team_id \
                     WHERE g.integration_id = $1 AND g.source_id = s.id AND mt.membership_id = $2 AND g.permission = 'github.issue.read' \
                   )) AS can_read_issues \
                 FROM {src_t} s WHERE s.integration_id = $1 ORDER BY s.owner, s.repo, s.id"
            ),
            &[&integration_id, &member_id, &is_admin],
        )
        .await?;
    let repositories: Vec<Value> = sources
        .into_iter()
        .map(|r| {
            json!({
                "id": r.get::<_, Uuid>("id"),
                "owner": r.get::<_, String>("owner"),
                "repo": r.get::<_, String>("repo"),
                "canReadIssues": can_use && r.get::<_, bool>("can_read_issues"),
            })
        })
        .collect();
    meta["repositories"] = Value::Array(repositories);

    if !can_manage {
        return Ok(meta);
    }

    let ig_t = qualified(schema, "tf_integration_grants");
    let ipg_t = qualified(schema, "tf_integration_person_grants");
    let grants_rows = client
        .query(
            &format!(
                "SELECT team_id, array_agg(permission ORDER BY permission) AS permissions \
                 FROM {ig_t} WHERE integration_id = $1 GROUP BY team_id ORDER BY team_id"
            ),
            &[&integration_id],
        )
        .await?;
    let grants: Vec<Value> = grants_rows
        .into_iter()
        .map(|r| {
            json!({
                "teamId": r.get::<_, Uuid>("team_id"),
                "permissions": r.get::<_, Vec<String>>("permissions"),
            })
        })
        .collect();

    let sg_rows = client
        .query(
            &format!(
                "SELECT team_id, source_id FROM {sg_t} \
                 WHERE integration_id = $1 AND permission = 'github.issue.read' \
                 ORDER BY team_id, source_id"
            ),
            &[&integration_id],
        )
        .await?;
    let source_grants: Vec<Value> = sg_rows
        .into_iter()
        .map(|r| {
            json!({
                "teamId": r.get::<_, Uuid>("team_id"),
                "sourceId": r.get::<_, Uuid>("source_id"),
            })
        })
        .collect();

    let pg_rows = client
        .query(
            &format!(
                "SELECT membership_id, array_agg(permission ORDER BY permission) AS permissions \
                 FROM {ipg_t} WHERE integration_id = $1 GROUP BY membership_id ORDER BY membership_id"
            ),
            &[&integration_id],
        )
        .await?;
    let person_grants: Vec<Value> = pg_rows
        .into_iter()
        .map(|r| {
            json!({
                "memberId": r.get::<_, Uuid>("membership_id"),
                "permissions": r.get::<_, Vec<String>>("permissions"),
            })
        })
        .collect();

    let spg_rows = client
        .query(
            &format!(
                "SELECT membership_id, source_id FROM {spg_t} \
                 WHERE integration_id = $1 AND permission = 'github.issue.read' \
                 ORDER BY membership_id, source_id"
            ),
            &[&integration_id],
        )
        .await?;
    let source_person_grants: Vec<Value> = spg_rows
        .into_iter()
        .map(|r| {
            json!({
                "memberId": r.get::<_, Uuid>("membership_id"),
                "sourceId": r.get::<_, Uuid>("source_id"),
            })
        })
        .collect();

    meta["grants"] = Value::Array(grants);
    meta["sourceGrants"] = Value::Array(source_grants);
    meta["personGrants"] = Value::Array(person_grants);
    meta["sourcePersonGrants"] = Value::Array(source_person_grants);
    Ok(meta)
}

async fn get_integration_creation_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, owning_team_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&owning_team_id, "owningTeamId")?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    let teams_t = qualified(&tx.schema, "tf_teams");
                    let exists = client
                        .query_opt(&format!("SELECT 1 FROM {teams_t} WHERE id = $1"), &[&tid])
                        .await?;
                    if exists.is_none() {
                        return Err(ApiError::not_found(
                            "integration-not-found",
                            "team not found",
                        ));
                    }
                    let cg_t = qualified(&tx.schema, "tf_integration_creation_grants");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT team_id FROM {cg_t} WHERE owning_team_id = $1 ORDER BY team_id"
                            ),
                            &[&tid],
                        )
                        .await?;
                    let team_ids: Vec<Uuid> = rows.into_iter().map(|r| r.get(0)).collect();
                    let team_id_strings: Vec<String> =
                        team_ids.iter().map(Uuid::to_string).collect();
                    let version = hex::encode(Sha256::digest(
                        serde_json::to_vec(&team_id_strings).unwrap_or_default(),
                    ));
                    Ok::<_, ApiError>(json!({
                        "owningTeamId": tid,
                        "teamIds": team_ids,
                        "version": version,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_integration_creation_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let owning_team_id = body
        .get("owningTeamId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "owningTeamId is required"))?;
    let owning_team_id = parse_uuid(owning_team_id, "owningTeamId")?;
    let team_ids_raw = body
        .get("teamIds")
        .and_then(Value::as_array)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "teamIds is required"))?;
    let mut team_ids = Vec::with_capacity(team_ids_raw.len());
    for item in team_ids_raw {
        let s = item
            .as_str()
            .ok_or_else(|| ApiError::bad_request("invalid-request", "invalid teamId"))?;
        team_ids.push(parse_uuid(s, "teamId")?);
    }
    let expected_version = body
        .get("expectedVersion")
        .and_then(Value::as_str)
        .map(str::to_string);
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let team_ids = team_ids.clone();
                let expected_version = expected_version.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let cg_t = qualified(&tx.schema, "tf_integration_creation_grants");
                    let current_rows = client
                        .query(
                            &format!(
                                "SELECT team_id FROM {cg_t} WHERE owning_team_id = $1 ORDER BY team_id"
                            ),
                            &[&owning_team_id],
                        )
                        .await?;
                    let current_ids: Vec<String> = current_rows
                        .into_iter()
                        .map(|r| r.get::<_, Uuid>(0).to_string())
                        .collect();
                    let current_version = hex::encode(Sha256::digest(
                        serde_json::to_vec(&current_ids).unwrap_or_default(),
                    ));
                    if let Some(exp) = expected_version
                        && exp != current_version
                    {
                        return Err(ApiError::conflict(
                            "conflict",
                            "integration creation grants version mismatch",
                        ));
                    }
                    client
                        .execute(
                            &format!("DELETE FROM {cg_t} WHERE owning_team_id = $1"),
                            &[&owning_team_id],
                        )
                        .await?;
                    for tid in &team_ids {
                        client
                            .execute(
                                &format!(
                                    "INSERT INTO {cg_t} (team_id, owning_team_id) VALUES ($1, $2) ON CONFLICT DO NOTHING"
                                ),
                                &[tid, &owning_team_id],
                            )
                            .await?;
                    }
                    let audit_t = qualified(&tx.schema, "tf_audit_events");
                    let _ = client
                        .execute(
                            &format!(
                                "INSERT INTO {audit_t} (id, actor_id, operation, subject_id) VALUES ($1, $2, 'integration.creation-grants', $3)"
                            ),
                            &[&Uuid::new_v4(), &member.id, &owning_team_id],
                        )
                        .await;
                    Ok::<_, ApiError>(json!({
                        "owningTeamId": owning_team_id,
                        "teamIds": team_ids,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_integrations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let is_admin = is_admin(&member);
                    let int_t = qualified(&tx.schema, "tf_integrations");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, owning_team_id, name, enabled, generation, grants_version \
                                 FROM {int_t} WHERE deleted_at IS NULL ORDER BY name, id"
                            ),
                            &[],
                        )
                        .await?;
                    let mut integrations = Vec::new();
                    for row in rows {
                        let (meta, can_read, _, _) = load_integration_metadata(
                            client,
                            &tx.schema,
                            member.id,
                            is_admin,
                            &row,
                        )
                        .await?;
                        if can_read {
                            integrations.push(meta);
                        }
                    }
                    Ok::<_, ApiError>(json!({ "integrations": integrations }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn create_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let id = match body.get("id").and_then(Value::as_str) {
        Some(s) => parse_uuid(s, "id")?,
        None => Uuid::new_v4(),
    };
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 120)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "name is required"))?
        .to_string();
    let owning_team_id = body
        .get("owningTeamId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "owningTeamId is required"))?;
    let owning_team_id = parse_uuid(owning_team_id, "owningTeamId")?;
    let token = body
        .get("token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "token is required"))?
        .to_string();
    let repos_raw = body
        .get("repositories")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty() && a.len() <= 100)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "repositories is required"))?;
    let mut repos: Vec<(Uuid, String, String)> = Vec::with_capacity(repos_raw.len());
    for r in repos_raw {
        let rid = r
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::bad_request("invalid-request", "repository.id is required"))?;
        let rid = parse_uuid(rid, "repository.id")?;
        let owner = r
            .get("owner")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ApiError::bad_request("invalid-request", "repository.owner is required")
            })?
            .to_string();
        let repo = r
            .get("repo")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ApiError::bad_request("invalid-request", "repository.repo is required"))?
            .to_string();
        repos.push((rid, owner, repo));
    }
    let credential = encrypt_integration_token(wid, id, 1, &token)?;
    let token_hash = hex::encode(Sha256::digest(token.as_bytes()));
    let mut sorted_repos: Vec<Value> = repos
        .iter()
        .map(|(rid, owner, repo)| json!({ "id": rid, "owner": owner, "repo": repo }))
        .collect();
    sorted_repos.sort_by(|a, b| {
        a.get("id")
            .and_then(Value::as_str)
            .cmp(&b.get("id").and_then(Value::as_str))
    });
    let intent = json!({
        "name": name,
        "owningTeamId": owning_team_id,
        "repositories": sorted_repos,
        "tokenHash": token_hash,
    });
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let name = name.clone();
                let repos = repos.clone();
                let credential = credential.clone();
                let intent = intent.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let is_admin = is_admin(&member);
                    let int_t = qualified(&tx.schema, "tf_integrations");
                    let created_by = json!({
                        "kind": "human",
                        "userId": user_id,
                        "membershipId": member.id,
                    });
                    let existing = client
                        .query_opt(
                            &format!(
                                "SELECT creation_intent = $2::jsonb AND deleted_at IS NULL AS matches \
                                 FROM {int_t} WHERE id = $1"
                            ),
                            &[&id, &intent],
                        )
                        .await?;
                    if let Some(ex) = existing {
                        let matches: bool = ex.get(0);
                        if !matches {
                            return Err(ApiError::conflict("conflict", "integration id conflict"));
                        }
                        let row = client
                            .query_one(
                                &format!(
                                    "SELECT id, owning_team_id, name, enabled, generation, grants_version \
                                     FROM {int_t} WHERE id = $1 AND deleted_at IS NULL"
                                ),
                                &[&id],
                            )
                            .await?;
                        let (meta, _, _, _) = load_integration_metadata(
                            client,
                            &tx.schema,
                            member.id,
                            is_admin,
                            &row,
                        )
                        .await?;
                        return Ok::<_, ApiError>(meta);
                    }
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {int_t} (id, owning_team_id, name, credential, creation_intent, created_by) \
                                 VALUES ($1, $2, $3, $4, $5, $6)"
                            ),
                            &[&id, &owning_team_id, &name, &credential, &intent, &created_by],
                        )
                        .await?;
                    let ipg_t = qualified(&tx.schema, "tf_integration_person_grants");
                    for action in ["read", "use", "manage"] {
                        client
                            .execute(
                                &format!(
                                    "INSERT INTO {ipg_t} (integration_id, membership_id, permission) \
                                     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                                ),
                                &[&id, &member.id, &action],
                            )
                            .await?;
                    }
                    let src_t = qualified(&tx.schema, "tf_integration_sources");
                    for (rid, owner, repo) in &repos {
                        client
                            .execute(
                                &format!(
                                    "INSERT INTO {src_t} (id, integration_id, owner, repo) \
                                     VALUES ($1, $2, $3, $4)"
                                ),
                                &[rid, &id, owner, repo],
                            )
                            .await?;
                    }
                    let audit_t = qualified(&tx.schema, "tf_audit_events");
                    let _ = client
                        .execute(
                            &format!(
                                "INSERT INTO {audit_t} (id, actor_id, operation, subject_id) VALUES ($1, $2, 'integration.create', $3)"
                            ),
                            &[&Uuid::new_v4(), &member.id, &id],
                        )
                        .await;
                    let row = client
                        .query_one(
                            &format!(
                                "SELECT id, owning_team_id, name, enabled, generation, grants_version \
                                 FROM {int_t} WHERE id = $1"
                            ),
                            &[&id],
                        )
                        .await?;
                    let (meta, _, _, _) = load_integration_metadata(
                        client,
                        &tx.schema,
                        member.id,
                        is_admin,
                        &row,
                    )
                    .await?;
                    Ok::<_, ApiError>(meta)
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    load_integration_detail(client, &tx.schema, member.id, is_admin(&member), iid)
                        .await
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn rotate_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let expected_generation = body
        .get("expectedGeneration")
        .and_then(Value::as_i64)
        .filter(|g| *g >= 1 && *g <= 2_147_483_646)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "expectedGeneration is required"))?
        as i32;
    let token = body
        .get("token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "token is required"))?;
    let credential = encrypt_integration_token(wid, iid, expected_generation + 1, token)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let credential = credential.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let (_, _, can_manage) = integration_member_perms(
                        client,
                        &tx.schema,
                        member.id,
                        is_admin(&member),
                        iid,
                    )
                    .await?;
                    if !can_manage {
                        return Err(ApiError::not_found(
                            "integration-not-found",
                            "integration not found",
                        ));
                    }
                    let int_t = qualified(&tx.schema, "tf_integrations");
                    let changed = client
                        .execute(
                            &format!(
                                "UPDATE {int_t} SET generation = generation + 1, credential = $3 \
                                 WHERE id = $1 AND generation = $2 AND deleted_at IS NULL"
                            ),
                            &[&iid, &expected_generation, &credential],
                        )
                        .await?;
                    if changed == 0 {
                        return Err(ApiError::conflict(
                            "conflict",
                            "integration generation mismatch",
                        ));
                    }
                    let audit_t = qualified(&tx.schema, "tf_audit_events");
                    let _ = client
                        .execute(
                            &format!(
                                "INSERT INTO {audit_t} (id, actor_id, operation, subject_id) VALUES ($1, $2, 'integration.rotate', $3)"
                            ),
                            &[&Uuid::new_v4(), &member.id, &iid],
                        )
                        .await;
                    load_integration_detail(client, &tx.schema, member.id, is_admin(&member), iid)
                        .await
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn patch_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string());
    let enabled = body.get("enabled").and_then(Value::as_bool);
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let name = name.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let (_, _, can_manage) = integration_member_perms(
                        client,
                        &tx.schema,
                        member.id,
                        is_admin(&member),
                        iid,
                    )
                    .await?;
                    if !can_manage {
                        return Err(ApiError::not_found(
                            "integration-not-found",
                            "integration not found",
                        ));
                    }
                    let int_t = qualified(&tx.schema, "tf_integrations");
                    let changed = client
                        .execute(
                            &format!(
                                "UPDATE {int_t} SET name = COALESCE($2, name), enabled = COALESCE($3, enabled) \
                                 WHERE id = $1 AND deleted_at IS NULL"
                            ),
                            &[&iid, &name, &enabled],
                        )
                        .await?;
                    if changed == 0 {
                        return Err(ApiError::not_found(
                            "integration-not-found",
                            "integration not found",
                        ));
                    }
                    let audit_t = qualified(&tx.schema, "tf_audit_events");
                    let _ = client
                        .execute(
                            &format!(
                                "INSERT INTO {audit_t} (id, actor_id, operation, subject_id) VALUES ($1, $2, 'integration.update', $3)"
                            ),
                            &[&Uuid::new_v4(), &member.id, &iid],
                        )
                        .await;
                    load_integration_detail(client, &tx.schema, member.id, is_admin(&member), iid)
                        .await
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_integration_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let expected_version = body
        .get("expectedGrantsVersion")
        .and_then(Value::as_i64)
        .filter(|v| *v >= 1 && *v <= 2_147_483_646)
        .ok_or_else(|| {
            ApiError::bad_request("invalid-request", "expectedGrantsVersion is required")
        })? as i32;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let body = body.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let (_, _, can_manage) = integration_member_perms(
                        client,
                        &tx.schema,
                        member.id,
                        is_admin(&member),
                        iid,
                    )
                    .await?;
                    if !can_manage {
                        return Err(ApiError::not_found(
                            "integration-not-found",
                            "integration not found",
                        ));
                    }
                    let int_t = qualified(&tx.schema, "tf_integrations");
                    let changed = client
                        .execute(
                            &format!(
                                "UPDATE {int_t} SET grants_version = grants_version + 1 \
                                 WHERE id = $1 AND grants_version = $2 AND deleted_at IS NULL"
                            ),
                            &[&iid, &expected_version],
                        )
                        .await?;
                    if changed == 0 {
                        return Err(ApiError::conflict(
                            "conflict",
                            "integration grants version mismatch",
                        ));
                    }
                    let ig_t = qualified(&tx.schema, "tf_integration_grants");
                    let sg_t = qualified(&tx.schema, "tf_integration_source_grants");
                    let ipg_t = qualified(&tx.schema, "tf_integration_person_grants");
                    let spg_t = qualified(&tx.schema, "tf_integration_source_person_grants");

                    if let Some(grants) = body.get("grants").and_then(Value::as_array) {
                        client
                            .execute(
                                &format!("DELETE FROM {ig_t} WHERE integration_id = $1"),
                                &[&iid],
                            )
                            .await?;
                        for g in grants {
                            if let (Some(tid), Some(perms)) = (
                                g.get("teamId").and_then(Value::as_str),
                                g.get("permissions").and_then(Value::as_array),
                            ) {
                                let tid = parse_uuid(tid, "teamId")?;
                                for p in perms.iter().filter_map(Value::as_str) {
                                    client
                                        .execute(
                                            &format!(
                                                "INSERT INTO {ig_t} (integration_id, team_id, permission) \
                                                 VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                                            ),
                                            &[&iid, &tid, &p],
                                        )
                                        .await?;
                                }
                            }
                        }
                    }
                    if let Some(source_grants) = body.get("sourceGrants").and_then(Value::as_array)
                    {
                        client
                            .execute(
                                &format!(
                                    "DELETE FROM {sg_t} WHERE integration_id = $1 AND permission = 'github.issue.read'"
                                ),
                                &[&iid],
                            )
                            .await?;
                        for g in source_grants {
                            if let (Some(tid), Some(sid)) = (
                                g.get("teamId").and_then(Value::as_str),
                                g.get("sourceId").and_then(Value::as_str),
                            ) {
                                let tid = parse_uuid(tid, "teamId")?;
                                let sid = parse_uuid(sid, "sourceId")?;
                                client
                                    .execute(
                                        &format!(
                                            "INSERT INTO {sg_t} (integration_id, team_id, source_id) \
                                             VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                                        ),
                                        &[&iid, &tid, &sid],
                                    )
                                    .await?;
                            }
                        }
                    }
                    if let Some(person_grants) = body.get("personGrants").and_then(Value::as_array)
                    {
                        client
                            .execute(
                                &format!("DELETE FROM {ipg_t} WHERE integration_id = $1"),
                                &[&iid],
                            )
                            .await?;
                        for g in person_grants {
                            if let (Some(mid), Some(perms)) = (
                                g.get("memberId").and_then(Value::as_str),
                                g.get("permissions").and_then(Value::as_array),
                            ) {
                                let mid = parse_uuid(mid, "memberId")?;
                                for p in perms.iter().filter_map(Value::as_str) {
                                    client
                                        .execute(
                                            &format!(
                                                "INSERT INTO {ipg_t} (integration_id, membership_id, permission) \
                                                 VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                                            ),
                                            &[&iid, &mid, &p],
                                        )
                                        .await?;
                                }
                            }
                        }
                    }
                    if let Some(source_person_grants) =
                        body.get("sourcePersonGrants").and_then(Value::as_array)
                    {
                        client
                            .execute(
                                &format!(
                                    "DELETE FROM {spg_t} WHERE integration_id = $1 AND permission = 'github.issue.read'"
                                ),
                                &[&iid],
                            )
                            .await?;
                        for g in source_person_grants {
                            if let (Some(mid), Some(sid)) = (
                                g.get("memberId").and_then(Value::as_str),
                                g.get("sourceId").and_then(Value::as_str),
                            ) {
                                let mid = parse_uuid(mid, "memberId")?;
                                let sid = parse_uuid(sid, "sourceId")?;
                                client
                                    .execute(
                                        &format!(
                                            "INSERT INTO {spg_t} (integration_id, membership_id, source_id) \
                                             VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                                        ),
                                        &[&iid, &mid, &sid],
                                    )
                                    .await?;
                            }
                        }
                    }
                    let audit_t = qualified(&tx.schema, "tf_audit_events");
                    let _ = client
                        .execute(
                            &format!(
                                "INSERT INTO {audit_t} (id, actor_id, operation, subject_id) VALUES ($1, $2, 'integration.grants', $3)"
                            ),
                            &[&Uuid::new_v4(), &member.id, &iid],
                        )
                        .await;
                    load_integration_detail(client, &tx.schema, member.id, is_admin(&member), iid)
                        .await
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_integration_owner(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let owning_team_id = body
        .get("owningTeamId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "owningTeamId is required"))?;
    let owning_team_id = parse_uuid(owning_team_id, "owningTeamId")?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let (_, _, can_manage) = integration_member_perms(
                        client,
                        &tx.schema,
                        member.id,
                        is_admin(&member),
                        iid,
                    )
                    .await?;
                    if !can_manage {
                        return Err(ApiError::not_found(
                            "integration-not-found",
                            "integration not found",
                        ));
                    }
                    let int_t = qualified(&tx.schema, "tf_integrations");
                    let changed = client
                        .execute(
                            &format!(
                                "UPDATE {int_t} SET owning_team_id = $2 WHERE id = $1 AND deleted_at IS NULL"
                            ),
                            &[&iid, &owning_team_id],
                        )
                        .await?;
                    if changed == 0 {
                        return Err(ApiError::not_found(
                            "integration-not-found",
                            "integration not found",
                        ));
                    }
                    let audit_t = qualified(&tx.schema, "tf_audit_events");
                    let _ = client
                        .execute(
                            &format!(
                                "INSERT INTO {audit_t} (id, actor_id, operation, subject_id) VALUES ($1, $2, 'integration.transfer', $3)"
                            ),
                            &[&Uuid::new_v4(), &member.id, &iid],
                        )
                        .await;
                    load_integration_detail(client, &tx.schema, member.id, is_admin(&member), iid)
                        .await
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn delete_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let runtime = require_runtime(&state)?;

    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let (_, _, can_manage) = integration_member_perms(
                        client,
                        &tx.schema,
                        member.id,
                        is_admin(&member),
                        iid,
                    )
                    .await?;
                    if !can_manage {
                        return Err(ApiError::not_found(
                            "integration-not-found",
                            "integration not found",
                        ));
                    }
                    let int_t = qualified(&tx.schema, "tf_integrations");
                    let changed = client
                        .execute(
                            &format!(
                                "UPDATE {int_t} SET deleted_at = clock_timestamp(), enabled = false, credential = NULL \
                                 WHERE id = $1 AND deleted_at IS NULL"
                            ),
                            &[&iid],
                        )
                        .await?;
                    if changed == 0 {
                        return Err(ApiError::not_found(
                            "integration-not-found",
                            "integration not found",
                        ));
                    }
                    let audit_t = qualified(&tx.schema, "tf_audit_events");
                    let _ = client
                        .execute(
                            &format!(
                                "INSERT INTO {audit_t} (id, actor_id, operation, subject_id) VALUES ($1, $2, 'integration.remove', $3)"
                            ),
                            &[&Uuid::new_v4(), &member.id, &iid],
                        )
                        .await;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(json!({ "removed": true }))).into_response())
}

async fn read_integration_issue(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let integration_id = body
        .get("integrationId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "integrationId is required"))?;
    let integration_id = parse_uuid(integration_id, "integrationId")?;
    let source_id = body
        .get("sourceId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "sourceId is required"))?;
    let source_id = parse_uuid(source_id, "sourceId")?;
    let issue_number = body
        .get("issueNumber")
        .and_then(Value::as_i64)
        .filter(|n| *n > 0)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "issueNumber is required"))?;
    let runtime = require_runtime(&state)?;

    let (owner, repo, generation, credential) = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let int_t = qualified(&tx.schema, "tf_integrations");
                    let src_t = qualified(&tx.schema, "tf_integration_sources");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT enabled, generation, credential FROM {int_t} WHERE id = $1 AND deleted_at IS NULL"
                            ),
                            &[&integration_id],
                        )
                        .await?
                        .ok_or_else(|| {
                            ApiError::not_found("integration-not-found", "integration not found")
                        })?;
                    let enabled: bool = row.get("enabled");
                    let (_, can_use, _) = integration_member_perms(
                        client,
                        &tx.schema,
                        member.id,
                        is_admin(&member),
                        integration_id,
                    )
                    .await?;
                    if !enabled || !can_use {
                        return Err(ApiError::not_found(
                            "integration-not-found",
                            "integration not found",
                        ));
                    }
                    let src = client
                        .query_opt(
                            &format!(
                                "SELECT owner, repo FROM {src_t} WHERE integration_id = $1 AND id = $2"
                            ),
                            &[&integration_id, &source_id],
                        )
                        .await?
                        .ok_or_else(|| {
                            ApiError::not_found("integration-not-found", "source not found")
                        })?;
                    let credential: Value = row.get::<_, Option<Value>>("credential").ok_or_else(
                        || {
                            ApiError::service_unavailable(
                                "credential-unavailable",
                                "integration credential missing",
                            )
                        },
                    )?;
                    Ok::<_, ApiError>((
                        src.get::<_, String>("owner"),
                        src.get::<_, String>("repo"),
                        row.get::<_, i32>("generation"),
                        credential,
                    ))
                })
            },
        )
        .await?;

    let token = decrypt_integration_token(wid, integration_id, generation, &credential)?;
    let url = format!("https://api.github.com/repos/{owner}/{repo}/issues/{issue_number}");
    let resp = reqwest::Client::new()
        .get(&url)
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "tulipfarm-api")
        .send()
        .await
        .map_err(|_| {
            ApiError::service_unavailable("provider-retryable", "GitHub request failed")
        })?;
    if !resp.status().is_success() {
        return Err(ApiError::bad_request(
            "provider-failed",
            format!("GitHub returned HTTP {}", resp.status().as_u16()),
        ));
    }
    let issue: Value = resp
        .json()
        .await
        .map_err(|_| ApiError::bad_request("provider-failed", "invalid GitHub issue JSON"))?;
    Ok((
        StatusCode::OK,
        Json(json!({
            "number": issue.get("number").and_then(Value::as_i64).unwrap_or(issue_number),
            "title": issue.get("title").and_then(Value::as_str).unwrap_or_default(),
            "body": issue.get("body").and_then(Value::as_str).unwrap_or_default(),
            "state": if issue.get("state").and_then(Value::as_str) == Some("closed") { "closed" } else { "open" },
            "url": issue.get("html_url").and_then(Value::as_str).unwrap_or(&url),
        })),
    )
        .into_response())
}

async fn get_google_availability(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let _user_id = require_session_user(&state, &headers).await?;
    let configured = std::env::var("GOOGLE_CLIENT_ID")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    Ok((StatusCode::OK, Json(json!({ "configured": configured }))).into_response())
}

fn google_oauth_config(state: &AppState) -> Result<(String, String, String), ApiError> {
    let client_id = std::env::var("GOOGLE_WORKSPACE_CLIENT_ID")
        .or_else(|_| std::env::var("GOOGLE_CLIENT_ID"))
        .unwrap_or_default();
    let client_secret = std::env::var("GOOGLE_WORKSPACE_CLIENT_SECRET")
        .or_else(|_| std::env::var("GOOGLE_CLIENT_SECRET"))
        .unwrap_or_default();
    if client_id.trim().is_empty() || client_secret.trim().is_empty() {
        return Err(ApiError::bad_request(
            "google-not-configured",
            "GOOGLE_WORKSPACE_CLIENT_ID and GOOGLE_WORKSPACE_CLIENT_SECRET must be configured",
        ));
    }
    let redirect_uri = std::env::var("GOOGLE_WORKSPACE_REDIRECT_URI")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            format!(
                "{}/v1/google-workspace/callback",
                state.config.web_origin.trim_end_matches('/')
            )
        });
    Ok((
        client_id.trim().to_string(),
        client_secret.trim().to_string(),
        redirect_uri.trim().to_string(),
    ))
}

fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

fn random_url_token(len_bytes: usize) -> String {
    let mut buf = vec![0u8; len_bytes];
    rand::rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

fn pkce_challenge(verifier: &str) -> String {
    let mut h = Sha256::new();
    h.update(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(h.finalize())
}

fn google_aad(
    purpose: &str,
    workspace_id: Uuid,
    integration_id: Uuid,
    user_id: &str,
    membership_id: Uuid,
    account_id: Option<&str>,
    generation: i32,
) -> Result<Vec<u8>, ApiError> {
    serde_json::to_vec(&json!([
        "google-workspace",
        purpose,
        workspace_id.to_string(),
        integration_id.to_string(),
        user_id,
        membership_id.to_string(),
        account_id,
        generation,
    ]))
    .map_err(|e| ApiError::internal(e.to_string()))
}

fn google_scopes_for_app(app: Option<&str>) -> Vec<&'static str> {
    let mut scopes = vec!["openid", "https://www.googleapis.com/auth/userinfo.email"];
    match app {
        Some("gmail") => {
            scopes.push("https://www.googleapis.com/auth/gmail.modify");
            scopes.push("https://www.googleapis.com/auth/gmail.send");
        }
        Some("calendar") => scopes.push("https://www.googleapis.com/auth/calendar"),
        Some("drive") => scopes.push("https://www.googleapis.com/auth/drive"),
        Some("sheets") => scopes.push("https://www.googleapis.com/auth/spreadsheets"),
        Some("docs") => scopes.push("https://www.googleapis.com/auth/documents"),
        Some("slides") => scopes.push("https://www.googleapis.com/auth/presentations"),
        _ => {
            scopes.extend([
                "https://www.googleapis.com/auth/gmail.modify",
                "https://www.googleapis.com/auth/gmail.send",
                "https://www.googleapis.com/auth/calendar",
                "https://www.googleapis.com/auth/drive",
                "https://www.googleapis.com/auth/spreadsheets",
                "https://www.googleapis.com/auth/documents",
                "https://www.googleapis.com/auth/presentations",
            ]);
        }
    }
    scopes
}

fn google_redirect(base: &str, outcome: &str, workspace_id: Option<&str>) -> Response {
    let mut url = format!(
        "{}/google-workspace/callback?outcome={}",
        base.trim_end_matches('/'),
        outcome
    );
    if let Some(wid) = workspace_id {
        url.push_str("&workspaceId=");
        url.push_str(wid);
    }
    Redirect::to(&url).into_response()
}

async fn google_oauth_callback(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let base = state.config.web_origin.trim_end_matches('/').to_string();
    let Some(raw_state) = query.state.as_deref().filter(|s| !s.is_empty()) else {
        return google_redirect(&base, "invalid-state", None);
    };
    let wid_part = raw_state.split('.').next().unwrap_or("");
    let Ok(wid) = Uuid::parse_str(wid_part) else {
        return google_redirect(&base, "invalid-state", None);
    };
    let wid_str = wid.to_string();
    if query.error.is_some() {
        return google_redirect(&base, "consent-denied", Some(&wid_str));
    }
    let Some(code) = query.code.as_deref().filter(|s| !s.is_empty()) else {
        return google_redirect(&base, "invalid-state", Some(&wid_str));
    };
    let Ok(user_id) = require_session_user(&state, &headers).await else {
        return google_redirect(&base, "invalid-state", Some(&wid_str));
    };
    let Ok((client_id, client_secret, redirect_uri)) = google_oauth_config(&state) else {
        return google_redirect(&base, "not-configured", Some(&wid_str));
    };
    let Ok(runtime) = require_runtime(&state) else {
        return google_redirect(&base, "provider-unavailable", Some(&wid_str));
    };
    let Ok(keyring) = parse_keyring_from_env("INTEGRATION_CREDENTIAL") else {
        return google_redirect(&base, "credential-unavailable", Some(&wid_str));
    };

    let state_hash = sha256_hex(raw_state);
    let claimed = runtime
        .transaction_try(
            &wid_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let state_hash = state_hash.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let states_t = qualified(&tx.schema, "tf_google_oauth_states");
                    let conns_t = qualified(&tx.schema, "tf_google_integrations");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT s.integration_id, s.generation, s.verifier, c.account_id, c.user_id \
                                 FROM {states_t} s \
                                 JOIN {conns_t} c ON c.id = s.integration_id \
                                 WHERE s.state_hash = $1 AND s.expires_at > clock_timestamp() AND c.membership_id = $2"
                            ),
                            &[&state_hash, &member.id],
                        )
                        .await?
                        .ok_or_else(|| ApiError::bad_request("invalid-state", "invalid oauth state"))?;
                    let integration_id: Uuid = row.get("integration_id");
                    let generation: i32 = row.get("generation");
                    let verifier_env: Value = row.get("verifier");
                    let existing_account_id: Option<String> = row.get("account_id");
                    let conn_user_id: String = row.get("user_id");
                    client
                        .execute(
                            &format!("DELETE FROM {states_t} WHERE integration_id = $1"),
                            &[&integration_id],
                        )
                        .await?;
                    Ok::<_, ApiError>((
                        integration_id,
                        generation,
                        verifier_env,
                        existing_account_id,
                        conn_user_id,
                        member.id,
                    ))
                })
            },
        )
        .await;

    let Ok((
        integration_id,
        generation,
        verifier_env,
        existing_account_id,
        conn_user_id,
        membership_id,
    )) = claimed
    else {
        return google_redirect(&base, "invalid-state", Some(&wid_str));
    };

    let Ok(pkce_aad) = google_aad(
        "pkce",
        wid,
        integration_id,
        &conn_user_id,
        membership_id,
        existing_account_id.as_deref(),
        generation,
    ) else {
        return google_redirect(&base, "credential-unavailable", Some(&wid_str));
    };
    let Ok(envelope) = serde_json::from_value::<tulipfarm_keyring::CompactEnvelope>(verifier_env)
    else {
        return google_redirect(&base, "invalid-state", Some(&wid_str));
    };
    let Ok(verifier) = decrypt_compact(&keyring, &envelope, &pkce_aad) else {
        return google_redirect(&base, "invalid-state", Some(&wid_str));
    };

    let http = reqwest::Client::new();
    let token_resp = http
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("code", code),
            ("code_verifier", verifier.as_str()),
            ("redirect_uri", redirect_uri.as_str()),
            ("grant_type", "authorization_code"),
        ])
        .send()
        .await;
    let Ok(token_resp) = token_resp else {
        return google_redirect(&base, "provider-unavailable", Some(&wid_str));
    };
    if !token_resp.status().is_success() {
        return google_redirect(&base, "provider-unavailable", Some(&wid_str));
    }
    let Ok(token_json) = token_resp.json::<Value>().await else {
        return google_redirect(&base, "provider-unavailable", Some(&wid_str));
    };
    let Some(access_token) = token_json.get("access_token").and_then(Value::as_str) else {
        return google_redirect(&base, "provider-unavailable", Some(&wid_str));
    };
    let refresh_token = token_json
        .get("refresh_token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let expires_in = token_json
        .get("expires_in")
        .and_then(Value::as_i64)
        .unwrap_or(3600);
    let scopes: Vec<String> = token_json
        .get("scope")
        .and_then(Value::as_str)
        .map(|s| s.split_whitespace().map(String::from).collect())
        .unwrap_or_default();

    let userinfo_resp = http
        .get("https://openidconnect.googleapis.com/v1/userinfo")
        .bearer_auth(access_token)
        .send()
        .await;
    let Ok(userinfo_resp) = userinfo_resp else {
        return google_redirect(&base, "provider-unavailable", Some(&wid_str));
    };
    let Ok(userinfo) = userinfo_resp.json::<Value>().await else {
        return google_redirect(&base, "provider-unavailable", Some(&wid_str));
    };
    let Some(sub) = userinfo.get("sub").and_then(Value::as_str) else {
        return google_redirect(&base, "provider-unavailable", Some(&wid_str));
    };
    let Some(email) = userinfo.get("email").and_then(Value::as_str) else {
        return google_redirect(&base, "provider-unavailable", Some(&wid_str));
    };

    let now_ms = Utc::now().timestamp_millis();
    let bundle = json!({
        "accessToken": access_token,
        "refreshToken": if refresh_token.is_empty() { access_token } else { refresh_token.as_str() },
        "expiresAt": now_ms + expires_in * 1000,
        "refreshExpiresAt": Value::Null,
    });
    let Ok(bundle_str) = serde_json::to_string(&bundle) else {
        return google_redirect(&base, "provider-unavailable", Some(&wid_str));
    };
    let Ok(tok_aad) = google_aad(
        "tokens",
        wid,
        integration_id,
        &conn_user_id,
        membership_id,
        Some(sub),
        generation,
    ) else {
        return google_redirect(&base, "credential-unavailable", Some(&wid_str));
    };
    let Ok(enc_env) = encrypt_compact(&keyring, &bundle_str, &tok_aad) else {
        return google_redirect(&base, "credential-unavailable", Some(&wid_str));
    };
    let Ok(cred_val) = serde_json::to_value(enc_env) else {
        return google_redirect(&base, "credential-unavailable", Some(&wid_str));
    };

    let sub_owned = sub.to_string();
    let email_owned = email.to_string();
    let saved = runtime
        .transaction_try(
            &wid_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let sub_owned = sub_owned.clone();
                let email_owned = email_owned.clone();
                let scopes = scopes.clone();
                let cred_val = cred_val.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    let conns_t = qualified(&tx.schema, "tf_google_integrations");
                    client
                        .execute(
                            &format!(
                                "UPDATE {conns_t} \
                                 SET status = 'connected', account_id = $2, email = $3, \
                                     scopes = $4, credential = $5 \
                                 WHERE id = $1 AND generation = $6"
                            ),
                            &[
                                &integration_id,
                                &sub_owned,
                                &email_owned,
                                &scopes,
                                &cred_val,
                                &generation,
                            ],
                        )
                        .await?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await;

    if saved.is_ok() {
        google_redirect(&base, "connected", Some(&wid_str))
    } else {
        google_redirect(&base, "provider-unavailable", Some(&wid_str))
    }
}

async fn get_google_workspace(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let conns_t = qualified(&tx.schema, "tf_google_integrations");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, status, account_id, email, scopes, generation FROM {conns_t} WHERE membership_id = $1 ORDER BY (status = 'connected') DESC, id ASC LIMIT 1"
                            ),
                            &[&member.id],
                        )
                        .await?;
                    match row {
                        Some(r) => {
                            let status: String = r.get("status");
                            let account_id: Option<String> = r.get("account_id");
                            let email: Option<String> = r.get("email");
                            if status == "connected" || status == "reconnect-required" {
                                Ok::<_, ApiError>(json!({
                                    "status": status,
                                    "integrationId": r.get::<_, Uuid>("id"),
                                    "generation": r.get::<_, i32>("generation").max(1),
                                    "accountId": account_id.unwrap_or_default(),
                                    "email": email.unwrap_or_default(),
                                    "scopes": r.get::<_, Vec<String>>("scopes"),
                                }))
                            } else {
                                Ok(json!({ "status": "disconnected" }))
                            }
                        }
                        None => Ok(json!({ "status": "disconnected" })),
                    }
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_google_accounts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let is_admin = member.role == tulipfarm_access::WorkspaceRole::Admin;
                    let conns_t = qualified(&tx.schema, "tf_google_integrations");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, membership_id, ownership, status, account_id, email, label, scopes, generation, grants_version FROM {conns_t} ORDER BY id ASC"
                            ),
                            &[],
                        )
                        .await?;
                    let accounts: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            let owner_id: Uuid = r.get("membership_id");
                            let ownership: String = r.get("ownership");
                            let can_manage = owner_id == member.id || (ownership == "shared" && is_admin);
                            let mut obj = json!({
                                "integrationId": r.get::<_, Uuid>("id"),
                                "ownership": ownership,
                                "status": r.get::<_, String>("status"),
                                "generation": r.get::<_, i32>("generation").max(1),
                                "grantsVersion": r.get::<_, i32>("grants_version").max(1),
                                "scopes": r.get::<_, Vec<String>>("scopes"),
                                "canUse": owner_id == member.id || is_admin,
                                "canManage": can_manage,
                            });
                            if let Some(map) = obj.as_object_mut() {
                                if let Some(aid) = r.get::<_, Option<String>>("account_id") {
                                    map.insert("accountId".into(), json!(aid));
                                }
                                if let Some(email) = r.get::<_, Option<String>>("email") {
                                    map.insert("email".into(), json!(email));
                                }
                                if let Some(label) = r.get::<_, Option<String>>("label") {
                                    map.insert("label".into(), json!(label));
                                }
                            }
                            obj
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "accounts": accounts }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn begin_google_workspace(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let (client_id, _client_secret, redirect_uri) = google_oauth_config(&state)?;
    let keyring = parse_keyring_from_env("INTEGRATION_CREDENTIAL").map_err(|_| {
        ApiError::service_unavailable(
            "credential-unavailable",
            "Integration credential encryption is not configured",
        )
    })?;
    let app_opt = body.get("app").and_then(Value::as_str).map(String::from);
    let ownership = body
        .get("ownership")
        .and_then(Value::as_str)
        .filter(|s| *s == "personal" || *s == "shared")
        .unwrap_or("personal")
        .to_string();
    let label = body
        .get("label")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let existing_id = body
        .get("integrationId")
        .and_then(Value::as_str)
        .map(|s| parse_uuid(s, "integrationId"))
        .transpose()?;

    let oauth_state = format!("{}.{}", wid, random_url_token(24));
    let state_hash = sha256_hex(&oauth_state);
    let session_hash = sha256_hex(&user_id);
    let verifier = random_url_token(32);
    let challenge = pkce_challenge(&verifier);
    let scopes = google_scopes_for_app(app_opt.as_deref());
    let scope_str = scopes.join(" ");

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let client_id = client_id.clone();
                let redirect_uri = redirect_uri.clone();
                let oauth_state = oauth_state.clone();
                let state_hash = state_hash.clone();
                let session_hash = session_hash.clone();
                let verifier = verifier.clone();
                let challenge = challenge.clone();
                let scope_str = scope_str.clone();
                let ownership = ownership.clone();
                let label = label.clone();
                let keyring = keyring.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let conns_t = qualified(&tx.schema, "tf_google_integrations");
                    let states_t = qualified(&tx.schema, "tf_google_oauth_states");

                    let (integration_id, generation, existing_account_id) =
                        if let Some(iid) = existing_id {
                            let row = client
                                .query_opt(
                                    &format!(
                                        "UPDATE {conns_t} SET generation = generation + 1 \
                                         WHERE id = $1 AND membership_id = $2 \
                                         RETURNING generation, account_id"
                                    ),
                                    &[&iid, &member.id],
                                )
                                .await?
                                .ok_or_else(|| {
                                    ApiError::not_found("not-found", "Google account not found")
                                })?;
                            (
                                iid,
                                row.get::<_, i32>("generation"),
                                row.get::<_, Option<String>>("account_id"),
                            )
                        } else {
                            let iid = Uuid::new_v4();
                            client
                                .execute(
                                    &format!(
                                        "INSERT INTO {conns_t} \
                                         (id, user_id, membership_id, generation, status, ownership, label) \
                                         VALUES ($1, $2, $3, 1, 'disconnected', $4, $5)"
                                    ),
                                    &[&iid, &user_id, &member.id, &ownership, &label],
                                )
                                .await?;
                            (iid, 1, None)
                        };

                    let aad = google_aad(
                        "pkce",
                        wid,
                        integration_id,
                        &user_id,
                        member.id,
                        existing_account_id.as_deref(),
                        generation,
                    )?;
                    let enc_verifier = encrypt_compact(&keyring, &verifier, &aad).map_err(|_| {
                        ApiError::service_unavailable(
                            "credential-unavailable",
                            "Failed to encrypt OAuth verifier",
                        )
                    })?;
                    let verifier_val =
                        serde_json::to_value(enc_verifier).map_err(|e| ApiError::internal(e.to_string()))?;
                    let expires_at = Utc::now() + Duration::minutes(15);
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {states_t} \
                                 (integration_id, state_hash, session_hash, generation, verifier, expires_at) \
                                 VALUES ($1, $2, $3, $4, $5, $6) \
                                 ON CONFLICT (integration_id) DO UPDATE SET \
                                 state_hash = EXCLUDED.state_hash, session_hash = EXCLUDED.session_hash, \
                                 generation = EXCLUDED.generation, verifier = EXCLUDED.verifier, \
                                 expires_at = EXCLUDED.expires_at"
                            ),
                            &[
                                &integration_id,
                                &state_hash,
                                &session_hash,
                                &generation,
                                &verifier_val,
                                &expires_at,
                            ],
                        )
                        .await?;

                    let mut url = Url::parse("https://accounts.google.com/o/oauth2/v2/auth")
                        .map_err(|e| ApiError::internal(e.to_string()))?;
                    url.query_pairs_mut()
                        .append_pair("client_id", &client_id)
                        .append_pair("redirect_uri", &redirect_uri)
                        .append_pair("response_type", "code")
                        .append_pair("scope", &scope_str)
                        .append_pair("access_type", "offline")
                        .append_pair("prompt", "consent")
                        .append_pair("include_granted_scopes", "true")
                        .append_pair("code_challenge", &challenge)
                        .append_pair("code_challenge_method", "S256")
                        .append_pair("state", &oauth_state);

                    Ok::<_, ApiError>(json!({
                        "integrationId": integration_id,
                        "authorizationUrl": url.to_string(),
                        "state": oauth_state,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn disconnect_google_workspace(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let conns_t = qualified(&tx.schema, "tf_google_connections");
                    client
                        .execute(
                            &format!(
                                "UPDATE {conns_t} SET status = 'disconnected', credential = NULL, scopes = '{{}}', generation = generation + 1 WHERE membership_id = $1"
                            ),
                            &[&member.id],
                        )
                        .await?;
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(json!({ "disconnected": true }))).into_response())
}

async fn delete_google_account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let runtime = require_runtime(&state)?;

    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    let conns_t = qualified(&tx.schema, "tf_google_connections");
                    let updated = client
                        .execute(
                            &format!(
                                "UPDATE {conns_t} SET status = 'disconnected', credential = NULL, scopes = '{{}}', generation = generation + 1 WHERE id = $1"
                            ),
                            &[&iid],
                        )
                        .await?;
                    if updated == 0 {
                        return Err(ApiError::not_found("not-found", format!("google account {iid} not found")));
                    }
                    Ok::<_, ApiError>(())
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(json!({ "disconnected": true }))).into_response())
}

async fn get_google_account_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    let grants_t = qualified(&tx.schema, "tf_google_grants");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT grantee, membership_id, team_id, role, created_at FROM {grants_t} WHERE integration_id = $1 ORDER BY created_at ASC"
                            ),
                            &[&iid],
                        )
                        .await?;
                    let grants: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "grantee": r.get::<_, String>("grantee"),
                                "membershipId": r.get::<_, Option<Uuid>>("membership_id"),
                                "teamId": r.get::<_, Option<Uuid>>("team_id"),
                                "role": r.get::<_, String>("role"),
                                "createdAt": r.get::<_, DateTime<Utc>>("created_at").to_rfc3339(),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "integrationId": iid, "grants": grants }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_google_account_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let expected_version = body
        .get("expectedGrantsVersion")
        .and_then(Value::as_i64)
        .map(|v| v as i32);
    let grants_arr = body
        .get("grants")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let grants_arr = grants_arr.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let conns_t = qualified(&tx.schema, "tf_google_integrations");
                    let grants_t = qualified(&tx.schema, "tf_google_grants");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT membership_id, grants_version FROM {conns_t} WHERE id = $1"
                            ),
                            &[&iid],
                        )
                        .await?
                        .ok_or_else(|| {
                            ApiError::not_found("not-found", "Google account not found")
                        })?;
                    let owner_mid: Uuid = row.get("membership_id");
                    let current_ver: i32 = row.get("grants_version");
                    if owner_mid != member.id && !is_admin(&member) {
                        let has_manage = client
                            .query_opt(
                                &format!(
                                    "SELECT 1 FROM {grants_t} \
                                     WHERE integration_id = $1 AND membership_id = $2 AND role = 'manage'"
                                ),
                                &[&iid, &member.id],
                            )
                            .await?
                            .is_some();
                        if !has_manage {
                            return Err(ApiError::forbidden("forbidden", "cannot manage grants"));
                        }
                    }
                    if let Some(exp) = expected_version
                        && exp != current_ver
                    {
                        return Err(ApiError::conflict("conflict", "grantsVersion mismatch"));
                    }
                    let next_ver = current_ver + 1;
                    client
                        .execute(
                            &format!(
                                "UPDATE {conns_t} SET grants_version = $2 WHERE id = $1"
                            ),
                            &[&iid, &next_ver],
                        )
                        .await?;
                    client
                        .execute(
                            &format!("DELETE FROM {grants_t} WHERE integration_id = $1"),
                            &[&iid],
                        )
                        .await?;
                    for g in &grants_arr {
                        let role = g.get("role").and_then(Value::as_str).unwrap_or("use");
                        if role != "use" && role != "manage" {
                            return Err(ApiError::bad_request(
                                "invalid-request",
                                "role must be use or manage",
                            ));
                        }
                        let kind = g
                            .get("kind")
                            .or_else(|| g.get("granteeKind"))
                            .and_then(Value::as_str)
                            .unwrap_or("workspace");
                        let (grantee, mid, tid): (String, Option<Uuid>, Option<Uuid>) = match kind {
                            "workspace" => ("workspace".to_string(), None, None),
                            "member" => {
                                let id_str = g
                                    .get("memberId")
                                    .or_else(|| g.get("membershipId"))
                                    .or_else(|| g.get("id"))
                                    .and_then(Value::as_str)
                                    .ok_or_else(|| {
                                        ApiError::bad_request(
                                            "invalid-request",
                                            "memberId is required",
                                        )
                                    })?;
                                let mid = parse_uuid(id_str, "memberId")?;
                                (format!("member:{mid}"), Some(mid), None)
                            }
                            "team" => {
                                let id_str = g
                                    .get("teamId")
                                    .or_else(|| g.get("id"))
                                    .and_then(Value::as_str)
                                    .ok_or_else(|| {
                                        ApiError::bad_request(
                                            "invalid-request",
                                            "teamId is required",
                                        )
                                    })?;
                                let tid = parse_uuid(id_str, "teamId")?;
                                (format!("team:{tid}"), None, Some(tid))
                            }
                            _ => {
                                return Err(ApiError::bad_request(
                                    "invalid-request",
                                    "invalid grantee kind",
                                ));
                            }
                        };
                        client
                            .execute(
                                &format!(
                                    "INSERT INTO {grants_t} \
                                     (integration_id, grantee, membership_id, team_id, role, granted_by) \
                                     VALUES ($1, $2, $3, $4, $5, $6) \
                                     ON CONFLICT (integration_id, grantee) DO UPDATE SET role = EXCLUDED.role"
                                ),
                                &[&iid, &grantee, &mid, &tid, &role, &member.id],
                            )
                            .await?;
                    }
                    let rows = client
                        .query(
                            &format!(
                                "SELECT grantee, membership_id, team_id, role FROM {grants_t} \
                                 WHERE integration_id = $1 ORDER BY grantee"
                            ),
                            &[&iid],
                        )
                        .await?;
                    let saved: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            let mid: Option<Uuid> = r.get("membership_id");
                            let tid: Option<Uuid> = r.get("team_id");
                            let role: String = r.get("role");
                            if let Some(m) = mid {
                                json!({ "kind": "member", "membershipId": m, "role": role })
                            } else if let Some(t) = tid {
                                json!({ "kind": "team", "teamId": t, "role": role })
                            } else {
                                json!({ "kind": "workspace", "role": role })
                            }
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({
                        "integrationId": iid,
                        "grantsVersion": next_ver,
                        "grants": saved,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn google_files_list(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "files": [], "nextPageToken": null }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn google_files_metadata(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Err::<Value, ApiError>(ApiError::bad_request(
                        "google-disconnected",
                        "Connect a Google Workspace account to read file metadata",
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn google_files_content(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Err::<Value, ApiError>(ApiError::bad_request(
                        "google-disconnected",
                        "Connect a Google Workspace account to read file content",
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn google_operations_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "operations": [] }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn google_operations_read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Err::<Value, ApiError>(ApiError::bad_request(
                        "google-disconnected",
                        "Connect a Google Workspace account to execute read operations",
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn list_google_proposals(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let proposals_t = qualified(&tx.schema, "tf_google_proposals");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, command_id, integration_id, account_id, operation FROM {proposals_t} WHERE membership_id = $1 ORDER BY id DESC LIMIT 100"
                            ),
                            &[&member.id],
                        )
                        .await?;
                    let proposals: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "commandId": r.get::<_, Uuid>("command_id"),
                                "connectionId": r.get::<_, Uuid>("integration_id"),
                                "accountId": r.get::<_, String>("account_id"),
                                "operation": r.get::<_, Value>("operation"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "proposals": proposals }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn create_google_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Err::<Value, ApiError>(ApiError::bad_request(
                        "google-disconnected",
                        "Connect a Google Workspace account to create proposals",
                    ))
                })
            },
        )
        .await?;

    unreachable!()
}

async fn get_google_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, proposal_id)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let pid = parse_uuid(&proposal_id, "proposalId")?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let proposals_t = qualified(&tx.schema, "tf_google_proposals");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, command_id, integration_id, account_id, operation FROM {proposals_t} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&pid, &member.id],
                        )
                        .await?;
                    let Some(r) = row else {
                        return Err(ApiError::not_found("not-found", format!("google proposal {pid} not found")));
                    };
                    Ok::<_, ApiError>(json!({
                        "id": r.get::<_, Uuid>("id"),
                        "commandId": r.get::<_, Uuid>("command_id"),
                        "connectionId": r.get::<_, Uuid>("integration_id"),
                        "accountId": r.get::<_, String>("account_id"),
                        "operation": r.get::<_, Value>("operation"),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn decide_google_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, proposal_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let pid = parse_uuid(&proposal_id, "proposalId")?;
    let decision = body
        .get("decision")
        .and_then(Value::as_str)
        .unwrap_or("reject")
        .to_string();
    if decision != "approve" && decision != "reject" {
        return Err(ApiError::bad_request(
            "invalid-decision",
            "decision must be approve or reject",
        ));
    }
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let decision = decision.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let proposals_t = qualified(&tx.schema, "tf_google_proposals");
                    let decisions_t = qualified(&tx.schema, "tf_google_decisions");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT digest FROM {proposals_t} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&pid, &member.id],
                        )
                        .await?;
                    let Some(r) = row else {
                        return Err(ApiError::not_found("not-found", format!("google proposal {pid} not found")));
                    };
                    let digest: String = r.get("digest");
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {decisions_t} (proposal_id, membership_id, digest, decision) VALUES ($1, $2, $3, $4) ON CONFLICT (proposal_id) DO NOTHING"
                            ),
                            &[&pid, &member.id, &digest, &decision],
                        )
                        .await?;
                    Ok::<_, ApiError>(json!({ "proposalId": pid, "decision": decision }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn execute_google_proposal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, proposal_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let pid = parse_uuid(&proposal_id, "proposalId")?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let receipts_t = qualified(&tx.schema, "tf_google_receipts");
                    let proposals_t = qualified(&tx.schema, "tf_google_proposals");
                    let exists = client
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {proposals_t} WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&pid, &member.id],
                        )
                        .await?;
                    if exists.is_none() {
                        return Err(ApiError::not_found("not-found", format!("google proposal {pid} not found")));
                    }
                    let receipt = client
                        .query_opt(
                            &format!(
                                "SELECT status, result, error FROM {receipts_t} WHERE proposal_id = $1"
                            ),
                            &[&pid],
                        )
                        .await?;
                    match receipt {
                        Some(r) => Ok::<_, ApiError>(json!({
                            "proposalId": pid,
                            "status": r.get::<_, String>("status"),
                            "result": r.get::<_, Option<Value>>("result"),
                            "error": r.get::<_, Option<String>>("error"),
                        })),
                        None => Ok(json!({ "proposalId": pid, "status": "executing" })),
                    }
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_google_heartbeat(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let hb_t = qualified(&tx.schema, "tf_google_heartbeats");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT id, integration_id, account_id, revision, settings FROM {hb_t} WHERE membership_id = $1 ORDER BY revision DESC LIMIT 1"
                            ),
                            &[&member.id],
                        )
                        .await?;
                    match row {
                        Some(r) => Ok::<_, ApiError>(json!({
                            "enabled": true,
                            "id": r.get::<_, Uuid>("id"),
                            "connectionId": r.get::<_, Uuid>("integration_id"),
                            "accountId": r.get::<_, String>("account_id"),
                            "revision": r.get::<_, i32>("revision"),
                            "settings": r.get::<_, Value>("settings"),
                        })),
                        None => Ok(json!({ "enabled": false, "settings": null })),
                    }
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn save_google_heartbeat(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let body = body.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({
                        "enabled": body.get("enabled").and_then(Value::as_bool).unwrap_or(false),
                        "settings": body.get("settings").cloned().unwrap_or(Value::Null),
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_google_heartbeat_results(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;
                    let items_t = qualified(&tx.schema, "tf_google_heartbeat_items");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT id, heartbeat_id, message_id, revision FROM {items_t} WHERE membership_id = $1 ORDER BY id DESC LIMIT 100"
                            ),
                            &[&member.id],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "heartbeatId": r.get::<_, Uuid>("heartbeat_id"),
                                "messageId": r.get::<_, String>("message_id"),
                                "revision": r.get::<_, i32>("revision"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "items": items }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn retry_google_heartbeat(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    Ok::<_, ApiError>(json!({ "retried": true }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn put_file_google_copy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, file_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let fid = parse_uuid(&file_id, "fileId")?;
    let runtime = require_runtime(&state)?;

    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;
                    let files_t = qualified(&tx.schema, "tf_files");
                    let exists = client
                        .query_opt(
                            &format!("SELECT id, name FROM {files_t} WHERE id = $1 AND trashed_at IS NULL"),
                            &[&fid],
                        )
                        .await?;
                    let Some(r) = exists else {
                        return Err(ApiError::not_found("not-found", format!("file {fid} not found")));
                    };
                    Ok::<_, ApiError>(json!({
                        "fileId": r.get::<_, Uuid>("id"),
                        "name": r.get::<_, String>("name"),
                        "copied": false,
                    }))
                })
            },
        )
        .await?;

    Ok((StatusCode::OK, Json(payload)).into_response())
}
