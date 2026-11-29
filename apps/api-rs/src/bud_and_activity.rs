//! Wave 2f-1: Bud, Follow-ups, Recommendations (+ SSE), Usage, Credits, Coding Runs, and Layout Interactions (12 routes).
//!
//! - Bud (3):
//!   - `GET  /v1/workspaces/{workspaceId}/bud`
//!   - `POST /v1/workspaces/{workspaceId}/bud`
//!   - `POST /v1/workspaces/{workspaceId}/bud/onboarding`
//! - Follow-ups (2):
//!   - `GET  /v1/workspaces/{workspaceId}/conversations/{chatId}/follow-ups/{followUpId}`
//!   - `POST /v1/workspaces/{workspaceId}/conversations/{chatId}/follow-ups/{followUpId}/cancel`
//! - Recommendations (2):
//!   - `GET  /v1/workspaces/{workspaceId}/recommendations`
//!   - `GET  /v1/workspaces/{workspaceId}/recommendations/events`
//! - Usage & Credits (2):
//!   - `GET  /v1/workspaces/{workspaceId}/usage`
//!   - `GET  /v1/workspaces/{workspaceId}/credits`
//! - Coding Runs (1):
//!   - `POST /v1/workspaces/{workspaceId}/coding-runs/{runId}/decision`
//! - Layout Interactions (2):
//!   - `POST /v1/workspaces/{workspaceId}/conversations/{chatId}/layouts/{messageId}/actions`
//!   - `POST /v1/workspaces/{workspaceId}/conversations/{chatId}/layouts/{messageId}/functions`

use std::convert::Infallible;
use std::time::Duration;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use futures_util::stream;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, HumanActor, LockMode, WorkspaceRole, current_member, lock_authorization,
    resolve_human,
};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};
use crate::events::StreamEvent;

pub fn router() -> Router<AppState> {
    Router::new()
        // Bud (3)
        .route(
            "/v1/workspaces/{workspaceId}/bud",
            get(get_bud_handler).post(command_bud_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/bud/onboarding",
            post(continue_bud_onboarding_handler),
        )
        // Follow-ups (2)
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/follow-ups/{followUpId}",
            get(get_follow_up_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/follow-ups/{followUpId}/cancel",
            post(cancel_follow_up_handler),
        )
        // Recommendations (2)
        .route(
            "/v1/workspaces/{workspaceId}/recommendations",
            get(get_recommendations_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/recommendations/events",
            get(stream_recommendations_handler),
        )
        // Usage & Credits (2)
        .route("/v1/workspaces/{workspaceId}/usage", get(get_usage_handler))
        .route(
            "/v1/workspaces/{workspaceId}/credits",
            get(get_credits_handler),
        )
        // Coding Runs (1)
        .route(
            "/v1/workspaces/{workspaceId}/coding-runs/{runId}/decision",
            post(coding_run_decision_handler),
        )
        // Layout Interactions (2)
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/layouts/{messageId}/actions",
            post(layout_actions_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/layouts/{messageId}/functions",
            post(layout_functions_handler),
        )
}

#[derive(Debug)]
enum ActivityError {
    Auth(AuthRejection),
    BadRequest(&'static str),
    NotFound(&'static str),
    Unavailable,
    Internal(String),
}

impl From<AuthRejection> for ActivityError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<AccessError> for ActivityError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound("not-found")
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<StorageError> for ActivityError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

impl From<tokio_postgres::Error> for ActivityError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

impl IntoResponse for ActivityError {
    fn into_response(self) -> Response {
        match self {
            Self::Auth(r) => return r.into_response(),
            Self::BadRequest(code) => (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))),
            Self::NotFound(code) => (StatusCode::NOT_FOUND, Json(json!({ "error": code }))),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "service-unavailable" })),
            ),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "activity handler failed");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "operation-failed" })),
                )
            }
        }
        .into_response()
    }
}

fn require_runtime(
    state: &AppState,
) -> Result<&tulipfarm_workspace_storage::WorkspaceRuntime, ActivityError> {
    state
        .workspace_runtime
        .as_deref()
        .ok_or(ActivityError::Unavailable)
}

