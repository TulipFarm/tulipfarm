use std::convert::Infallible;
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use futures_util::stream;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::broadcast::error::RecvError;
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, HumanActor, LockMode, current_member, lock_authorization, resolve_human,
};
use tulipfarm_db::get_i64;
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};
use crate::events::{CONVERSATION_EVENT_CHANNEL, StreamEvent};

const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/conversations",
            get(list_conversations_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/pages",
            post(list_conversations_pages_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/destinations",
            get(list_destinations_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/pinned",
            get(list_pinned_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}",
            get(get_conversation_handler)
                .put(create_conversation_handler)
                .patch(update_conversation_handler)
                .delete(delete_conversation_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/move",
            post(move_conversation_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/file-audience",
            post(conversation_file_audience_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/events",
            get(stream_conversation_events_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/messages",
            get(list_messages_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/messages/pages",
            post(list_messages_pages_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/messages/{messageId}",
            put(put_message_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/maintenance",
            get(get_maintenance_handler).put(put_maintenance_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/approvals/{requestId}",
            get(get_approval_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/approvals/{requestId}/decision",
            put(put_approval_decision_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/compactions/{compactionId}",
            get(get_compaction_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/requests/{requestId}",
            get(get_request_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/requests/{requestId}/responses/{responseId}",
            put(put_request_response_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/requests/{requestId}/cancel",
            post(cancel_request_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/uploads/{uploadId}",
            get(get_upload_handler).put(put_upload_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/uploads/{uploadId}/content",
            put(put_upload_content_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/attachments/{uploadId}/content",
            get(get_attachment_content_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/turns/{turnId}/retry",
            post(retry_turn_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/turns/{turnId}/cancel",
            post(cancel_turn_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/turns/{turnId}/subagents/stop",
            post(stop_subagents_handler),
        )
}

#[derive(Debug)]
enum ConvError {
    Auth(AuthRejection),
    BadRequest(&'static str),
    NotFound(&'static str),
    Conflict(&'static str),
    PayloadTooLarge,
    Unavailable,
    Internal(String),
}

impl From<AuthRejection> for ConvError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<AccessError> for ConvError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound("conversation-not-found")
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<StorageError> for ConvError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

impl From<tokio_postgres::Error> for ConvError {
    fn from(err: tokio_postgres::Error) -> Self {
        if let Some(db) = err.as_db_error() {
            Self::Internal(format!(
                "db error [{}]: {} (detail: {:?}, hint: {:?})",
                db.code().code(),
                db.message(),
                db.detail(),
                db.hint()
            ))
        } else {
            Self::Internal(format!("{err:?}"))
        }
    }
}

impl IntoResponse for ConvError {
    fn into_response(self) -> Response {
        match self {
            Self::Auth(r) => return r.into_response(),
            Self::BadRequest(code) => (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))),
            Self::NotFound(code) => (StatusCode::NOT_FOUND, Json(json!({ "error": code }))),
            Self::Conflict(code) => (StatusCode::CONFLICT, Json(json!({ "error": code }))),
            Self::PayloadTooLarge => (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(json!({ "error": "attachment-too-large" })),
            ),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "conversation-unavailable" })),
            ),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "conversation handler failed");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "conversation-operation-failed" })),
                )
            }
        }
        .into_response()
    }
}

fn require_runtime(
    state: &AppState,
) -> Result<&tulipfarm_workspace_storage::WorkspaceRuntime, ConvError> {
    state
        .workspace_runtime
        .as_deref()
        .ok_or(ConvError::Unavailable)
}

async fn lock_and_resolve<C: GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
    mode: LockMode,
) -> Result<HumanActor, AccessError> {
    lock_authorization(client, schema, mode, true, None).await?;
    let actor = resolve_human(client, schema, user_id).await?;
    current_member(client, schema, &actor).await?;
    Ok(actor)
}

fn chat_row_to_json(row: &tokio_postgres::Row) -> Value {
    json!({
        "id": row.get::<_, Uuid>(0),
        "title": row.get::<_, Option<String>>(1).unwrap_or_default(),
        "titleRevision": get_i64(row, 2),
        "titleManual": row.get::<_, bool>(3),
        "archived": row.get::<_, bool>(4),
        "pinned": row.get::<_, bool>(5),
        "isClosed": row.get::<_, bool>(6),
        "activityAt": row.get::<_, DateTime<Utc>>(7).to_rfc3339(),
        "createdAt": row.get::<_, DateTime<Utc>>(8).to_rfc3339(),
        "projectId": row.get::<_, Option<Uuid>>(9),
        "model": row.get::<_, Option<String>>(10),
    })
}

async fn require_chat_access<C: GenericClient>(
    client: &C,
    schema: &str,
    actor: &HumanActor,
    chat_id: Uuid,
) -> Result<Value, ConvError> {
    let t_conv = qualified(schema, "tf_conversations");
    let t_pins = qualified(schema, "tf_conversation_pins");
    let t_turns = qualified(schema, "tf_conversation_turns");
    let t_pm = qualified(schema, "tf_project_members");
    let row = client
        .query_opt(
            &format!(
                "SELECT c.id, c.title, c.title_revision, c.title_manual, \
                        (c.archived_at IS NOT NULL) AS archived, \
                        (p.conversation_id IS NOT NULL) AS pinned, \
                        COALESCE((to_jsonb(c)->>'is_closed')::boolean, false) AS is_closed, \
                        c.activity_at, c.created_at, c.project_id, \
                        (SELECT t.responder FROM {t_turns} t \
                         WHERE t.conversation_id = c.id \
                         ORDER BY t.accepted_sequence DESC LIMIT 1) AS model \
                 FROM {t_conv} c \
                 LEFT JOIN {t_pins} p \
                   ON p.conversation_id = c.id AND p.membership_id = $2 \
                 WHERE c.id = $1 AND c.deleted_at IS NULL \
                   AND ( \
                     (c.project_id IS NULL AND c.owner_membership_id = $2) \
                     OR (c.project_id IS NOT NULL AND EXISTS ( \
                       SELECT 1 FROM {t_pm} pm \
                       WHERE pm.project_id = c.project_id \
                         AND pm.membership_id = $2 \
                         AND pm.removed_at IS NULL \
                     )) \
                   )"
            ),
            &[&chat_id, &actor.membership_id],
        )
        .await?
        .ok_or(ConvError::NotFound("conversation-not-found"))?;
    Ok(chat_row_to_json(&row))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListConversationsQuery {
    #[serde(default)]
    project_id: Option<Uuid>,
    #[serde(default)]
    archived: Option<String>,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    limit: Option<i64>,
}

async fn query_conversation_page<C: GenericClient>(
    client: &C,
    schema: &str,
    membership_id: Uuid,
    show_archived: bool,
    project_id: Option<Uuid>,
    search_pattern: Option<&str>,
    limit: i64,
) -> Result<(Vec<Value>, Option<String>, String), ConvError> {
    let t_conv = qualified(schema, "tf_conversations");
    let t_pins = qualified(schema, "tf_conversation_pins");
    let t_turns = qualified(schema, "tf_conversation_turns");
    let t_pm = qualified(schema, "tf_project_members");
    let archive_clause = if show_archived {
        "c.archived_at IS NOT NULL"
    } else {
        "c.archived_at IS NULL"
    };
    let scope_clause = format!(
        "(($2::uuid IS NULL AND c.owner_membership_id = $1 AND c.project_id IS NULL) \
          OR ($2::uuid IS NOT NULL AND c.project_id = $2 AND EXISTS ( \
            SELECT 1 FROM {t_pm} pm \
            WHERE pm.project_id = c.project_id \
              AND pm.membership_id = $1 \
              AND pm.removed_at IS NULL \
          )))"
    );
    let rows = client
        .query(
            &format!(
                "SELECT c.id, c.title, c.title_revision, c.title_manual, \
                        (c.archived_at IS NOT NULL) AS archived, \
                        (p.conversation_id IS NOT NULL) AS pinned, \
                        COALESCE((to_jsonb(c)->>'is_closed')::boolean, false) AS is_closed, \
                        c.activity_at, c.created_at, c.project_id, \
                        (SELECT t.responder FROM {t_turns} t \
                         WHERE t.conversation_id = c.id \
                         ORDER BY t.accepted_sequence DESC LIMIT 1) AS model \
                 FROM {t_conv} c \
                 LEFT JOIN {t_pins} p \
                   ON p.conversation_id = c.id AND p.membership_id = $1 \
                 WHERE c.deleted_at IS NULL AND {archive_clause} AND {scope_clause} \
                   AND ($3::text IS NULL OR LOWER(COALESCE(c.title, '')) LIKE $3) \
                 ORDER BY c.activity_at DESC, c.id DESC \
                 LIMIT $4"
            ),
            &[&membership_id, &project_id, &search_pattern, &(limit + 1)],
        )
        .await?;
    let has_more = rows.len() as i64 > limit;
    let page_rows = if has_more {
        &rows[..limit as usize]
    } else {
        &rows[..]
    };
    let chats: Vec<Value> = page_rows.iter().map(chat_row_to_json).collect();
    let next_cursor: Option<String> = if has_more {
        page_rows.last().map(|r| r.get::<_, Uuid>(0).to_string())
    } else {
        None
    };
    let digest = hex::encode(Sha256::digest(
        serde_json::to_vec(&json!({ "chats": &chats, "nextCursor": &next_cursor }))
            .unwrap_or_default(),
    ));
    Ok((chats, next_cursor, digest))
}

async fn list_conversations_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Query(query): Query<ListConversationsQuery>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    let show_archived = query.archived.as_deref() == Some("true");
    let project_id = query.project_id;
    let search_pattern = query
        .query
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("%{}%", s.to_lowercase()));

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let search_pattern = search_pattern.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let (chats, next_cursor, digest) = query_conversation_page(
                        tx.tx.client(),
                        &tx.schema,
                        actor.membership_id,
                        show_archived,
                        project_id,
                        search_pattern.as_deref(),
                        limit,
                    )
                    .await?;
                    Ok::<_, ConvError>(json!({
                        "chats": chats,
                        "digest": digest,
                        "nextCursor": next_cursor,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PagesBody {
    #[serde(default)]
    archived: Option<bool>,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    project_id: Option<Uuid>,
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    known: Vec<Option<String>>,
}

async fn list_conversations_pages_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Json(body): Json<PagesBody>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    let limit = body.limit.unwrap_or(50).clamp(1, 200);
    let show_archived = body.archived.unwrap_or(false);
    let project_id = body.project_id;
    let search_pattern = body
        .query
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("%{}%", s.to_lowercase()));
    let known_first = body
        .known
        .first()
        .and_then(|k| k.as_deref())
        .map(str::to_string);

    let page = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let search_pattern = search_pattern.clone();
                let known_first = known_first.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let (chats, next_cursor, digest) = query_conversation_page(
                        tx.tx.client(),
                        &tx.schema,
                        actor.membership_id,
                        show_archived,
                        project_id,
                        search_pattern.as_deref(),
                        limit,
                    )
                    .await?;
                    if known_first.as_deref() == Some(digest.as_str()) {
                        Ok::<_, ConvError>(json!({ "digest": digest }))
                    } else {
                        Ok::<_, ConvError>(json!({
                            "digest": digest,
                            "value": {
                                "chats": chats,
                                "nextCursor": next_cursor,
                            },
                        }))
                    }
                })
            },
        )
        .await?;
    Ok(Json(json!({ "pages": [page] })))
}

async fn list_destinations_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let chats = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_conv = qualified(&tx.schema, "tf_conversations");
                    let t_proj = qualified(&tx.schema, "tf_projects");
                    let t_pm = qualified(&tx.schema, "tf_project_members");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT c.id, c.title, c.activity_at, c.project_id, p.name \
                                 FROM {t_conv} c \
                                 LEFT JOIN {t_proj} p ON p.id = c.project_id \
                                 WHERE c.deleted_at IS NULL AND c.archived_at IS NULL \
                                   AND ( \
                                     (c.project_id IS NULL AND c.owner_membership_id = $1) \
                                     OR (c.project_id IS NOT NULL AND p.archived_at IS NULL AND EXISTS ( \
                                       SELECT 1 FROM {t_pm} pm \
                                       WHERE pm.project_id = c.project_id \
                                         AND pm.membership_id = $1 \
                                         AND pm.removed_at IS NULL \
                                     )) \
                                   ) \
                                 ORDER BY c.activity_at DESC, c.id DESC \
                                 LIMIT 50"
                            ),
                            &[&actor.membership_id],
                        )
                        .await?;
                    Ok::<_, ConvError>(
                        rows.into_iter()
                            .map(|r| {
                                json!({
                                    "id": r.get::<_, Uuid>(0),
                                    "title": r.get::<_, Option<String>>(1).unwrap_or_default(),
                                    "activityAt": r.get::<_, DateTime<Utc>>(2).to_rfc3339(),
                                    "projectId": r.get::<_, Option<Uuid>>(3),
                                    "projectName": r.get::<_, Option<String>>(4),
                                })
                            })
                            .collect::<Vec<_>>(),
                    )
                })
            },
        )
        .await?;
    Ok(Json(json!({ "chats": chats })))
}

