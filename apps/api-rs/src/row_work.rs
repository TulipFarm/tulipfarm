use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tulipfarm_access::{
    AccessError, LockMode, WorkspaceRole, current_member, lock_authorization, resolve_human,
};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

const MAX_ATTACHMENT_BYTES: usize = 100 * 1024 * 1024;
const VALID_INBOX_KINDS: &[&str] = &["assigned", "waiting", "finished", "mention", "reminder"];
const VALID_REMINDER_SCHEDULES: &[&str] = &["once", "daily", "weekdays", "weekly"];

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/thread",
            get(get_row_thread),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/thread/comments",
            post(create_row_comment),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/thread/comments/{itemId}",
            patch(edit_row_comment).delete(delete_row_comment),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/attachments",
            post(upload_row_attachment),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/attachments",
            put(set_row_attachments),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/attachments/{attachmentId}/content",
            get(download_row_attachment),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/run-now",
            post(row_run_now),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/done",
            post(row_mark_done).delete(row_reopen),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/wake",
            delete(row_clear_wake),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tasks-table",
            get(get_tasks_table),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tasks/activity",
            get(get_task_activity),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/reminders",
            get(list_reminders).post(create_reminder),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/reminders/{reminderId}",
            delete(cancel_reminder),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/clarifications",
            get(list_clarifications),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/rows/{rowId}/clarifications/{clarificationId}/answer",
            post(answer_clarification),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tasks/keys",
            get(list_task_keys),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tasks/{key}",
            get(get_task_by_key),
        )
        .route("/v1/workspaces/{workspaceId}/inbox", get(list_inbox))
        .route(
            "/v1/workspaces/{workspaceId}/inbox/{itemId}/done",
            post(mark_inbox_done),
        )
        .route(
            "/v1/workspaces/{workspaceId}/inbox/slack",
            get(get_inbox_slack).put(set_inbox_slack),
        )
        .route(
            "/v1/workspaces/{workspaceId}/assignment-limits",
            get(get_assignment_limits).put(set_assignment_limits),
        )
}

#[derive(Debug)]
enum RowWorkError {
    Auth(AuthRejection),
    BadRequest(&'static str),
    NotFound(&'static str),
    Conflict(&'static str),
    PayloadTooLarge(&'static str),
    Unavailable(&'static str),
}

impl From<AuthRejection> for RowWorkError {
    fn from(value: AuthRejection) -> Self {
        Self::Auth(value)
    }
}

impl From<AccessError> for RowWorkError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound("not-found")
        } else {
            Self::Unavailable("row-work-unavailable")
        }
    }
}

impl From<StorageError> for RowWorkError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable("workspace-unavailable")
    }
}

impl From<tokio_postgres::Error> for RowWorkError {
    fn from(_: tokio_postgres::Error) -> Self {
        Self::Unavailable("row-work-unavailable")
    }
}

impl IntoResponse for RowWorkError {
    fn into_response(self) -> Response {
        match self {
            Self::Auth(r) => r.into_response(),
            Self::BadRequest(code) => {
                (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))).into_response()
            }
            Self::NotFound(code) => {
                (StatusCode::NOT_FOUND, Json(json!({ "error": code }))).into_response()
            }
            Self::Conflict(code) => {
                (StatusCode::CONFLICT, Json(json!({ "error": code }))).into_response()
            }
            Self::PayloadTooLarge(code) => (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(json!({ "error": code })),
            )
                .into_response(),
            Self::Unavailable(code) => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": code })),
            )
                .into_response(),
        }
    }
}

fn parse_uuid(raw: &str) -> Result<Uuid, RowWorkError> {
    Uuid::parse_str(raw).map_err(|_| RowWorkError::BadRequest("invalid-request"))
}

fn runtime_or_503(
    state: &AppState,
) -> Result<&tulipfarm_workspace_storage::WorkspaceRuntime, RowWorkError> {
    state
        .workspace_runtime
        .as_deref()
        .ok_or(RowWorkError::Unavailable("workspace-unavailable"))
}

fn store_or_503(state: &AppState) -> Result<&tulipfarm_object_storage::ObjectStore, RowWorkError> {
    state
        .object_store
        .as_deref()
        .ok_or(RowWorkError::Unavailable("workspace-unavailable"))
}