async fn lock_and_resolve<C: GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
    mode: LockMode,
) -> Result<(HumanActor, bool), AccessError> {
    lock_authorization(client, schema, mode, true, None).await?;
    let actor = resolve_human(client, schema, user_id).await?;
    let member = current_member(client, schema, &actor).await?;
    Ok((actor, member.role == WorkspaceRole::Admin))
}

// ---------------------------------------------------------------------------
// Bud (3 routes)
// ---------------------------------------------------------------------------

async fn read_bud_state<C: GenericClient>(
    client: &C,
    schema: &str,
    membership_id: Uuid,
) -> Result<Value, ActivityError> {
    let t_bud = qualified(schema, "tf_bud_state");
    let row = client
        .query_opt(
            &format!(
                "SELECT conversation_id, onboarding, bubbles_enabled, snoozed_until, active_nudge, created_at \
                 FROM {t_bud} WHERE membership_id = $1"
            ),
            &[&membership_id],
        )
        .await?;
    Ok(match row {
        Some(r) => json!({
            "conversationId": r.get::<_, Option<Uuid>>(0),
            "onboarding": r.get::<_, String>(1),
            "bubblesEnabled": r.get::<_, bool>(2),
            "snoozedUntil": r.get::<_, Option<DateTime<Utc>>>(3).map(|t| t.to_rfc3339()),
            "activeNudge": r.get::<_, Option<String>>(4),
            "createdAt": r.get::<_, DateTime<Utc>>(5).to_rfc3339(),
        }),
        None => json!({
            "conversationId": null,
            "onboarding": null,
            "bubblesEnabled": true,
            "snoozedUntil": null,
            "activeNudge": null,
        }),
    })
}

async fn get_bud_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, ActivityError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let bud = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let (actor, _) =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    read_bud_state(tx.tx.client(), &tx.schema, actor.membership_id).await
                })
            },
        )
        .await?;
    Ok(Json(bud))
}

async fn command_bud_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ActivityError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    if !body.is_object() {
        return Err(ActivityError::BadRequest("invalid-request"));
    }

    let bud = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let (actor, _) =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let t_bud = qualified(&tx.schema, "tf_bud_state");
                    if let Some(bubbles) = body.get("bubblesEnabled").and_then(Value::as_bool) {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_bud} SET bubbles_enabled = $2 WHERE membership_id = $1"
                                ),
                                &[&actor.membership_id, &bubbles],
                            )
                            .await?;
                    }
                    read_bud_state(tx.tx.client(), &tx.schema, actor.membership_id).await
                })
            },
        )
        .await?;
    Ok(Json(bud))
}

async fn continue_bud_onboarding_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, ActivityError> {
    get_bud_handler(State(state), headers, Path(workspace_id)).await
}

// ---------------------------------------------------------------------------
// Follow-ups (2 routes)
// ---------------------------------------------------------------------------