async fn list_pinned_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let items = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_pins = qualified(&tx.schema, "tf_conversation_pins");
                    let t_conv = qualified(&tx.schema, "tf_conversations");
                    let t_turns = qualified(&tx.schema, "tf_conversation_turns");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT c.id, c.title, c.title_revision, c.title_manual, \
                                        (c.archived_at IS NOT NULL) AS archived, \
                                        TRUE AS pinned, \
                                        COALESCE((to_jsonb(c)->>'is_closed')::boolean, false) AS is_closed, \
                                        c.activity_at, c.created_at, c.project_id, \
                                        (SELECT t.responder FROM {t_turns} t \
                                         WHERE t.conversation_id = c.id \
                                         ORDER BY t.accepted_sequence DESC LIMIT 1) AS model \
                                 FROM {t_pins} p JOIN {t_conv} c ON c.id = p.conversation_id \
                                 WHERE p.membership_id = $1 AND c.deleted_at IS NULL AND c.archived_at IS NULL \
                                 ORDER BY p.pinned_at DESC \
                                 LIMIT 50"
                            ),
                            &[&actor.membership_id],
                        )
                        .await?;
                    Ok::<_, ConvError>(rows.iter().map(chat_row_to_json).collect::<Vec<_>>())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "chats": items })))
}