async fn build_thread_payload(
    client: &tokio_postgres::Client,
    schema: &str,
    table_id: Uuid,
    row_id: Uuid,
) -> Result<Value, RowWorkError> {
    let t_items = qualified(schema, "tf_row_thread_items");
    let t_assign = qualified(schema, "tf_row_assignments");
    let t_runs = qualified(schema, "tf_row_assignment_runs");
    let t_att = qualified(schema, "tf_row_attachments");

    let item_rows = client
        .query(
            &format!(
                "SELECT id, kind, author_membership_id, author_agent_id, agent_task_id, body, event, mentions, created_at, edited_at, deleted_at \
                 FROM {t_items} WHERE table_id = $1 AND row_id = $2 ORDER BY created_at ASC, id ASC"
            ),
            &[&table_id, &row_id],
        )
        .await?;

    let items: Vec<Value> = item_rows
        .iter()
        .map(|r| {
            let deleted_at: Option<DateTime<Utc>> = r.get(10);
            json!({
                "id": r.get::<_, Uuid>(0).to_string(),
                "kind": r.get::<_, String>(1),
                "authorMembershipId": r.get::<_, Option<Uuid>>(2).map(|u| u.to_string()),
                "authorAgentId": r.get::<_, Option<Uuid>>(3).map(|u| u.to_string()),
                "agentTaskId": r.get::<_, Option<Uuid>>(4).map(|u| u.to_string()),
                "body": if deleted_at.is_some() { None } else { r.get::<_, Option<String>>(5) },
                "event": r.get::<_, Option<Value>>(6),
                "mentions": r.get::<_, Vec<Uuid>>(7).into_iter().map(|u| u.to_string()).collect::<Vec<_>>(),
                "createdAt": r.get::<_, DateTime<Utc>>(8).to_rfc3339(),
                "editedAt": r.get::<_, Option<DateTime<Utc>>>(9).map(|d| d.to_rfc3339()),
                "deletedAt": deleted_at.map(|d| d.to_rfc3339()),
            })
        })
        .collect();

    let assignment = client
        .query_opt(
            &format!(
                "SELECT agent_id, sponsor_membership_id, generation, run_state, reason, wake_at, current_task_id, queued_at, pending_wakes, updated_at \
                 FROM {t_assign} WHERE table_id = $1 AND row_id = $2"
            ),
            &[&table_id, &row_id],
        )
        .await?
        .map(|r| {
            json!({
                "agentId": r.get::<_, Uuid>(0).to_string(),
                "sponsorMembershipId": r.get::<_, Uuid>(1).to_string(),
                "generation": r.get::<_, i64>(2),
                "runState": r.get::<_, String>(3),
                "reason": r.get::<_, Option<String>>(4),
                "wakeAt": r.get::<_, Option<DateTime<Utc>>>(5).map(|d| d.to_rfc3339()),
                "currentTaskId": r.get::<_, Option<Uuid>>(6).map(|u| u.to_string()),
                "queuedAt": r.get::<_, Option<DateTime<Utc>>>(7).map(|d| d.to_rfc3339()),
                "pendingWakes": r.get::<_, i32>(8),
                "updatedAt": r.get::<_, DateTime<Utc>>(9).to_rfc3339(),
            })
        });

    let run_rows = client
        .query(
            &format!(
                "SELECT task_id, agent_id, generation, started_at, ended_at, outcome \
                 FROM {t_runs} WHERE table_id = $1 AND row_id = $2 ORDER BY started_at DESC LIMIT 50"
            ),
            &[&table_id, &row_id],
        )
        .await?;
    let runs: Vec<Value> = run_rows
        .iter()
        .map(|r| {
            json!({
                "taskId": r.get::<_, Uuid>(0).to_string(),
                "agentId": r.get::<_, Uuid>(1).to_string(),
                "generation": r.get::<_, i64>(2),
                "startedAt": r.get::<_, DateTime<Utc>>(3).to_rfc3339(),
                "endedAt": r.get::<_, Option<DateTime<Utc>>>(4).map(|d| d.to_rfc3339()),
                "outcome": r.get::<_, Option<String>>(5),
            })
        })
        .collect();

    let att_rows = client
        .query(
            &format!(
                "SELECT id, thread_item_id, filename, media_type, size, sha256, created_at \
                 FROM {t_att} WHERE table_id = $1 AND row_id = $2 ORDER BY created_at ASC"
            ),
            &[&table_id, &row_id],
        )
        .await?;
    let attachments: Vec<Value> = att_rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<_, Uuid>(0).to_string(),
                "threadItemId": r.get::<_, Option<Uuid>>(1).map(|u| u.to_string()),
                "filename": r.get::<_, String>(2),
                "mediaType": r.get::<_, String>(3),
                "size": r.get::<_, i64>(4),
                "sha256": r.get::<_, String>(5),
                "createdAt": r.get::<_, DateTime<Utc>>(6).to_rfc3339(),
            })
        })
        .collect();

    Ok(json!({
        "tableId": table_id.to_string(),
        "rowId": row_id.to_string(),
        "items": items,
        "assignment": assignment,
        "runs": runs,
        "attachments": attachments,
    }))
}

async fn get_row_thread(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    build_thread_payload(tx.tx.client(), &tx.schema, table_id, row_id).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommentInput {
    body: String,
    #[serde(default)]
    mentions: Vec<String>,
    #[serde(default)]
    attachment_ids: Vec<String>,
}

async fn create_row_comment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
    Json(input): Json<CommentInput>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let body = input.body.trim().to_string();
    if body.is_empty() || body.chars().count() > 20_000 {
        return Err(RowWorkError::BadRequest("invalid-request"));
    }
    let mentions: Vec<Uuid> = input
        .mentions
        .iter()
        .take(50)
        .map(|s| parse_uuid(s))
        .collect::<Result<_, _>>()?;
    let attachment_ids: Vec<Uuid> = input
        .attachment_ids
        .iter()
        .map(|s| parse_uuid(s))
        .collect::<Result<_, _>>()?;

    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_items = qualified(&tx.schema, "tf_row_thread_items");
                    let t_att = qualified(&tx.schema, "tf_row_attachments");
                    let item_id = Uuid::new_v4();
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_items} (id, table_id, row_id, kind, author_membership_id, body, mentions) \
                                 VALUES ($1, $2, $3, 'comment', $4, $5, $6)"
                            ),
                            &[&item_id, &table_id, &row_id, &actor.membership_id, &body, &mentions],
                        )
                        .await?;
                    if !attachment_ids.is_empty() {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_att} SET row_id = $1, thread_item_id = $2 \
                                     WHERE table_id = $3 AND id = ANY($4) AND row_id IS NULL"
                                ),
                                &[&row_id, &item_id, &table_id, &attachment_ids],
                            )
                            .await?;
                    }
                    build_thread_payload(tx.tx.client(), &tx.schema, table_id, row_id).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

