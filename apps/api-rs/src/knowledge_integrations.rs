//! Parity Wave 3: Full Postgres-backed Knowledge Connectors for Atlassian (11), GitHub (11),
//! Google (10), and Slack (10) — 42 routes total.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};

#[derive(Clone, Copy, Debug)]
enum Provider {
    Atlassian,
    Github,
    Google,
    Slack,
}

impl Provider {
    const fn slug(self) -> &'static str {
        match self {
            Self::Atlassian => "atlassian",
            Self::Github => "github",
            Self::Google => "google",
            Self::Slack => "slack",
        }
    }

    const fn sources_table(self) -> &'static str {
        match self {
            Self::Atlassian => "tf_knowledge_atlassian_sources",
            Self::Github => "tf_knowledge_github_sources",
            Self::Google => "tf_knowledge_google_sources",
            Self::Slack => "tf_knowledge_slack_sources",
        }
    }

    const fn members_table(self) -> &'static str {
        match self {
            Self::Atlassian => "tf_knowledge_atlassian_members",
            Self::Github => "tf_knowledge_github_members",
            Self::Google => "tf_knowledge_google_members",
            Self::Slack => "tf_knowledge_slack_members",
        }
    }

    const fn items_table(self) -> &'static str {
        match self {
            Self::Atlassian => "tf_knowledge_atlassian_items",
            Self::Github => "tf_knowledge_github_items",
            Self::Google => "tf_knowledge_google_items",
            Self::Slack => "tf_knowledge_slack_items",
        }
    }

    const fn originals_table(self) -> &'static str {
        match self {
            Self::Atlassian => "tf_knowledge_atlassian_originals",
            Self::Github => "tf_knowledge_github_originals",
            Self::Google => "tf_knowledge_google_originals",
            Self::Slack => "tf_knowledge_slack_originals",
        }
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .merge(connector_routes(Provider::Atlassian))
        .route(
            "/v1/workspaces/{workspaceId}/knowledge/atlassian/sites",
            get(list_atlassian_sites),
        )
        .merge(connector_routes(Provider::Github))
        .route(
            "/v1/workspaces/{workspaceId}/knowledge/github/sources/{sourceId}/settings",
            post(update_github_source_settings),
        )
        .merge(connector_routes(Provider::Google))
        .merge(connector_routes(Provider::Slack))
}

fn connector_routes(p: Provider) -> Router<AppState> {
    let s = p.slug();
    Router::new()
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{s}/members"),
            get(move |st, h, path| list_members(st, h, path, p)),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{s}/discover"),
            get(move |st, h, path| discover_sources(st, h, path, p)),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{s}/sources"),
            get(move |st, h, path| list_sources(st, h, path, p))
                .post(move |st, h, path, body| create_source(st, h, path, body, p)),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{s}/sources/{{sourceId}}/documents"),
            get(move |st, h, path| list_source_documents(st, h, path, p)),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{s}/sources/{{sourceId}}/manage"),
            post(move |st, h, path, body| manage_source(st, h, path, body, p)),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{s}/sources/{{sourceId}}/refresh"),
            post(move |st, h, path, body| refresh_source(st, h, path, body, p)),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{s}/documents/{{documentId}}"),
            get(move |st, h, path| get_document(st, h, path, p)),
        )
        .route(
            &format!("/v1/workspaces/{{workspaceId}}/knowledge/{s}/evidence"),
            post(move |st, h, path, body| query_evidence(st, h, path, body, p)),
        )
        .route(
            &format!(
                "/v1/workspaces/{{workspaceId}}/knowledge/{s}/documents/{{documentId}}/original"
            ),
            get(move |st, h, path| get_document_original(st, h, path, p)),
        )
}

fn sha256_hex(input: &str) -> String {
    let mut h = Sha256::new();
    h.update(input.as_bytes());
    hex::encode(h.finalize())
}