async fn get_conversation_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let conv = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await
                })
            },
        )
        .await?;
    Ok(Json(conv))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateConversationBody {
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    title: Option<String>,
}

async fn create_conversation_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<CreateConversationBody>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    let kind = body.kind.unwrap_or_else(|| "private".to_string());
    let title = body.title;

    let conv = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let t_conv = qualified(&tx.schema, "tf_conversations");
                    let trimmed = title.as_deref().map(str::trim).filter(|s| !s.is_empty());
                    let title_val = trimmed.unwrap_or("New chat");
                    let title_manual = trimmed.is_some();
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_conv} \
                                 (id, kind, owner_user_id, owner_membership_id, title, title_revision, title_manual, activity_at, created_at, next_message_sequence) \
                                 VALUES ($1, $2, $3, $4, $5, 1, $6, clock_timestamp(), clock_timestamp(), 1) \
                                 ON CONFLICT (id) DO NOTHING"
                            ),
                            &[&chat_id, &kind, &user_id, &actor.membership_id, &title_val, &title_manual],
                        )
                        .await?;
                    require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await
                })
            },
        )
        .await?;
    Ok(Json(conv))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateConversationBody {
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    archived: Option<bool>,
    #[serde(default)]
    pinned: Option<bool>,
}

async fn update_conversation_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<UpdateConversationBody>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let conv = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ = require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_conv = qualified(&tx.schema, "tf_conversations");
                    if let Some(title) = body.title {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_conv} SET title = $2, title_revision = title_revision + 1, title_manual = TRUE WHERE id = $1"
                                ),
                                &[&chat_id, &title],
                            )
                            .await?;
                    }
                    if let Some(archived) = body.archived {
                        let sql = if archived {
                            format!("UPDATE {t_conv} SET archived_at = clock_timestamp() WHERE id = $1")
                        } else {
                            format!("UPDATE {t_conv} SET archived_at = NULL WHERE id = $1")
                        };
                        tx.tx.client().execute(&sql, &[&chat_id]).await?;
                    }
                    if let Some(pinned) = body.pinned {
                        let t_pins = qualified(&tx.schema, "tf_conversation_pins");
                        if pinned {
                            tx.tx
                                .client()
                                .execute(
                                    &format!(
                                        "INSERT INTO {t_pins} (membership_id, conversation_id, pinned_at) \
                                         VALUES ($1, $2, clock_timestamp()) ON CONFLICT DO NOTHING"
                                    ),
                                    &[&actor.membership_id, &chat_id],
                                )
                                .await?;
                        } else {
                            tx.tx
                                .client()
                                .execute(
                                    &format!(
                                        "DELETE FROM {t_pins} WHERE membership_id = $1 AND conversation_id = $2"
                                    ),
                                    &[&actor.membership_id, &chat_id],
                                )
                                .await?;
                        }
                    }
                    require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await
                })
            },
        )
        .await?;
    Ok(Json(conv))
}

async fn delete_conversation_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_conv = qualified(&tx.schema, "tf_conversations");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_conv} SET deleted_at = COALESCE(deleted_at, clock_timestamp()) WHERE id = $1"
                            ),
                            &[&chat_id],
                        )
                        .await?;
                    Ok::<_, ConvError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "deleted": true })))
}

async fn move_conversation_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    if !body.is_object() {
        return Err(ConvError::BadRequest("invalid-request"));
    }

    let conv = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await
                })
            },
        )
        .await?;
    Ok(Json(conv))
}