async fn get_follow_up_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, follow_up_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, ActivityError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let item = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let (actor, _) =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_fu = qualified(&tx.schema, "tf_follow_ups");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, instruction, due_at, timezone, status, created_at, finished_at \
                                 FROM {t_fu} WHERE id = $1 AND conversation_id = $2 AND membership_id = $3"
                            ),
                            &[&follow_up_id, &chat_id, &actor.membership_id],
                        )
                        .await?
                        .ok_or(ActivityError::NotFound("follow-up-not-found"))?;
                    Ok::<_, ActivityError>(json!({
                        "id": row.get::<_, Uuid>(0),
                        "instruction": row.get::<_, String>(1),
                        "dueAt": row.get::<_, DateTime<Utc>>(2).to_rfc3339(),
                        "timezone": row.get::<_, String>(3),
                        "status": row.get::<_, String>(4),
                        "createdAt": row.get::<_, DateTime<Utc>>(5).to_rfc3339(),
                        "finishedAt": row.get::<_, Option<DateTime<Utc>>>(6).map(|t| t.to_rfc3339()),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(item))
}

async fn cancel_follow_up_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, follow_up_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, ActivityError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();

    let item = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let (actor, _) =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let t_fu = qualified(&tx.schema, "tf_follow_ups");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "UPDATE {t_fu} SET status = 'cancelled', finished_at = COALESCE(finished_at, clock_timestamp()) \
                                 WHERE id = $1 AND conversation_id = $2 AND membership_id = $3 \
                                 RETURNING id, instruction, due_at, timezone, status, created_at, finished_at"
                            ),
                            &[&follow_up_id, &chat_id, &actor.membership_id],
                        )
                        .await?
                        .ok_or(ActivityError::NotFound("follow-up-not-found"))?;
                    Ok::<_, ActivityError>(json!({
                        "id": row.get::<_, Uuid>(0),
                        "instruction": row.get::<_, String>(1),
                        "dueAt": row.get::<_, DateTime<Utc>>(2).to_rfc3339(),
                        "timezone": row.get::<_, String>(3),
                        "status": row.get::<_, String>(4),
                        "createdAt": row.get::<_, DateTime<Utc>>(5).to_rfc3339(),
                        "finishedAt": row.get::<_, Option<DateTime<Utc>>>(6).map(|t| t.to_rfc3339()),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(item))
}

// ---------------------------------------------------------------------------
// Recommendations (2 routes)
// ---------------------------------------------------------------------------

async fn get_recommendations_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, ActivityError> {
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
                    let (actor, _) =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_snap = qualified(&tx.schema, "tf_recommendation_snapshots");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT fingerprint, items, generated_at, refresh_after \
                                 FROM {t_snap} WHERE membership_id = $1"
                            ),
                            &[&actor.membership_id],
                        )
                        .await?;
                    Ok::<_, ActivityError>(match row {
                        Some(r) => json!({
                            "fingerprint": r.get::<_, String>(0),
                            "items": r.get::<_, Value>(1),
                            "generatedAt": r.get::<_, DateTime<Utc>>(2).to_rfc3339(),
                            "refreshAfter": r.get::<_, Option<DateTime<Utc>>>(3).map(|t| t.to_rfc3339()),
                        }),
                        None => json!({ "items": [], "generatedAt": null }),
                    })
                })
            },
        )
        .await?;
    Ok(Json(res))
}