async fn edit_row_comment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id, item_id)): Path<(String, String, String, String)>,
    Json(input): Json<CommentInput>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let item_id = parse_uuid(&item_id)?;
    let body = input.body.trim().to_string();
    if body.is_empty() || body.chars().count() > 20_000 {
        return Err(RowWorkError::BadRequest("invalid-request"));
    }
    let mentions: Vec<Uuid> = input
        .mentions
        .iter()
        .take(50)
        .map(|s| parse_uuid(s))
        .collect::<Result<_, _>>()?;

    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_items = qualified(&tx.schema, "tf_row_thread_items");
                    let updated = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_items} SET body = $1, mentions = $2, edited_at = clock_timestamp() \
                                 WHERE id = $3 AND table_id = $4 AND row_id = $5 AND kind = 'comment' \
                                   AND author_membership_id = $6 AND deleted_at IS NULL"
                            ),
                            &[&body, &mentions, &item_id, &table_id, &row_id, &actor.membership_id],
                        )
                        .await?;
                    if updated == 0 {
                        return Err(RowWorkError::NotFound("not-found"));
                    }
                    build_thread_payload(tx.tx.client(), &tx.schema, table_id, row_id).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

async fn delete_row_comment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id, item_id)): Path<(String, String, String, String)>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let item_id = parse_uuid(&item_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let t_items = qualified(&tx.schema, "tf_row_thread_items");
                    let updated = if member.role == WorkspaceRole::Admin {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_items} SET body = NULL, deleted_at = clock_timestamp() \
                                     WHERE id = $1 AND table_id = $2 AND row_id = $3 AND kind = 'comment' AND deleted_at IS NULL"
                                ),
                                &[&item_id, &table_id, &row_id],
                            )
                            .await?
                    } else {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_items} SET body = NULL, deleted_at = clock_timestamp() \
                                     WHERE id = $1 AND table_id = $2 AND row_id = $3 AND kind = 'comment' \
                                       AND author_membership_id = $4 AND deleted_at IS NULL"
                                ),
                                &[&item_id, &table_id, &row_id, &actor.membership_id],
                            )
                            .await?
                    };
                    if updated == 0 {
                        return Err(RowWorkError::NotFound("not-found"));
                    }
                    build_thread_payload(tx.tx.client(), &tx.schema, table_id, row_id).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadQuery {
    name: String,
    media_type: Option<String>,
}

async fn upload_row_attachment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(String, String)>,
    Query(query): Query<UploadQuery>,
    body: Bytes,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    if query.name.is_empty() || query.name.len() > 255 {
        return Err(RowWorkError::BadRequest("invalid-request"));
    }
    if body.is_empty() || body.len() > MAX_ATTACHMENT_BYTES {
        return Err(RowWorkError::PayloadTooLarge("attachment-size"));
    }
    let media_type = query
        .media_type
        .filter(|m| !m.is_empty() && m.len() <= 127)
        .unwrap_or_else(|| "application/octet-stream".to_string());

    let store = store_or_503(&state)?;
    let runtime = runtime_or_503(&state)?;

    let attachment_id = Uuid::new_v4();
    let object_key = Uuid::new_v4();
    let full_key = format!("{workspace_id}/{object_key}");
    let sha256 = hex::encode(Sha256::digest(&body));
    let size = body.len() as i64;

    store
        .put_if_absent(&full_key, body)
        .await
        .map_err(|_| RowWorkError::Unavailable("attachment-busy"))?;

    let uid = user.id.clone();
    let filename = query.name.clone();
    let mt = media_type.clone();
    let sha = sha256.clone();

    let created_at = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_att = qualified(&tx.schema, "tf_row_attachments");
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "INSERT INTO {t_att} \
                                 (id, table_id, object_key, filename, media_type, size, sha256, creator_membership_id) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING created_at"
                            ),
                            &[
                                &attachment_id,
                                &table_id,
                                &object_key,
                                &filename,
                                &mt,
                                &size,
                                &sha,
                                &actor.membership_id,
                            ],
                        )
                        .await?;
                    Ok::<_, RowWorkError>(row.get::<_, DateTime<Utc>>(0))
                })
            },
        )
        .await?;

    Ok(Json(json!({
        "id": attachment_id.to_string(),
        "filename": query.name,
        "mediaType": media_type,
        "size": size,
        "sha256": sha256,
        "createdAt": created_at.to_rfc3339(),
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetRowAttachmentsInput {
    attachment_ids: Vec<String>,
}

async fn set_row_attachments(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
    Json(input): Json<SetRowAttachmentsInput>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let ids: Vec<Uuid> = input
        .attachment_ids
        .iter()
        .map(|s| parse_uuid(s))
        .collect::<Result<_, _>>()?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let attachments = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_att = qualified(&tx.schema, "tf_row_attachments");
                    if !ids.is_empty() {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_att} SET row_id = $1 \
                                     WHERE table_id = $2 AND id = ANY($3) AND row_id IS NULL AND thread_item_id IS NULL"
                                ),
                                &[&row_id, &table_id, &ids],
                            )
                            .await?;
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "DELETE FROM {t_att} \
                                 WHERE table_id = $1 AND row_id = $2 AND thread_item_id IS NULL AND NOT (id = ANY($3))"
                            ),
                            &[&table_id, &row_id, &ids],
                        )
                        .await?;
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, filename, media_type, size, sha256, created_at \
                                 FROM {t_att} WHERE table_id = $1 AND row_id = $2 AND thread_item_id IS NULL ORDER BY created_at ASC"
                            ),
                            &[&table_id, &row_id],
                        )
                        .await?;
                    Ok::<_, RowWorkError>(
                        rows.iter()
                            .map(|r| {
                                json!({
                                    "id": r.get::<_, Uuid>(0).to_string(),
                                    "filename": r.get::<_, String>(1),
                                    "mediaType": r.get::<_, String>(2),
                                    "size": r.get::<_, i64>(3),
                                    "sha256": r.get::<_, String>(4),
                                    "createdAt": r.get::<_, DateTime<Utc>>(5).to_rfc3339(),
                                })
                            })
                            .collect::<Vec<_>>(),
                    )
                })
            },
        )
        .await?;

    Ok(Json(json!({ "attachments": attachments })))
}