async fn conversation_file_audience_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    if !body.is_object() {
        return Err(ConvError::BadRequest("invalid-request"));
    }
    let file_ids: Vec<Uuid> = body
        .get("fileIds")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter_map(|s| Uuid::parse_str(s).ok())
                .collect()
        })
        .unwrap_or_default();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let file_ids = file_ids.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    let actor =
                        lock_and_resolve(client, &tx.schema, &user_id, LockMode::Read).await?;
                    let chat = require_chat_access(client, &tx.schema, &actor, chat_id).await?;
                    let files_t = qualified(&tx.schema, "tf_files");
                    let mut out = Vec::with_capacity(file_ids.len());
                    for fid in file_ids {
                        let exists = client
                            .query_opt(
                                &format!(
                                    "SELECT 1 FROM {files_t} WHERE id = $1 AND deleted_at IS NULL"
                                ),
                                &[&fid],
                            )
                            .await
                            .ok()
                            .flatten()
                            .is_some();
                        out.push(json!({
                            "fileId": fid,
                            "status": if exists { "ready" } else { "unavailable" },
                        }));
                    }
                    Ok::<_, ConvError>(json!({
                        "projectId": chat.get("projectId").cloned().unwrap_or(Value::Null),
                        "files": out,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn stream_conversation_events_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(Uuid, Uuid)>,
) -> Result<Response, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    Ok::<_, ConvError>(())
                })
            },
        )
        .await?;

    let rx = state.events.subscribe_conversation(workspace_id, chat_id);
    let initial = Event::default().event("resync").data("{}");

    let event_stream = stream::unfold((Some(initial), rx), move |(first, mut rx)| async move {
        if let Some(ev) = first {
            return Some((Ok::<Event, Infallible>(ev), (None, rx)));
        }
        loop {
            match rx.recv().await {
                Ok(ev) => {
                    let (kind, data) = match ev {
                        StreamEvent::Resync { .. } => ("resync".to_string(), "{}".to_string()),
                        StreamEvent::ConversationEvent { mut payload, .. } => {
                            let Some(kind) = payload
                                .get("kind")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                            else {
                                continue;
                            };
                            if let Some(map) = payload.as_object_mut() {
                                map.remove("kind");
                                map.remove("workspaceId");
                                map.remove("conversationId");
                            }
                            (kind, payload.to_string())
                        }
                        StreamEvent::RecommendationEvent { .. } => continue,
                    };
                    return Some((
                        Ok::<Event, Infallible>(Event::default().event(kind).data(data)),
                        (None, rx),
                    ));
                }
                Err(RecvError::Lagged(_)) => {
                    let ev = Event::default().event("resync").data("{}");
                    return Some((Ok::<Event, Infallible>(ev), (None, rx)));
                }
                Err(RecvError::Closed) => return None,
            }
        }
    });

    let sse = Sse::new(event_stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    );
    let mut resp = sse.into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp.headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));
    Ok(resp)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessagesQuery {
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    before: Option<i64>,
}

async fn list_messages_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(Uuid, Uuid)>,
    Query(query): Query<MessagesQuery>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    let limit = query.limit.unwrap_or(50).clamp(1, 200);

    let (_chat, messages, next_before, digest) = fetch_messages_page(
        runtime,
        workspace_id,
        &user_id,
        chat_id,
        query.before,
        limit,
    )
    .await?;
    Ok(Json(json!({
        "messages": messages,
        "nextBefore": next_before,
        "hasGitHubProposals": false,
        "digest": digest,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessagesPagesBody {
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    before: Option<i64>,
    #[serde(default)]
    known: Vec<Option<String>>,
}

async fn list_messages_pages_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<MessagesPagesBody>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    let limit = body.limit.unwrap_or(50).clamp(1, 200);
    let known_first = body
        .known
        .first()
        .and_then(|k| k.as_deref())
        .map(str::to_string);

    let (chat, messages, next_before, digest) =
        fetch_messages_page(runtime, workspace_id, &user_id, chat_id, body.before, limit).await?;
    let page = if known_first.as_deref() == Some(digest.as_str()) {
        json!({ "digest": digest })
    } else {
        json!({
            "digest": digest,
            "value": {
                "messages": messages,
                "nextBefore": next_before,
                "hasGitHubProposals": false,
            },
        })
    };
    Ok(Json(json!({
        "chat": chat,
        "pages": [page],
    })))
}

async fn fetch_messages_page(
    runtime: &tulipfarm_workspace_storage::WorkspaceRuntime,
    workspace_id: Uuid,
    user_id: &str,
    chat_id: Uuid,
    before: Option<i64>,
    limit: i64,
) -> Result<(Value, Vec<Value>, Option<i64>, String), ConvError> {
    let uid = user_id.to_string();
    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &uid, LockMode::Read).await?;
                    let chat =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_msg = qualified(&tx.schema, "tf_conversation_messages");
                    let t_parts = qualified(&tx.schema, "tf_conversation_parts");
                    let t_turns = qualified(&tx.schema, "tf_conversation_turns");
                    let before_i32 = before.and_then(|b| i32::try_from(b).ok());
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT m.id, m.sequence, m.author_kind, m.created_at, \
                                 COALESCE((SELECT jsonb_agg( \
                                   CASE p.kind \
                                     WHEN 'text' THEN jsonb_strip_nulls(jsonb_build_object('kind', p.kind, 'text', p.text, 'content', p.rich_content)) \
                                     WHEN 'attachment' THEN jsonb_build_object('kind', p.kind, 'attachmentId', to_jsonb(p)->>'attachment_id') \
                                     WHEN 'file' THEN jsonb_build_object('kind', p.kind, 'fileId', to_jsonb(p)->>'file_id') \
                                     WHEN 'google-file' THEN jsonb_build_object('kind', p.kind, 'fileId', to_jsonb(p)->'google_file'->>'fileId', 'name', to_jsonb(p)->'google_file'->>'name', 'mimeType', to_jsonb(p)->'google_file'->>'mimeType') \
                                     WHEN 'request' THEN jsonb_build_object('kind', p.kind, 'requestId', to_jsonb(p)->>'request_id') \
                                     WHEN 'response' THEN jsonb_build_object('kind', p.kind, 'responseId', to_jsonb(p)->>'response_id') \
                                     WHEN 'layout' THEN jsonb_build_object('kind', p.kind, 'text', p.text, 'layout', to_jsonb(p)->'layout') \
                                     WHEN 'layout-action' THEN jsonb_build_object('kind', p.kind, 'action', to_jsonb(p)->'layout_action') \
                                     WHEN 'code-session' THEN jsonb_build_object('kind', p.kind, 'sessionId', to_jsonb(p)->>'code_session_id') \
                                     WHEN 'skill' THEN jsonb_build_object('kind', p.kind, 'skillId', to_jsonb(p)->>'skill_id', 'revision', COALESCE((to_jsonb(p)->>'skill_revision')::int, 1), 'name', COALESCE(to_jsonb(p)->>'skill_name', '')) \
                                     WHEN 'skill-use' THEN jsonb_build_object('kind', p.kind, 'skillId', to_jsonb(p)->>'skill_id', 'revision', COALESCE((to_jsonb(p)->>'skill_revision')::int, 1), 'name', COALESCE(to_jsonb(p)->>'skill_name', '')) \
                                     ELSE jsonb_build_object('kind', p.kind, 'approvalId', to_jsonb(p)->>'approval_id') \
                                   END ORDER BY p.ordinal) \
                                   FROM {t_parts} p WHERE p.message_id = m.id), '[]'::jsonb) AS parts, \
                                 CASE WHEN t.id IS NULL THEN NULL ELSE jsonb_strip_nulls(jsonb_build_object( \
                                   'id', t.id, \
                                   'status', t.status, \
                                   'generation', t.generation, \
                                   'epoch', t.attempt_epoch, \
                                   'errorCode', t.error_code, \
                                   'mode', CASE WHEN (to_jsonb(t)->>'planning_mode')::boolean THEN 'plan' END \
                                 )) END AS turn \
                                 FROM {t_msg} m \
                                 LEFT JOIN {t_turns} t ON t.source_message_id = m.id \
                                 WHERE m.conversation_id = $1 \
                                   AND ($2::int IS NULL OR m.sequence < $2) \
                                 ORDER BY m.sequence DESC LIMIT $3"
                            ),
                            &[&chat_id, &before_i32, &(limit + 1)],
                        )
                        .await?;
                    let has_more = rows.len() as i64 > limit;
                    let mut page_rows = if has_more {
                        rows[..limit as usize].to_vec()
                    } else {
                        rows
                    };
                    page_rows.reverse();
                    let next_before = if has_more {
                        page_rows.first().map(|r| get_i64(r, 1))
                    } else {
                        None
                    };
                    let messages: Vec<Value> = page_rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>(0),
                                "sequence": get_i64(&r, 1),
                                "author": r.get::<_, String>(2),
                                "createdAt": r.get::<_, DateTime<Utc>>(3).to_rfc3339(),
                                "parts": r.get::<_, Value>(4),
                                "turn": r.get::<_, Option<Value>>(5),
                                "tools": [],
                                "calendarResults": [],
                            })
                        })
                        .collect();
                    let digest = hex::encode(Sha256::digest(
                        serde_json::to_vec(&json!({
                            "messages": &messages,
                            "nextBefore": &next_before,
                            "hasGitHubProposals": false,
                        }))
                        .unwrap_or_default(),
                    ));
                    Ok::<_, ConvError>((chat, messages, next_before, digest))
                })
            },
        )
        .await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutMessageBody {
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    parts: Option<Vec<Value>>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    responder: Option<String>,
    #[serde(default)]
    plan_connection_id: Option<Uuid>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    time_zone: Option<String>,
}