async fn list_members(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    provider: Provider,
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

                    let tbl = qualified(&tx.schema, provider.members_table());
                    let rows = client
                        .query(&format!("SELECT source_id, membership_id FROM {tbl}"), &[])
                        .await
                        .map_err(ApiError::from)?;
                    let members: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            json!({
                                "sourceId": r.get::<_, Uuid>("source_id").to_string(),
                                "membershipId": r.get::<_, Uuid>("membership_id").to_string(),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "members": members }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn discover_sources(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    provider: Provider,
) -> Result<Response, ApiError> {
    list_sources(State(state), headers, Path(workspace_id), provider).await
}

async fn list_atlassian_sites(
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

                    let tbl = qualified(&tx.schema, "tf_knowledge_atlassian_sources");
                    let rows = client
                        .query(&format!("SELECT DISTINCT binding FROM {tbl}"), &[])
                        .await
                        .map_err(ApiError::from)?;
                    let sites: Vec<Value> = rows.iter().map(|r| r.get("binding")).collect();
                    Ok::<_, ApiError>(json!({ "items": sites }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn list_sources(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    provider: Provider,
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

                    let src_tbl = qualified(&tx.schema, provider.sources_table());
                    let ks_tbl = qualified(&tx.schema, "tf_knowledge_sources");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT p.source_id, p.title, p.binding, p.selection, p.generation, \
                                        p.sync_state, p.failure, p.next_attempt_at, \
                                        ks.state, ks.provider, ks.synced_at \
                                 FROM {src_tbl} p \
                                 JOIN {ks_tbl} ks ON ks.id = p.source_id \
                                 WHERE ks.state <> 'removed' \
                                 ORDER BY p.title ASC"
                            ),
                            &[],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let sources: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let next_at: DateTime<Utc> = r.get("next_attempt_at");
                            let synced_at: Option<DateTime<Utc>> = r.get("synced_at");
                            let source_id = r.get::<_, Uuid>("source_id").to_string();
                            json!({
                                "sourceId": source_id,
                                "id": source_id,
                                "provider": r.get::<_, String>("provider"),
                                "title": r.get::<_, String>("title"),
                                "binding": r.get::<_, Value>("binding"),
                                "selection": r.get::<_, Value>("selection"),
                                "memberIds": [],
                                "generation": r.get::<_, i32>("generation"),
                                "state": r.get::<_, String>("state"),
                                "syncState": r.get::<_, String>("sync_state"),
                                "failure": r.get::<_, Option<String>>("failure"),
                                "nextAttemptAt": next_at.to_rfc3339(),
                                "syncedAt": synced_at.map(|t| t.to_rfc3339()),
                                "counts": Value::Null,
                                "canManage": true,
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "items": sources }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn create_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
    provider: Provider,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let title = body
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Knowledge Source")
        .to_string();
    let binding = body.get("binding").cloned().unwrap_or_else(|| json!({}));
    let selection = body.get("selection").cloned().unwrap_or_else(|| json!({}));
    let product = match provider {
        Provider::Atlassian => match body.get("product").and_then(Value::as_str) {
            Some("jira") => "jira".to_string(),
            _ => "confluence".to_string(),
        },
        _ => provider.slug().to_string(),
    };
    let account_namespace = body
        .get("accountNamespace")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(provider.slug())
        .to_string();
    let selection_text = selection.to_string();
    let fingerprint = sha256_hex(&format!("{product}:{account_namespace}:{selection_text}"));

    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let title = title.clone();
                let binding = binding.clone();
                let selection = selection.clone();
                let product = product.clone();
                let account_namespace = account_namespace.clone();
                let selection_text = selection_text.clone();
                let fingerprint = fingerprint.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let member = current_member(client, &tx.schema, &auth).await?;

                    let ks_tbl = qualified(&tx.schema, "tf_knowledge_sources");
                    let src_tbl = qualified(&tx.schema, provider.sources_table());
                    let mem_tbl = qualified(&tx.schema, provider.members_table());
                    let source_id = Uuid::new_v4();
                    client
                        .execute(
                            &format!(
                                "INSERT INTO {ks_tbl} \
                                 (id, provider, account_namespace, selection, owner_membership_id, state, access_epoch) \
                                 VALUES ($1, $2, $3, $4, $5, 'active', 1)"
                            ),
                            &[&source_id, &product, &account_namespace, &selection_text, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;

                    let empty_cursor = json!({});
                    if matches!(provider, Provider::Atlassian) {
                        client
                            .execute(
                                &format!(
                                    "INSERT INTO {src_tbl} \
                                     (source_id, product, binding, selection, title, fingerprint, generation, reconciliation, cursor, next_attempt_at, sync_state) \
                                     VALUES ($1, $2, $3, $4, $5, $6, 1, 1, $7, clock_timestamp(), 'queued')"
                                ),
                                &[&source_id, &product, &binding, &selection, &title, &fingerprint, &empty_cursor],
                            )
                            .await
                            .map_err(ApiError::from)?;
                    } else {
                        client
                            .execute(
                                &format!(
                                    "INSERT INTO {src_tbl} \
                                     (source_id, binding, selection, title, fingerprint, generation, reconciliation, cursor, next_attempt_at, sync_state) \
                                     VALUES ($1, $2, $3, $4, $5, 1, 1, $6, clock_timestamp(), 'queued')"
                                ),
                                &[&source_id, &binding, &selection, &title, &fingerprint, &empty_cursor],
                            )
                            .await
                            .map_err(ApiError::from)?;
                    }
                    client
                        .execute(
                            &format!("INSERT INTO {mem_tbl} (source_id, membership_id) VALUES ($1, $2) ON CONFLICT DO NOTHING"),
                            &[&source_id, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;

                    Ok::<_, ApiError>(json!({
                        "source": {
                            "id": source_id.to_string(),
                            "provider": product,
                            "title": title,
                            "binding": binding,
                            "selection": selection,
                            "state": "active",
                            "syncState": "queued",
                        }
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::CREATED, Json(payload)).into_response())
}

async fn list_source_documents(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, source_id)): Path<(String, String)>,
    provider: Provider,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let sid = parse_uuid(&source_id, "sourceId")?;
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

                    let items_tbl = qualified(&tx.schema, provider.items_table());
                    let rows = client
                        .query(
                            &format!(
                                "SELECT native_id, document_id, source_revision, seen_generation, failure \
                                 FROM {items_tbl} WHERE source_id = $1 ORDER BY native_id ASC LIMIT 200"
                            ),
                            &[&sid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let docs: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            json!({
                                "nativeId": r.get::<_, String>("native_id"),
                                "documentId": r.get::<_, Option<Uuid>>("document_id").map(|u| u.to_string()),
                                "sourceRevision": r.get::<_, String>("source_revision"),
                                "seenGeneration": r.get::<_, i32>("seen_generation"),
                                "failure": r.get::<_, Option<String>>("failure"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "sourceId": sid.to_string(), "documents": docs }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn manage_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, source_id)): Path<(String, String)>,
    Json(body): Json<Value>,
    provider: Provider,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let sid = parse_uuid(&source_id, "sourceId")?;
    let action = body
        .get("action")
        .or_else(|| body.get("operation"))
        .and_then(Value::as_str)
        .unwrap_or("pause")
        .to_string();
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let action = action.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;

                    let ks_tbl = qualified(&tx.schema, "tf_knowledge_sources");
                    let src_tbl = qualified(&tx.schema, provider.sources_table());
                    let exists = client
                        .query_opt(&format!("SELECT 1 FROM {src_tbl} WHERE source_id = $1"), &[&sid])
                        .await
                        .map_err(ApiError::from)?;
                    if exists.is_none() {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("knowledge source {sid} not found"),
                        ));
                    }
                    let new_state = match action.as_str() {
                        "pause" => {
                            client
                                .execute(
                                    &format!("UPDATE {ks_tbl} SET state = 'paused' WHERE id = $1"),
                                    &[&sid],
                                )
                                .await
                                .map_err(ApiError::from)?;
                            "paused"
                        }
                        "resume" => {
                            client
                                .execute(
                                    &format!("UPDATE {ks_tbl} SET state = 'active' WHERE id = $1"),
                                    &[&sid],
                                )
                                .await
                                .map_err(ApiError::from)?;
                            "active"
                        }
                        "remove" | "delete" => {
                            client
                                .execute(
                                    &format!(
                                        "UPDATE {ks_tbl} SET state = 'removed', removed_at = clock_timestamp(), \
                                         retain_until = clock_timestamp() + interval '30 days' WHERE id = $1"
                                    ),
                                    &[&sid],
                                )
                                .await
                                .map_err(ApiError::from)?;
                            "removed"
                        }
                        _ => {
                            return Err(ApiError::bad_request(
                                "invalid-action",
                                format!("Unsupported manage action: {action}"),
                            ));
                        }
                    };
                    Ok::<_, ApiError>(json!({ "sourceId": sid.to_string(), "state": new_state }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn update_github_source_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, source_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let sid = parse_uuid(&source_id, "sourceId")?;
    let selection = body
        .get("selection")
        .cloned()
        .unwrap_or_else(|| body.clone());
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let selection = selection.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;

                    let src_tbl = qualified(&tx.schema, "tf_knowledge_github_sources");
                    let updated = client
                        .execute(
                            &format!(
                                "UPDATE {src_tbl} SET selection = $2, generation = generation + 1, \
                                 next_attempt_at = clock_timestamp(), sync_state = 'queued' \
                                 WHERE source_id = $1"
                            ),
                            &[&sid, &selection],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    if updated == 0 {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("github knowledge source {sid} not found"),
                        ));
                    }
                    Ok::<_, ApiError>(json!({
                        "sourceId": sid.to_string(),
                        "selection": selection,
                        "syncState": "queued",
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn refresh_source(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, source_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
    provider: Provider,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let sid = parse_uuid(&source_id, "sourceId")?;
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

                    let src_tbl = qualified(&tx.schema, provider.sources_table());
                    let updated = client
                        .execute(
                            &format!(
                                "UPDATE {src_tbl} SET next_attempt_at = clock_timestamp(), sync_state = 'queued' \
                                 WHERE source_id = $1"
                            ),
                            &[&sid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    if updated == 0 {
                        return Err(ApiError::not_found(
                            "not-found",
                            format!("knowledge source {sid} not found"),
                        ));
                    }
                    Ok::<_, ApiError>(json!({ "sourceId": sid.to_string(), "syncState": "queued" }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_document(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, document_id)): Path<(String, String)>,
    provider: Provider,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let did = parse_uuid(&document_id, "documentId")?;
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

                    let docs_tbl = qualified(&tx.schema, "tf_knowledge_documents");
                    let src_tbl = qualified(&tx.schema, provider.sources_table());
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT d.id, d.source_id, d.native_id, d.observed_revision_id, d.tombstoned_at \
                                 FROM {docs_tbl} d \
                                 JOIN {src_tbl} s ON s.source_id = d.source_id \
                                 WHERE d.id = $1"
                            ),
                            &[&did],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found(
                                "not-found",
                                format!("knowledge document {did} not found"),
                            )
                        })?;
                    let tomb: Option<DateTime<Utc>> = row.get("tombstoned_at");
                    Ok::<_, ApiError>(json!({
                        "document": {
                            "id": row.get::<_, Uuid>("id").to_string(),
                            "sourceId": row.get::<_, Uuid>("source_id").to_string(),
                            "nativeId": row.get::<_, String>("native_id"),
                            "observedRevisionId": row.get::<_, Option<Uuid>>("observed_revision_id").map(|u| u.to_string()),
                            "tombstonedAt": tomb.map(|t| t.to_rfc3339()),
                        }
                    }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn query_evidence(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
    provider: Provider,
) -> Result<Response, ApiError> {
    require_csrf(&state, &headers)?;
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let query_text = body
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let limit = body
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(20)
        .clamp(1, 50);

    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let user_id = user_id.clone();
                let query_text = query_text.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let auth = resolve_human(client, &tx.schema, &user_id).await?;
                    let _member = current_member(client, &tx.schema, &auth).await?;

                    if query_text.is_empty() {
                        return Ok::<_, ApiError>(json!({ "evidence": [] }));
                    }
                    let chunks_tbl = qualified(&tx.schema, "tf_knowledge_chunks");
                    let docs_tbl = qualified(&tx.schema, "tf_knowledge_documents");
                    let src_tbl = qualified(&tx.schema, provider.sources_table());
                    let pattern = format!("%{}%", query_text.replace('%', "\\%").replace('_', "\\_"));
                    let rows = client
                        .query(
                            &format!(
                                "SELECT c.publication_id, c.ordinal, c.heading, c.passage, \
                                        d.id AS document_id, d.observed_revision_id \
                                 FROM {chunks_tbl} c \
                                 JOIN {docs_tbl} d ON d.lexical_publication_id = c.publication_id \
                                 JOIN {src_tbl} s ON s.source_id = d.source_id \
                                 WHERE d.tombstoned_at IS NULL \
                                   AND (c.passage ILIKE $1 OR c.heading ILIKE $1) \
                                 ORDER BY c.publication_id, c.ordinal \
                                 LIMIT $2"
                            ),
                            &[&pattern, &limit],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let evidence: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            json!({
                                "publicationId": r.get::<_, Uuid>("publication_id").to_string(),
                                "ordinal": r.get::<_, i32>("ordinal"),
                                "documentId": r.get::<_, Uuid>("document_id").to_string(),
                                "revisionId": r.get::<_, Option<Uuid>>("observed_revision_id").map(|u| u.to_string()),
                                "heading": r.get::<_, String>("heading"),
                                "passage": r.get::<_, String>("passage"),
                            })
                        })
                        .collect();
                    Ok::<_, ApiError>(json!({ "evidence": evidence }))
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}

async fn get_document_original(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, document_id)): Path<(String, String)>,
    provider: Provider,
) -> Result<Response, ApiError> {
    let user_id = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let did = parse_uuid(&document_id, "documentId")?;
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

                    let docs_tbl = qualified(&tx.schema, "tf_knowledge_documents");
                    let orig_tbl = qualified(&tx.schema, provider.originals_table());
                    if matches!(provider, Provider::Google) {
                        let row = client
                            .query_opt(
                                &format!(
                                    "SELECT o.filename, o.media_type, o.normalized_content \
                                     FROM {docs_tbl} d \
                                     JOIN {orig_tbl} o ON o.revision_id = d.observed_revision_id \
                                     WHERE d.id = $1"
                                ),
                                &[&did],
                            )
                            .await
                            .map_err(ApiError::from)?
                            .ok_or_else(|| {
                                ApiError::not_found(
                                    "not-found",
                                    format!("knowledge document {did} original not found"),
                                )
                            })?;
                        Ok::<_, ApiError>(json!({
                            "documentId": did.to_string(),
                            "filename": row.get::<_, String>("filename"),
                            "mediaType": row.get::<_, String>("media_type"),
                            "content": row.get::<_, Option<String>>("normalized_content"),
                        }))
                    } else {
                        let row = client
                            .query_opt(
                                &format!(
                                    "SELECT o.markdown \
                                     FROM {docs_tbl} d \
                                     JOIN {orig_tbl} o ON o.revision_id = d.observed_revision_id \
                                     WHERE d.id = $1"
                                ),
                                &[&did],
                            )
                            .await
                            .map_err(ApiError::from)?
                            .ok_or_else(|| {
                                ApiError::not_found(
                                    "not-found",
                                    format!("knowledge document {did} original not found"),
                                )
                            })?;
                        Ok::<_, ApiError>(json!({
                            "documentId": did.to_string(),
                            "markdown": row.get::<_, String>("markdown"),
                        }))
                    }
                })
            },
        )
        .await?;
    Ok((StatusCode::OK, Json(payload)).into_response())
}