async fn download_row_attachment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id, attachment_id)): Path<(String, String, String, String)>,
) -> Result<Response, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let attachment_id = parse_uuid(&attachment_id)?;
    let store = store_or_503(&state)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let (object_key, filename) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_att = qualified(&tx.schema, "tf_row_attachments");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT object_key, filename FROM {t_att} \
                                 WHERE id = $1 AND table_id = $2 AND row_id = $3"
                            ),
                            &[&attachment_id, &table_id, &row_id],
                        )
                        .await?
                        .ok_or(RowWorkError::NotFound("not-found"))?;
                    Ok::<_, RowWorkError>((row.get::<_, Uuid>(0), row.get::<_, String>(1)))
                })
            },
        )
        .await?;

    let full_key = format!("{workspace_id}/{object_key}");
    let bytes = store
        .read_bounded(&full_key, MAX_ATTACHMENT_BYTES)
        .await
        .map_err(|_| RowWorkError::NotFound("not-found"))?;

    let encoded_name =
        percent_encoding::utf8_percent_encode(&filename, percent_encoding::NON_ALPHANUMERIC)
            .to_string();
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        "application/octet-stream".parse().unwrap(),
    );
    resp_headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    resp_headers.insert(
        header::CACHE_CONTROL,
        "private, max-age=3600".parse().unwrap(),
    );
    if let Ok(cd) =
        format!("attachment; filename=\"attachment\"; filename*=UTF-8''{encoded_name}").parse()
    {
        resp_headers.insert(header::CONTENT_DISPOSITION, cd);
    }

    Ok((StatusCode::OK, resp_headers, bytes).into_response())
}

async fn row_run_now(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_assign = qualified(&tx.schema, "tf_row_assignments");
                    let updated = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_assign} \
                                 SET run_state = 'queued', queued_at = clock_timestamp(), wake_at = NULL, \
                                     pending_wakes = pending_wakes + 1, updated_at = clock_timestamp() \
                                 WHERE table_id = $1 AND row_id = $2"
                            ),
                            &[&table_id, &row_id],
                        )
                        .await?;
                    if updated == 0 {
                        return Err(RowWorkError::NotFound("not-found"));
                    }
                    build_thread_payload(tx.tx.client(), &tx.schema, table_id, row_id).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

async fn row_mark_done(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_assign = qualified(&tx.schema, "tf_row_assignments");
                    let t_rem = qualified(&tx.schema, "tf_task_reminders");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_assign} SET run_state = 'done', wake_at = NULL, updated_at = clock_timestamp() \
                                 WHERE table_id = $1 AND row_id = $2"
                            ),
                            &[&table_id, &row_id],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_rem} SET status = 'stopped', stop_reason = 'done', \
                                 stopped_by_membership_id = $3, stopped_at = clock_timestamp(), next_fire_at = NULL \
                                 WHERE table_id = $1 AND row_id = $2 AND status = 'active'"
                            ),
                            &[&table_id, &row_id, &actor.membership_id],
                        )
                        .await?;
                    build_thread_payload(tx.tx.client(), &tx.schema, table_id, row_id).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

async fn row_reopen(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_assign = qualified(&tx.schema, "tf_row_assignments");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_assign} SET run_state = 'waiting', updated_at = clock_timestamp() \
                                 WHERE table_id = $1 AND row_id = $2 AND run_state = 'done'"
                            ),
                            &[&table_id, &row_id],
                        )
                        .await?;
                    build_thread_payload(tx.tx.client(), &tx.schema, table_id, row_id).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

async fn row_clear_wake(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_assign = qualified(&tx.schema, "tf_row_assignments");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_assign} SET wake_at = NULL, updated_at = clock_timestamp() \
                                 WHERE table_id = $1 AND row_id = $2"
                            ),
                            &[&table_id, &row_id],
                        )
                        .await?;
                    build_thread_payload(tx.tx.client(), &tx.schema, table_id, row_id).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

async fn get_tasks_table(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let table_id = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_sys = qualified(&tx.schema, "tf_system_tables");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT table_id FROM {t_sys} WHERE kind = 'tasks' LIMIT 1"),
                            &[],
                        )
                        .await?;
                    Ok::<_, RowWorkError>(row.map(|r| r.get::<_, Uuid>(0).to_string()))
                })
            },
        )
        .await?;

    Ok(Json(json!({ "tableId": table_id })))
}