fn is_valid_responder_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 100
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        })
}

async fn put_message_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, message_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<PutMessageBody>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let text = body.text.unwrap_or_default();
    let requested_model = body.model.or(body.responder);
    let plan_connection_id = body.plan_connection_id;
    let planning_mode = body.mode.as_deref() == Some("plan");
    let time_zone = body.time_zone;

    let outcome = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let chat =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_conv = qualified(&tx.schema, "tf_conversations");
                    let t_msg = qualified(&tx.schema, "tf_conversation_messages");
                    let t_parts = qualified(&tx.schema, "tf_conversation_parts");
                    let t_turns = qualified(&tx.schema, "tf_conversation_turns");
                    let t_outbox = qualified(&tx.schema, "tf_conversation_outbox");

                    if let Some(existing) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT m.id, m.sequence, t.id \
                                 FROM {t_msg} m \
                                 LEFT JOIN {t_turns} t ON t.source_message_id = m.id \
                                 WHERE m.id = $1 AND m.conversation_id = $2"
                            ),
                            &[&message_id, &chat_id],
                        )
                        .await?
                    {
                        let turn_id = existing
                            .get::<_, Option<Uuid>>(2)
                            .unwrap_or_else(Uuid::new_v4);
                        return Ok::<_, ConvError>((
                            json!({
                                "messageId": existing.get::<_, Uuid>(0),
                                "turnId": turn_id,
                                "sequence": get_i64(&existing, 1),
                            }),
                            None::<(Uuid, bool)>,
                        ));
                    }

                    let seq_row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "UPDATE {t_conv} SET next_message_sequence = next_message_sequence + 1, activity_at = clock_timestamp() \
                                 WHERE id = $1 RETURNING next_message_sequence - 1"
                            ),
                            &[&chat_id],
                        )
                        .await?;
                    let seq: i32 = seq_row.get(0);

                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_msg} (id, conversation_id, sequence, author_kind, membership_id, created_at) \
                                 VALUES ($1, $2, $3, 'human', $4, clock_timestamp())"
                            ),
                            &[&message_id, &chat_id, &seq, &actor.membership_id],
                        )
                        .await?;

                    let mut first_text: Option<String> = None;
                    if let Some(parts) = body.parts {
                        for (idx, part) in parts.iter().enumerate() {
                            let kind = part
                                .get("kind")
                                .and_then(Value::as_str)
                                .unwrap_or("text");
                            let part_text = part
                                .get("text")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            if kind == "text" && first_text.is_none() && !part_text.trim().is_empty()
                            {
                                first_text = Some(part_text.trim().to_string());
                            }
                            tx.tx
                                .client()
                                .execute(
                                    &format!(
                                        "INSERT INTO {t_parts} (conversation_id, message_id, ordinal, kind, version, text) \
                                         VALUES ($1, $2, $3, $4, 1, $5)"
                                    ),
                                    &[&chat_id, &message_id, &(idx as i32), &kind, &part_text],
                                )
                                .await?;
                        }
                    } else if !text.is_empty() {
                        first_text = Some(text.trim().to_string());
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_parts} (conversation_id, message_id, ordinal, kind, version, text) \
                                     VALUES ($1, $2, 0, 'text', 1, $3)"
                                ),
                                &[&chat_id, &message_id, &text],
                            )
                            .await?;
                    }

                    let chat_model = chat.get("model").and_then(Value::as_str);
                    let responder = requested_model
                        .as_deref()
                        .filter(|m| is_valid_responder_id(m))
                        .or_else(|| chat_model.filter(|m| is_valid_responder_id(m)))
                        .unwrap_or("grok-4.7")
                        .to_string();

                    let turn_id = Uuid::new_v4();
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_turns} \
                                 (id, conversation_id, source_message_id, accepted_sequence, responder, status, attempt_epoch, attempts, generation, planning_mode, plan_connection_id) \
                                 VALUES ($1, $2, $3, $4, $5, 'queued', 0, 0, 0, $6, $7)"
                            ),
                            &[
                                &turn_id,
                                &chat_id,
                                &message_id,
                                &seq,
                                &responder,
                                &planning_mode,
                                &plan_connection_id,
                            ],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_outbox} (turn_id, conversation_id, generation, next_attempt_at) \
                                 VALUES ($1, $2, 0, clock_timestamp()) ON CONFLICT DO NOTHING"
                            ),
                            &[&turn_id, &chat_id],
                        )
                        .await?;

                    let title_manual = chat
                        .get("titleManual")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let needs_title = seq == 1 && !title_manual;
                    if needs_title
                        && let Some(raw_title) = first_text.as_deref()
                    {
                        let initial_title: String = raw_title
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" ")
                            .chars()
                            .take(120)
                            .collect();
                        if !initial_title.is_empty() {
                            let _ = tx
                                .tx
                                .client()
                                .execute(
                                    &format!(
                                        "UPDATE {t_conv} SET title = $2, title_revision = title_revision + 1 WHERE id = $1"
                                    ),
                                    &[&chat_id, &initial_title],
                                )
                                .await;
                        }
                    }

                    let notify_payload = json!({
                        "kind": "changed",
                        "workspaceId": workspace_id.to_string(),
                        "conversationId": chat_id.to_string(),
                        "turnId": turn_id.to_string(),
                    })
                    .to_string();
                    let _ = tx
                        .tx
                        .client()
                        .execute(
                            "SELECT pg_notify($1, $2)",
                            &[&CONVERSATION_EVENT_CHANNEL, &notify_payload],
                        )
                        .await;

                    let mut payload = json!({
                        "messageId": message_id,
                        "turnId": turn_id,
                        "sequence": seq,
                    });
                    if let Some(tz) = time_zone
                        && let Some(obj) = payload.as_object_mut()
                    {
                        obj.insert("timeZone".to_string(), Value::String(tz));
                    }

                    Ok((payload, Some((turn_id, needs_title))))
                })
            },
        )
        .await?;

    let (result, dispatch) = outcome;
    if let Some((turn_id, needs_title)) = dispatch {
        let task_queue = state.config.temporal_task_queue.clone();
        let workflow_id = format!("conversation-reply-{workspace_id}-{chat_id}-{turn_id}");
        if let Err(err) = state
            .temporal
            .start_workflow(
                "conversationReply".to_string(),
                workflow_id,
                task_queue,
                vec![json!({
                    "workspaceId": workspace_id.to_string(),
                    "conversationId": chat_id.to_string(),
                    "turnId": turn_id.to_string(),
                    "needsTitle": needs_title,
                })],
            )
            .await
        {
            tracing::warn!(
                %workspace_id,
                %chat_id,
                %turn_id,
                error = %err,
                "conversationReply temporal dispatch failed"
            );
        }
    }

    Ok(Json(result))
}