async fn stream_recommendations_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Response, ActivityError> {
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
                    let _ = lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                        .await?;
                    Ok::<_, ActivityError>(())
                })
            },
        )
        .await?;

    let rx = state.events.subscribe_recommendations(workspace_id);
    let initial = Event::default()
        .event("resync")
        .data(json!({ "kind": "resync" }).to_string());

    let event_stream = stream::unfold((Some(initial), rx), |(first, mut rx)| async move {
        if let Some(ev) = first {
            return Some((Ok::<Event, Infallible>(ev), (None, rx)));
        }
        loop {
            match rx.recv().await {
                Ok(StreamEvent::RecommendationEvent { payload, .. }) => {
                    let kind = payload
                        .get("kind")
                        .and_then(Value::as_str)
                        .unwrap_or("resync");
                    return Some((
                        Ok::<Event, Infallible>(
                            Event::default().event(kind).data(payload.to_string()),
                        ),
                        (None, rx),
                    ));
                }
                Ok(_) => continue,
                Err(RecvError::Lagged(_)) => {
                    let ev = Event::default()
                        .event("resync")
                        .data(json!({ "kind": "resync" }).to_string());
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

// ---------------------------------------------------------------------------
// Usage & Credits (2 routes)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageQuery {
    #[serde(default)]
    days: Option<i64>,
}

async fn get_usage_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Query(query): Query<UsageQuery>,
) -> Result<Json<Value>, ActivityError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    let days = query.days.unwrap_or(30).clamp(1, 365);

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let (_actor, _is_admin) =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_cu = qualified(&tx.schema, "tf_credit_usage");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT model_id, activity, COALESCE(SUM(charged), 0)::bigint, COUNT(*)::bigint \
                                 FROM {t_cu} \
                                 WHERE created_at >= clock_timestamp() - make_interval(days => $1::int) \
                                 GROUP BY model_id, activity \
                                 ORDER BY SUM(charged) DESC"
                            ),
                            &[&(days as i32)],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "modelId": r.get::<_, String>(0),
                                "activity": r.get::<_, String>(1),
                                "charged": r.get::<_, i64>(2),
                                "count": r.get::<_, i64>(3),
                            })
                        })
                        .collect();
                    Ok::<_, ActivityError>(json!({ "days": days, "items": items }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

async fn get_credits_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, ActivityError> {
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
                    let (_actor, is_admin) =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_cu = qualified(&tx.schema, "tf_credit_usage");
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT COALESCE(SUM(charged), 0)::bigint, COALESCE(SUM(reserved), 0)::bigint FROM {t_cu}"
                            ),
                            &[],
                        )
                        .await?;
                    let account =
                        crate::hosted::read_workspace_credit_account(tx.tx.client(), &tx.schema)
                            .await?
                            .map(|a| {
                                json!({
                                    "available": a.available,
                                    "granted": a.granted,
                                    "grace": a.grace,
                                })
                            });
                    Ok::<_, ActivityError>(json!({
                        "totalCharged": row.get::<_, i64>(0),
                        "totalReserved": row.get::<_, i64>(1),
                        "scope": if is_admin { "workspace" } else { "personal" },
                        "account": account,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

// ---------------------------------------------------------------------------
// Coding Runs (1 route)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodingRunDecisionBody {
    decision: String,
    #[serde(default)]
    command_id: Option<Uuid>,
}

async fn coding_run_decision_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, run_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<CodingRunDecisionBody>,
) -> Result<Json<Value>, ActivityError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = require_runtime(&state)?;
    let user_id = user.id.clone();
    if !matches!(body.decision.as_str(), "approve" | "decline" | "cancel") {
        return Err(ActivityError::BadRequest("invalid-request"));
    }

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let (actor, _) =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let t_cr = qualified(&tx.schema, "tf_coding_runs");
                    let t_outbox = qualified(&tx.schema, "tf_conversation_outbox");
                    let cmd_id = body.command_id.unwrap_or_else(Uuid::new_v4);
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "UPDATE {t_cr} \
                                 SET decision = $3, decision_command_id = $4, decided_at = clock_timestamp() \
                                 WHERE id = $1 AND membership_id = $2 \
                                 RETURNING id, turn_id, generation, status, decision"
                            ),
                            &[&run_id, &actor.membership_id, &body.decision, &cmd_id],
                        )
                        .await?
                        .ok_or(ActivityError::NotFound("coding-run-not-found"))?;
                    let turn_id: Uuid = row.get(1);
                    let generation: i32 = row.get(2);
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_outbox} SET next_attempt_at = clock_timestamp() WHERE turn_id = $1 AND generation = $2"
                            ),
                            &[&turn_id, &generation],
                        )
                        .await?;
                    Ok::<_, ActivityError>(json!({
                        "id": row.get::<_, Uuid>(0),
                        "status": row.get::<_, String>(3),
                        "decision": row.get::<_, String>(4),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

// ---------------------------------------------------------------------------
// Layout Interactions (2 routes)
// ---------------------------------------------------------------------------

async fn layout_actions_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, message_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ActivityError> {
    layout_dispatch(
        &state,
        &headers,
        workspace_id,
        chat_id,
        message_id,
        "action",
        body,
    )
    .await
}

async fn layout_functions_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, message_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ActivityError> {
    layout_dispatch(
        &state,
        &headers,
        workspace_id,
        chat_id,
        message_id,
        "function",
        body,
    )
    .await
}

async fn layout_dispatch(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: Uuid,
    chat_id: Uuid,
    message_id: Uuid,
    kind: &'static str,
    body: Value,
) -> Result<Json<Value>, ActivityError> {
    let user = extract_user(state, headers).await?;
    let runtime = require_runtime(state)?;
    let user_id = user.id.clone();
    if !body.is_object() {
        return Err(ActivityError::BadRequest("invalid-request"));
    }

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let (actor, _) =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let t_conv = qualified(&tx.schema, "tf_conversations");
                    let t_msg = qualified(&tx.schema, "tf_conversation_messages");
                    tx.tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {t_msg} m JOIN {t_conv} c ON c.id = m.conversation_id \
                                 WHERE m.id = $1 AND c.id = $2 AND c.owner_membership_id = $3"
                            ),
                            &[&message_id, &chat_id, &actor.membership_id],
                        )
                        .await?
                        .ok_or(ActivityError::NotFound("layout-not-found"))?;
                    Ok::<_, ActivityError>(())
                })
            },
        )
        .await?;

    Ok(Json(json!({
        "kind": kind,
        "conversationId": chat_id,
        "messageId": message_id,
        "ok": true,
    })))
}