async fn get_task_activity(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_sys = qualified(&tx.schema, "tf_system_tables");
                    let table_id: Option<Uuid> = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT table_id FROM {t_sys} WHERE kind = 'tasks' LIMIT 1"),
                            &[],
                        )
                        .await?
                        .map(|r| r.get::<_, Uuid>(0));

                    let Some(tid) = table_id else {
                        return Ok::<_, RowWorkError>(json!({
                            "tableId": null,
                            "tasks": [],
                            "comments": [],
                            "me": actor.membership_id.to_string(),
                        }));
                    };

                    let t_assign = qualified(&tx.schema, "tf_row_assignments");
                    let t_runs = qualified(&tx.schema, "tf_row_assignment_runs");
                    let t_items = qualified(&tx.schema, "tf_row_thread_items");

                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT row_id, agent_id, sponsor_membership_id, run_state, reason, wake_at, updated_at \
                                 FROM {t_assign} \
                                 WHERE table_id = $1 AND run_state <> 'stopped' \
                                 ORDER BY updated_at DESC LIMIT 200"
                            ),
                            &[&tid],
                        )
                        .await?;

                    let mut tasks = Vec::with_capacity(rows.len());
                    for r in &rows {
                        let row_id: Uuid = r.get(0);
                        let latest_run = tx
                            .tx
                            .client()
                            .query_opt(
                                &format!(
                                    "SELECT agent_task_id, started_at, ended_at, outcome, steps \
                                     FROM {t_runs} \
                                     WHERE table_id = $1 AND row_id = $2 \
                                     ORDER BY started_at DESC LIMIT 1"
                                ),
                                &[&tid, &row_id],
                            )
                            .await?
                            .map(|rr| {
                                json!({
                                    "taskId": rr.get::<_, Uuid>(0).to_string(),
                                    "startedAt": rr.get::<_, DateTime<Utc>>(1).to_rfc3339(),
                                    "endedAt": rr.get::<_, Option<DateTime<Utc>>>(2).map(|d| d.to_rfc3339()),
                                    "outcome": rr.get::<_, Option<String>>(3),
                                    "steps": rr.get::<_, i32>(4),
                                })
                            });
                        let latest_note = tx
                            .tx
                            .client()
                            .query_opt(
                                &format!(
                                    "SELECT body, created_at \
                                     FROM {t_items} \
                                     WHERE table_id = $1 AND row_id = $2 AND deleted_at IS NULL AND body IS NOT NULL \
                                     ORDER BY created_at DESC LIMIT 1"
                                ),
                                &[&tid, &row_id],
                            )
                            .await?
                            .map(|nr| {
                                json!({
                                    "body": nr.get::<_, String>(0),
                                    "createdAt": nr.get::<_, DateTime<Utc>>(1).to_rfc3339(),
                                })
                            });
                        tasks.push(json!({
                            "rowId": row_id.to_string(),
                            "agentId": r.get::<_, Uuid>(1).to_string(),
                            "sponsorMembershipId": r.get::<_, Uuid>(2).to_string(),
                            "runState": r.get::<_, String>(3),
                            "reason": r.get::<_, Option<String>>(4),
                            "wakeAt": r.get::<_, Option<DateTime<Utc>>>(5).map(|d| d.to_rfc3339()),
                            "updatedAt": r.get::<_, DateTime<Utc>>(6).to_rfc3339(),
                            "run": latest_run,
                            "note": latest_note,
                        }));
                    }

                    let comment_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT row_id, COUNT(*)::bigint AS cnt \
                                 FROM {t_items} \
                                 WHERE table_id = $1 AND deleted_at IS NULL AND kind = 'comment' \
                                 GROUP BY row_id"
                            ),
                            &[&tid],
                        )
                        .await?;
                    let comments: Vec<Value> = comment_rows
                        .iter()
                        .map(|r| {
                            json!({
                                "rowId": r.get::<_, Uuid>(0).to_string(),
                                "count": r.get::<_, i64>(1),
                            })
                        })
                        .collect();

                    Ok::<_, RowWorkError>(json!({
                        "tableId": tid.to_string(),
                        "tasks": tasks,
                        "comments": comments,
                        "me": actor.membership_id.to_string(),
                    }))
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

async fn list_reminders_inner(
    client: &tokio_postgres::Client,
    schema: &str,
    table_id: Uuid,
    row_id: Uuid,
) -> Result<Value, RowWorkError> {
    let t_rem = qualified(schema, "tf_task_reminders");
    let rows = client
        .query(
            &format!(
                "SELECT id, membership_id, created_by_membership_id, schedule, time_of_day::text, \
                 weekday, time_zone, once_at, next_fire_at, status, stop_reason, fired_count, last_fired_at, created_at, stopped_at \
                 FROM {t_rem} WHERE table_id = $1 AND row_id = $2 ORDER BY created_at ASC"
            ),
            &[&table_id, &row_id],
        )
        .await?;
    let reminders: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<_, Uuid>(0).to_string(),
                "membershipId": r.get::<_, Uuid>(1).to_string(),
                "createdByMembershipId": r.get::<_, Uuid>(2).to_string(),
                "schedule": r.get::<_, String>(3),
                "timeOfDay": r.get::<_, Option<String>>(4),
                "weekday": r.get::<_, Option<i16>>(5),
                "timeZone": r.get::<_, String>(6),
                "onceAt": r.get::<_, Option<DateTime<Utc>>>(7).map(|d| d.to_rfc3339()),
                "nextFireAt": r.get::<_, Option<DateTime<Utc>>>(8).map(|d| d.to_rfc3339()),
                "status": r.get::<_, String>(9),
                "stopReason": r.get::<_, Option<String>>(10),
                "firedCount": r.get::<_, i32>(11),
                "lastFiredAt": r.get::<_, Option<DateTime<Utc>>>(12).map(|d| d.to_rfc3339()),
                "createdAt": r.get::<_, DateTime<Utc>>(13).to_rfc3339(),
                "stoppedAt": r.get::<_, Option<DateTime<Utc>>>(14).map(|d| d.to_rfc3339()),
            })
        })
        .collect();
    Ok(json!({ "reminders": reminders }))
}