async fn get_maintenance_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let job = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_m = qualified(&tx.schema, "tf_conversation_maintenance");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, generation, state, error_code, updated_at \
                                 FROM {t_m} WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1"
                            ),
                            &[&chat_id],
                        )
                        .await?;
                    Ok::<_, ConvError>(match row {
                        Some(r) => json!({
                            "id": r.get::<_, Uuid>(0),
                            "generation": get_i64(&r, 1),
                            "state": r.get::<_, String>(2),
                            "errorCode": r.get::<_, Option<String>>(3),
                            "updatedAt": r.get::<_, DateTime<Utc>>(4).to_rfc3339(),
                        }),
                        None => json!({ "state": "idle" }),
                    })
                })
            },
        )
        .await?;
    Ok(Json(job))
}

async fn put_maintenance_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    if !body.is_object() {
        return Err(ConvError::BadRequest("invalid-request"));
    }

    let job = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    Ok::<_, ConvError>(json!({ "conversationId": chat_id, "state": "queued" }))
                })
            },
        )
        .await?;
    Ok(Json(job))
}

async fn get_approval_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, request_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let approval = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_req = qualified(&tx.schema, "tf_conversation_approval_requests");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, turn_id, revision, prompt, expires_at \
                                 FROM {t_req} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&request_id, &chat_id],
                        )
                        .await?
                        .ok_or(ConvError::NotFound("approval-not-found"))?;
                    Ok::<_, ConvError>(json!({
                        "id": row.get::<_, Uuid>(0),
                        "turnId": row.get::<_, Uuid>(1),
                        "revision": row.get::<_, i32>(2),
                        "prompt": row.get::<_, String>(3),
                        "expiresAt": row.get::<_, DateTime<Utc>>(4).to_rfc3339(),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(approval))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApprovalDecisionBody {
    decision: String,
    #[serde(default)]
    command_id: Option<Uuid>,
    #[serde(default)]
    revision: Option<i32>,
}

async fn put_approval_decision_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, request_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<ApprovalDecisionBody>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    if !matches!(body.decision.as_str(), "approve" | "decline" | "cancel") {
        return Err(ConvError::BadRequest("invalid-request"));
    }

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_req = qualified(&tx.schema, "tf_conversation_approval_requests");
                    let t_res = qualified(&tx.schema, "tf_conversation_approval_resolutions");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT revision FROM {t_req} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&request_id, &chat_id],
                        )
                        .await?
                        .ok_or(ConvError::NotFound("approval-not-found"))?;
                    let rev: i32 = row.get(0);
                    if let Some(expected) = body.revision
                        && expected != rev
                    {
                        return Err(ConvError::Conflict("revision-conflict"));
                    }
                    let cmd_id = body.command_id.unwrap_or_else(Uuid::new_v4);
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_res} \
                                 (request_id, request_revision, resolution, membership_id, command_id, requested_decision, created_at) \
                                 VALUES ($1, $2, $3, $4, $5, $3, clock_timestamp()) \
                                 ON CONFLICT DO NOTHING"
                            ),
                            &[&request_id, &rev, &body.decision, &actor.membership_id, &cmd_id],
                        )
                        .await?;
                    Ok::<_, ConvError>(json!({
                        "requestId": request_id,
                        "revision": rev,
                        "decision": body.decision,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

async fn get_compaction_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, compaction_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let comp = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_c = qualified(&tx.schema, "tf_conversation_compactions");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, trigger, state, before_tokens, after_tokens, error_code, created_at \
                                 FROM {t_c} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&compaction_id, &chat_id],
                        )
                        .await?
                        .ok_or(ConvError::NotFound("compaction-not-found"))?;
                    Ok::<_, ConvError>(json!({
                        "id": row.get::<_, Uuid>(0),
                        "trigger": row.get::<_, String>(1),
                        "state": row.get::<_, String>(2),
                        "beforeTokens": row.get::<_, Option<i32>>(3),
                        "afterTokens": row.get::<_, Option<i32>>(4),
                        "errorCode": row.get::<_, Option<String>>(5),
                        "createdAt": row.get::<_, DateTime<Utc>>(6).to_rfc3339(),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(comp))
}

async fn get_request_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, request_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let req = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_r = qualified(&tx.schema, "tf_conversation_requests");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, turn_id, revision, prompt, answer_schema, status, expires_at \
                                 FROM {t_r} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&request_id, &chat_id],
                        )
                        .await?
                        .ok_or(ConvError::NotFound("request-not-found"))?;
                    Ok::<_, ConvError>(json!({
                        "id": row.get::<_, Uuid>(0),
                        "turnId": row.get::<_, Uuid>(1),
                        "revision": row.get::<_, i32>(2),
                        "prompt": row.get::<_, String>(3),
                        "answerSchema": row.get::<_, Value>(4),
                        "status": row.get::<_, String>(5),
                        "expiresAt": row.get::<_, DateTime<Utc>>(6).to_rfc3339(),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(req))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutRequestResponseBody {
    answer: Value,
    #[serde(default)]
    command_id: Option<Uuid>,
}

async fn put_request_response_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, request_id, response_id)): Path<(Uuid, Uuid, Uuid, Uuid)>,
    Json(body): Json<PutRequestResponseBody>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_r = qualified(&tx.schema, "tf_conversation_requests");
                    let t_resp = qualified(&tx.schema, "tf_conversation_responses");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT revision FROM {t_r} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&request_id, &chat_id],
                        )
                        .await?
                        .ok_or(ConvError::NotFound("request-not-found"))?;
                    let rev: i32 = row.get(0);
                    let cmd_id = body.command_id.unwrap_or(response_id);
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_resp} \
                                 (id, conversation_id, request_id, request_revision, membership_id, command_id, answer, created_at) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp()) \
                                 ON CONFLICT (id) DO NOTHING"
                            ),
                            &[&response_id, &chat_id, &request_id, &rev, &actor.membership_id, &cmd_id, &body.answer],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(
                            &format!("UPDATE {t_r} SET status = 'answered' WHERE id = $1"),
                            &[&request_id],
                        )
                        .await?;
                    Ok::<_, ConvError>(json!({
                        "id": response_id,
                        "requestId": request_id,
                        "status": "answered",
                    }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

async fn cancel_request_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, request_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_r = qualified(&tx.schema, "tf_conversation_requests");
                    let updated = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_r} SET status = 'cancelled' WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&request_id, &chat_id],
                        )
                        .await?;
                    if updated == 0 {
                        return Err(ConvError::NotFound("request-not-found"));
                    }
                    Ok::<_, ConvError>(json!({ "id": request_id, "status": "cancelled" }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutUploadBody {
    filename: String,
    media_type: String,
    size: i64,
}

async fn put_upload_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, upload_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<PutUploadBody>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    if body.size < 0 || body.size as usize > MAX_ATTACHMENT_BYTES {
        return Err(ConvError::PayloadTooLarge);
    }
    let size_i32 = i32::try_from(body.size).map_err(|_| ConvError::PayloadTooLarge)?;
    let object_key = Uuid::new_v4();

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_att = qualified(&tx.schema, "tf_conversation_attachments");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_att} \
                                 (id, conversation_id, membership_id, object_key, filename, media_type, size, state, expires_at) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', clock_timestamp() + interval '1 hour') \
                                 ON CONFLICT (id) DO NOTHING"
                            ),
                            &[&upload_id, &chat_id, &actor.membership_id, &object_key, &body.filename, &body.media_type, &size_i32],
                        )
                        .await?;
                    Ok::<_, ConvError>(json!({
                        "id": upload_id,
                        "filename": body.filename,
                        "mediaType": body.media_type,
                        "size": body.size,
                        "state": "pending",
                    }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

async fn get_upload_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, upload_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_att = qualified(&tx.schema, "tf_conversation_attachments");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, filename, media_type, size, sha256, state \
                                 FROM {t_att} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&upload_id, &chat_id],
                        )
                        .await?
                        .ok_or(ConvError::NotFound("attachment-not-found"))?;
                    Ok::<_, ConvError>(json!({
                        "id": row.get::<_, Uuid>(0),
                        "filename": row.get::<_, String>(1),
                        "mediaType": row.get::<_, String>(2),
                        "size": get_i64(&row, 3),
                        "sha256": row.get::<_, Option<String>>(4),
                        "state": row.get::<_, String>(5),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

async fn put_upload_content_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, upload_id)): Path<(Uuid, Uuid, Uuid)>,
    body: Bytes,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let store = state
        .object_store
        .as_deref()
        .ok_or(ConvError::Unavailable)?;
    let user_id = user.id.clone();
    if body.len() > MAX_ATTACHMENT_BYTES {
        return Err(ConvError::PayloadTooLarge);
    }

    let object_key: String = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_att = qualified(&tx.schema, "tf_conversation_attachments");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT object_key FROM {t_att} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&upload_id, &chat_id],
                        )
                        .await?
                        .ok_or(ConvError::NotFound("attachment-not-found"))?;
                    Ok::<_, ConvError>(row.get::<_, Uuid>(0).to_string())
                })
            },
        )
        .await?;

    let sha256 = hex::encode(Sha256::digest(&body));
    store
        .put_if_absent(&object_key, body.clone())
        .await
        .map_err(|e| ConvError::Internal(e.to_string()))?;

    let uid2 = user.id.clone();
    let size = body.len() as i64;
    let sha2 = sha256.clone();
    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let _ =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &uid2, LockMode::Write).await?;
                    let t_att = qualified(&tx.schema, "tf_conversation_attachments");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_att} SET state = 'uploaded', sha256 = $2, size = $3 WHERE id = $1"
                            ),
                            &[&upload_id, &sha2, &size],
                        )
                        .await?;
                    Ok::<_, ConvError>(())
                })
            },
        )
        .await?;

    Ok(Json(json!({
        "id": upload_id,
        "state": "uploaded",
        "sha256": sha256,
        "size": size,
    })))
}

async fn get_attachment_content_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, upload_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Response, ConvError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let store = state
        .object_store
        .as_deref()
        .ok_or(ConvError::Unavailable)?;
    let user_id = user.id.clone();

    let (object_key, media_type, filename): (String, String, String) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_att = qualified(&tx.schema, "tf_conversation_attachments");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT object_key, media_type, filename FROM {t_att} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&upload_id, &chat_id],
                        )
                        .await?
                        .ok_or(ConvError::NotFound("attachment-not-found"))?;
                    Ok::<_, ConvError>((
                        row.get::<_, Uuid>(0).to_string(),
                        row.get(1),
                        row.get(2),
                    ))
                })
            },
        )
        .await?;

    let bytes = store
        .read_bounded(&object_key, MAX_ATTACHMENT_BYTES)
        .await
        .map_err(|_| ConvError::NotFound("attachment-not-found"))?;
    let ct = HeaderValue::from_str(&media_type)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));
    let safe_name = filename.replace('"', "_");
    let cd = HeaderValue::from_str(&format!("attachment; filename=\"{safe_name}\""))
        .unwrap_or_else(|_| HeaderValue::from_static("attachment"));
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, ct),
            (header::CONTENT_DISPOSITION, cd),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
        ],
        bytes,
    )
        .into_response())
}