async fn list_reminders(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    list_reminders_inner(tx.tx.client(), &tx.schema, table_id, row_id).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateReminderInput {
    membership_id: Option<String>,
    schedule: String,
    time_of_day: Option<String>,
    weekday: Option<i16>,
    time_zone: Option<String>,
    once_at: Option<String>,
}

async fn create_reminder(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
    Json(input): Json<CreateReminderInput>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    if !VALID_REMINDER_SCHEDULES.contains(&input.schedule.as_str()) {
        return Err(RowWorkError::BadRequest("invalid-request"));
    }
    let target_member = match input.membership_id.as_deref() {
        Some(s) => Some(parse_uuid(s)?),
        None => None,
    };
    let once_at = match input.once_at.as_deref() {
        Some(s) => Some(
            DateTime::parse_from_rfc3339(s)
                .map_err(|_| RowWorkError::BadRequest("invalid-request"))?
                .with_timezone(&Utc),
        ),
        None => None,
    };
    let tz = input.time_zone.unwrap_or_else(|| "UTC".to_string());
    if tz.is_empty() || tz.len() > 64 {
        return Err(RowWorkError::BadRequest("invalid-request"));
    }
    if input.schedule == "once" && once_at.is_none() {
        return Err(RowWorkError::BadRequest("invalid-request"));
    }
    if input.schedule == "weekly" && input.weekday.is_none_or(|w| !(0..=6).contains(&w)) {
        return Err(RowWorkError::BadRequest("invalid-request"));
    }
    let next_fire_at = once_at.unwrap_or_else(|| Utc::now() + chrono::Duration::hours(24));

    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_rem = qualified(&tx.schema, "tf_task_reminders");
                    let rem_id = Uuid::new_v4();
                    let member_id = target_member.unwrap_or(actor.membership_id);
                    let time_of_day = if input.schedule == "once" {
                        None
                    } else {
                        Some(input.time_of_day.unwrap_or_else(|| "09:00:00".to_string()))
                    };
                    let weekday = if input.schedule == "weekly" {
                        input.weekday
                    } else {
                        None
                    };
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_rem} \
                                 (id, table_id, row_id, membership_id, created_by_membership_id, schedule, \
                                  time_of_day, weekday, time_zone, once_at, next_fire_at) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7::time, $8, $9, $10, $11)"
                            ),
                            &[
                                &rem_id,
                                &table_id,
                                &row_id,
                                &member_id,
                                &actor.membership_id,
                                &input.schedule,
                                &time_of_day,
                                &weekday,
                                &tz,
                                &once_at,
                                &next_fire_at,
                            ],
                        )
                        .await?;
                    list_reminders_inner(tx.tx.client(), &tx.schema, table_id, row_id).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

async fn cancel_reminder(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id, reminder_id)): Path<(String, String, String, String)>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let reminder_id = parse_uuid(&reminder_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_rem = qualified(&tx.schema, "tf_task_reminders");
                    let updated = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_rem} SET status = 'stopped', stop_reason = 'cancelled', \
                                 stopped_by_membership_id = $4, stopped_at = clock_timestamp(), next_fire_at = NULL \
                                 WHERE id = $1 AND table_id = $2 AND row_id = $3 AND status = 'active'"
                            ),
                            &[&reminder_id, &table_id, &row_id, &actor.membership_id],
                        )
                        .await?;
                    if updated == 0 {
                        return Err(RowWorkError::NotFound("not-found"));
                    }
                    list_reminders_inner(tx.tx.client(), &tx.schema, table_id, row_id).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

async fn list_clarifications(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let items = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_clar = qualified(&tx.schema, "tf_row_clarifications");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, table_id, row_id, agent_task_id, agent_id, sponsor_membership_id, \
                                 title, summary, fields, answers, status, created_at, answered_at, answered_by_membership_id, answered_via \
                                 FROM {t_clar} WHERE table_id = $1 AND row_id = $2 AND status = 'open' ORDER BY created_at DESC"
                            ),
                            &[&table_id, &row_id],
                        )
                        .await?;
                    Ok::<_, RowWorkError>(rows.iter().map(clarification_json).collect::<Vec<_>>())
                })
            },
        )
        .await?;

    Ok(Json(json!({ "items": items })))
}

fn clarification_json(r: &tokio_postgres::Row) -> Value {
    json!({
        "id": r.get::<_, Uuid>(0).to_string(),
        "tableId": r.get::<_, Uuid>(1).to_string(),
        "rowId": r.get::<_, Uuid>(2).to_string(),
        "agentTaskId": r.get::<_, Option<Uuid>>(3).map(|u| u.to_string()),
        "agentId": r.get::<_, Uuid>(4).to_string(),
        "sponsorMembershipId": r.get::<_, Uuid>(5).to_string(),
        "title": r.get::<_, String>(6),
        "summary": r.get::<_, String>(7),
        "fields": r.get::<_, Value>(8),
        "answers": r.get::<_, Option<Value>>(9),
        "status": r.get::<_, String>(10),
        "createdAt": r.get::<_, DateTime<Utc>>(11).to_rfc3339(),
        "answeredAt": r.get::<_, Option<DateTime<Utc>>>(12).map(|d| d.to_rfc3339()),
        "answeredByMembershipId": r.get::<_, Option<Uuid>>(13).map(|u| u.to_string()),
        "answeredVia": r.get::<_, Option<String>>(14),
    })
}

#[derive(Deserialize)]
struct AnswerClarificationInput {
    answers: Value,
}

async fn answer_clarification(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, row_id, clarification_id)): Path<(
        String,
        String,
        String,
        String,
    )>,
    Json(input): Json<AnswerClarificationInput>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let table_id = parse_uuid(&table_id)?;
    let row_id = parse_uuid(&row_id)?;
    let clarification_id = parse_uuid(&clarification_id)?;
    if !input.answers.is_object() {
        return Err(RowWorkError::BadRequest("invalid-request"));
    }
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let item = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_clar = qualified(&tx.schema, "tf_row_clarifications");
                    let existing = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT status FROM {t_clar} WHERE id = $1 AND table_id = $2 AND row_id = $3"
                            ),
                            &[&clarification_id, &table_id, &row_id],
                        )
                        .await?
                        .ok_or(RowWorkError::NotFound("not-found"))?;
                    let status: String = existing.get(0);
                    if status != "open" {
                        return Err(RowWorkError::Conflict("already-answered"));
                    }
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "UPDATE {t_clar} SET answers = $1, status = 'answered', answered_at = clock_timestamp(), \
                                 answered_by_membership_id = $2, answered_via = 'web' \
                                 WHERE id = $3 AND table_id = $4 AND row_id = $5 \
                                 RETURNING id, table_id, row_id, agent_task_id, agent_id, sponsor_membership_id, \
                                 title, summary, fields, answers, status, created_at, answered_at, answered_by_membership_id, answered_via"
                            ),
                            &[
                                &input.answers,
                                &actor.membership_id,
                                &clarification_id,
                                &table_id,
                                &row_id,
                            ],
                        )
                        .await?;
                    Ok::<_, RowWorkError>(clarification_json(&row))
                })
            },
        )
        .await?;

    Ok(Json(json!({ "item": item })))
}

async fn list_task_keys(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let (table_id, keys) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_sys = qualified(&tx.schema, "tf_system_tables");
                    let table_id: Option<String> = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT table_id FROM {t_sys} WHERE kind = 'tasks' LIMIT 1"),
                            &[],
                        )
                        .await?
                        .map(|r| r.get::<_, Uuid>(0).to_string());
                    let t_keys = qualified(&tx.schema, "tf_task_keys");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!("SELECT row_id, number FROM {t_keys} ORDER BY number ASC"),
                            &[],
                        )
                        .await?;
                    let keys = rows
                        .iter()
                        .map(|r| {
                            let num: i32 = r.get(1);
                            json!({
                                "rowId": r.get::<_, Uuid>(0).to_string(),
                                "number": num,
                                "key": format!("TUL-{num:03}"),
                            })
                        })
                        .collect::<Vec<_>>();
                    Ok::<_, RowWorkError>((table_id, keys))
                })
            },
        )
        .await?;

    Ok(Json(json!({ "tableId": table_id, "keys": keys })))
}

async fn get_task_by_key(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, key)): Path<(String, String)>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let upper = key.to_ascii_uppercase();
    let num_str = upper
        .strip_prefix("TUL-")
        .ok_or(RowWorkError::BadRequest("invalid-request"))?;
    if num_str.is_empty() || num_str.len() > 10 || !num_str.chars().all(|c| c.is_ascii_digit()) {
        return Err(RowWorkError::BadRequest("invalid-request"));
    }
    let number: i32 = num_str
        .parse()
        .map_err(|_| RowWorkError::BadRequest("invalid-request"))?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_keys = qualified(&tx.schema, "tf_task_keys");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT table_id, row_id, number FROM {t_keys} WHERE number = $1 LIMIT 1"
                            ),
                            &[&number],
                        )
                        .await?
                        .ok_or(RowWorkError::NotFound("not-found"))?;
                    let table_id: Uuid = row.get(0);
                    let row_id: Uuid = row.get(1);
                    let thread =
                        build_thread_payload(tx.tx.client(), &tx.schema, table_id, row_id).await?;
                    Ok::<_, RowWorkError>(json!({
                        "key": format!("TUL-{number:03}"),
                        "tableId": table_id.to_string(),
                        "rowId": row_id.to_string(),
                        "thread": thread,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

async fn list_inbox(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let items = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_inbox = qualified(&tx.schema, "tf_inbox_items");
                    let t_cat = qualified(&tx.schema, "tf_table_catalog");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT i.id, i.kind, i.table_id, COALESCE(c.display_name, '') AS table_name, \
                                        i.row_id, i.source_id, i.summary, i.created_at \
                                 FROM {t_inbox} i \
                                 LEFT JOIN {t_cat} c ON c.id = i.table_id \
                                 WHERE i.membership_id = $1 AND i.done_at IS NULL AND i.resolved_at IS NULL \
                                 ORDER BY i.created_at DESC LIMIT 200"
                            ),
                            &[&actor.membership_id],
                        )
                        .await?;
                    Ok::<_, RowWorkError>(
                        rows.iter()
                            .map(|r| {
                                let kind: String = r.get(1);
                                let source_id = r.get::<_, Uuid>(5).to_string();
                                let mut obj = json!({
                                    "id": r.get::<_, Uuid>(0).to_string(),
                                    "kind": kind,
                                    "tableId": r.get::<_, Uuid>(2).to_string(),
                                    "tableName": r.get::<_, String>(3),
                                    "rowId": r.get::<_, Uuid>(4).to_string(),
                                    "summary": r.get::<_, Option<String>>(6),
                                    "createdAt": r.get::<_, DateTime<Utc>>(7).to_rfc3339(),
                                });
                                if kind == "reminder"
                                    && let Some(map) = obj.as_object_mut()
                                {
                                    map.insert("reminderId".into(), json!(source_id));
                                }
                                obj
                            })
                            .collect::<Vec<_>>(),
                    )
                })
            },
        )
        .await?;

    let open = items.len();
    Ok(Json(json!({ "items": items, "open": open })))
}

async fn mark_inbox_done(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, item_id)): Path<(String, String)>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let item_id = parse_uuid(&item_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_inbox = qualified(&tx.schema, "tf_inbox_items");
                    let updated = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_inbox} SET done_at = clock_timestamp() \
                                 WHERE id = $1 AND membership_id = $2 AND done_at IS NULL"
                            ),
                            &[&item_id, &actor.membership_id],
                        )
                        .await?;
                    if updated == 0 {
                        return Err(RowWorkError::NotFound("not-found"));
                    }
                    Ok::<_, RowWorkError>(())
                })
            },
        )
        .await?;

    Ok(Json(json!({ "ok": true })))
}

async fn get_inbox_slack(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let muted = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_muted = qualified(&tx.schema, "tf_inbox_slack_muted");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT kind FROM {t_muted} WHERE membership_id = $1 ORDER BY kind ASC"
                            ),
                            &[&actor.membership_id],
                        )
                        .await?;
                    Ok::<_, RowWorkError>(
                        rows.iter()
                            .map(|r| r.get::<_, String>(0))
                            .collect::<Vec<_>>(),
                    )
                })
            },
        )
        .await?;

    Ok(Json(json!({ "muted": muted })))
}

#[derive(Deserialize)]
struct SetInboxSlackInput {
    muted: Vec<String>,
}