async fn retry_turn_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, turn_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, ConvError> {
    turn_control(&state, &headers, workspace_id, chat_id, turn_id, "retry").await
}

async fn cancel_turn_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, turn_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, ConvError> {
    turn_control(&state, &headers, workspace_id, chat_id, turn_id, "cancel").await
}

async fn stop_subagents_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, turn_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, ConvError> {
    turn_control(
        &state,
        &headers,
        workspace_id,
        chat_id,
        turn_id,
        "stop-subagents",
    )
    .await
}

async fn turn_control(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: Uuid,
    chat_id: Uuid,
    turn_id: Uuid,
    op: &'static str,
) -> Result<Json<Value>, ConvError> {
    let user = extract_user(state, headers).await?;
    let runtime = require_runtime(state)?;
    let user_id = user.id.clone();

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let _ =
                        require_chat_access(tx.tx.client(), &tx.schema, &actor, chat_id).await?;
                    let t_turns = qualified(&tx.schema, "tf_conversation_turns");
                    let t_outbox = qualified(&tx.schema, "tf_conversation_outbox");
                    let exists = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT status, generation FROM {t_turns} WHERE id = $1 AND conversation_id = $2"
                            ),
                            &[&turn_id, &chat_id],
                        )
                        .await?
                        .ok_or(ConvError::NotFound("turn-not-found"))?;
                    let generation: i32 = exists.get(1);
                    let next_generation = if op == "retry" {
                        generation + 1
                    } else {
                        generation
                    };
                    if op == "retry" {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_turns} SET status = 'queued', error_code = NULL, generation = $2 WHERE id = $1"
                                ),
                                &[&turn_id, &next_generation],
                            )
                            .await?;
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_outbox} (turn_id, conversation_id, generation, next_attempt_at) \
                                     VALUES ($1, $2, $3, clock_timestamp()) ON CONFLICT DO NOTHING"
                                ),
                                &[&turn_id, &chat_id, &next_generation],
                            )
                            .await?;
                    } else if op == "cancel" {
                        tx.tx
                            .client()
                            .execute(
                                &format!("UPDATE {t_turns} SET status = 'cancelled' WHERE id = $1"),
                                &[&turn_id],
                            )
                            .await?;
                    }
                    let notify_payload = json!({
                        "kind": "changed",
                        "workspaceId": workspace_id.to_string(),
                        "conversationId": chat_id.to_string(),
                        "turnId": turn_id.to_string(),
                    })
                    .to_string();
                    let _ = tx
                        .tx
                        .client()
                        .execute(
                            "SELECT pg_notify($1, $2)",
                            &[&CONVERSATION_EVENT_CHANNEL, &notify_payload],
                        )
                        .await;
                    Ok::<_, ConvError>((
                        json!({
                            "turnId": turn_id,
                            "status": if op == "retry" { "queued" } else { "cancelled" },
                            "generation": next_generation,
                        }),
                        next_generation,
                    ))
                })
            },
        )
        .await?;
    let (payload, next_generation) = res;
    if op == "retry" {
        let task_queue = state.config.temporal_task_queue.clone();
        let workflow_id =
            format!("conversation-reply-{workspace_id}-{chat_id}-{turn_id}-g{next_generation}");
        if let Err(err) = state
            .temporal
            .start_workflow(
                workflow_id,
                task_queue,
                "conversationReply".to_string(),
                vec![json!({
                    "workspaceId": workspace_id.to_string(),
                    "conversationId": chat_id.to_string(),
                    "turnId": turn_id.to_string(),
                    "needsTitle": false,
                })],
            )
            .await
        {
            tracing::warn!(
                error = %err,
                workspace_id = %workspace_id,
                chat_id = %chat_id,
                turn_id = %turn_id,
                "conversationReply retry temporal dispatch failed"
            );
        }
    }
    Ok(Json(payload))
}