async fn set_inbox_slack(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(input): Json<SetInboxSlackInput>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    for kind in &input.muted {
        if !VALID_INBOX_KINDS.contains(&kind.as_str()) {
            return Err(RowWorkError::BadRequest("invalid-request"));
        }
    }
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();
    let muted_in = input.muted.clone();

    let muted = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let t_muted = qualified(&tx.schema, "tf_inbox_slack_muted");
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_muted} WHERE membership_id = $1"),
                            &[&actor.membership_id],
                        )
                        .await?;
                    for kind in &muted_in {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_muted} (membership_id, kind) VALUES ($1, $2) ON CONFLICT DO NOTHING"
                                ),
                                &[&actor.membership_id, kind],
                            )
                            .await?;
                    }
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT kind FROM {t_muted} WHERE membership_id = $1 ORDER BY kind ASC"
                            ),
                            &[&actor.membership_id],
                        )
                        .await?;
                    Ok::<_, RowWorkError>(
                        rows.iter()
                            .map(|r| r.get::<_, String>(0))
                            .collect::<Vec<_>>(),
                    )
                })
            },
        )
        .await?;

    Ok(Json(json!({ "muted": muted })))
}

async fn load_limits(client: &tokio_postgres::Client, schema: &str) -> Result<Value, RowWorkError> {
    let t_ws = qualified(schema, "tf_workspace_assignment_limits");
    let t_ag = qualified(schema, "tf_agent_assignment_limits");
    let ws = client
        .query_opt(
            &format!(
                "SELECT concurrent, time_zone, daily_credits FROM {t_ws} WHERE singleton = true"
            ),
            &[],
        )
        .await?;
    let (concurrent, time_zone, daily_credits) = match ws {
        Some(r) => (
            r.get::<_, i32>(0),
            r.get::<_, String>(1),
            r.get::<_, Option<i32>>(2),
        ),
        None => (10, "UTC".to_string(), None),
    };
    let ag_rows = client
        .query(
            &format!("SELECT agent_id, concurrent, daily_runs, daily_credits FROM {t_ag} ORDER BY agent_id"),
            &[],
        )
        .await?;
    let agents: Vec<Value> = ag_rows
        .iter()
        .map(|r| {
            json!({
                "agentId": r.get::<_, Uuid>(0).to_string(),
                "concurrent": r.get::<_, i32>(1),
                "dailyRuns": r.get::<_, Option<i32>>(2),
                "dailyCredits": r.get::<_, Option<i32>>(3),
            })
        })
        .collect();
    Ok(json!({
        "workspace": {
            "concurrent": concurrent,
            "timeZone": time_zone,
            "dailyCredits": daily_credits,
        },
        "agents": agents,
    }))
}

async fn get_assignment_limits(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    load_limits(tx.tx.client(), &tx.schema).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentLimitInput {
    agent_id: String,
    concurrent: i32,
    daily_runs: Option<i32>,
    daily_credits: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceLimitInput {
    concurrent: i32,
    time_zone: Option<String>,
    daily_credits: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetAssignmentLimitsInput {
    workspace: WorkspaceLimitInput,
    #[serde(default)]
    agents: Vec<AgentLimitInput>,
}

async fn set_assignment_limits(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(input): Json<SetAssignmentLimitsInput>,
) -> Result<Json<Value>, RowWorkError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id)?;
    if !(1..=100).contains(&input.workspace.concurrent) {
        return Err(RowWorkError::BadRequest("invalid-request"));
    }
    let tz = input
        .workspace
        .time_zone
        .unwrap_or_else(|| "UTC".to_string());
    if tz.is_empty() || tz.len() > 64 {
        return Err(RowWorkError::BadRequest("invalid-request"));
    }
    if input
        .workspace
        .daily_credits
        .is_some_and(|c| !(1..=1_000_000).contains(&c))
    {
        return Err(RowWorkError::BadRequest("invalid-request"));
    }
    let mut parsed_agents = Vec::with_capacity(input.agents.len());
    for ag in input.agents {
        let aid = parse_uuid(&ag.agent_id)?;
        if !(1..=20).contains(&ag.concurrent) {
            return Err(RowWorkError::BadRequest("invalid-request"));
        }
        if ag.daily_runs.is_some_and(|r| !(1..=10_000).contains(&r)) {
            return Err(RowWorkError::BadRequest("invalid-request"));
        }
        if ag
            .daily_credits
            .is_some_and(|c| !(1..=1_000_000).contains(&c))
        {
            return Err(RowWorkError::BadRequest("invalid-request"));
        }
        parsed_agents.push((aid, ag.concurrent, ag.daily_runs, ag.daily_credits));
    }

    let runtime = runtime_or_503(&state)?;
    let uid = user.id.clone();

    let payload = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    if current_member(tx.tx.client(), &tx.schema, &actor).await?.role != WorkspaceRole::Admin {
                        return Err(RowWorkError::NotFound("not-found"));
                    }
                    let t_ws = qualified(&tx.schema, "tf_workspace_assignment_limits");
                    let t_ag = qualified(&tx.schema, "tf_agent_assignment_limits");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_ws} (singleton, concurrent, time_zone, daily_credits) \
                                 VALUES (true, $1, $2, $3) \
                                 ON CONFLICT (singleton) DO UPDATE \
                                 SET concurrent = EXCLUDED.concurrent, time_zone = EXCLUDED.time_zone, daily_credits = EXCLUDED.daily_credits"
                            ),
                            &[&input.workspace.concurrent, &tz, &input.workspace.daily_credits],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(&format!("DELETE FROM {t_ag}"), &[])
                        .await?;
                    for (aid, conc, dr, dc) in parsed_agents {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_ag} (agent_id, concurrent, daily_runs, daily_credits) \
                                     VALUES ($1, $2, $3, $4)"
                                ),
                                &[&aid, &conc, &dr, &dc],
                            )
                            .await?;
                    }
                    load_limits(tx.tx.client(), &tx.schema).await
                })
            },
        )
        .await?;

    Ok(Json(payload))
}
