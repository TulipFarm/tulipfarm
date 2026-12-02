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
use tulipfarm_db::row::{get_i64, get_opt_i64};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};
use crate::events::StreamEvent;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/bud",
            get(get_bud_handler).post(command_bud_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/bud/onboarding",
            post(continue_bud_onboarding_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/follow-ups/{followUpId}",
            get(get_follow_up_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/follow-ups/{followUpId}/cancel",
            post(cancel_follow_up_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/recommendations",
            get(get_recommendations_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/recommendations/events",
            get(stream_recommendations_handler),
        )
        .route("/v1/workspaces/{workspaceId}/usage", get(get_usage_handler))
        .route(
            "/v1/workspaces/{workspaceId}/credits",
            get(get_credits_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/coding-runs/{runId}",
            get(get_coding_run_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/coding-runs/{runId}/decision",
            post(coding_run_decision_handler),
        )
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

async fn read_bud_state<C: GenericClient>(
    client: &C,
    schema: &str,
    membership_id: Uuid,
) -> Result<Value, ActivityError> {
    let t_bud = qualified(schema, "tf_bud_state");
    let row = client
        .query_opt(
            &format!(
                "SELECT b.conversation_id, b.onboarding, b.bubbles_enabled, \
                        COALESCE(to_jsonb(b)->>'output_style', 'plain') AS output_style, \
                        to_jsonb(b)->>'output_style_custom' AS output_style_custom, \
                        b.snoozed_until \
                 FROM {t_bud} b WHERE b.membership_id = $1"
            ),
            &[&membership_id],
        )
        .await?
        .ok_or(ActivityError::NotFound("bud-not-initialized"))?;

    let t_prefs = qualified(schema, "tf_bud_preferences");
    let pref_rows = client
        .query(
            &format!(
                "SELECT id, conversation_id, topic, question, value, status, \
                        expected_revision, saved_revision \
                 FROM {t_prefs} \
                 WHERE membership_id = $1 AND status IN ('asking', 'proposed', 'saved') \
                 ORDER BY created_at DESC, id LIMIT 20"
            ),
            &[&membership_id],
        )
        .await?;
    let preferences: Vec<Value> = pref_rows
        .iter()
        .map(|p| {
            json!({
                "id": p.get::<_, Uuid>(0),
                "conversationId": p.get::<_, Uuid>(1),
                "topic": p.get::<_, String>(2),
                "question": p.get::<_, String>(3),
                "value": p.get::<_, Option<String>>(4),
                "status": p.get::<_, String>(5),
                "expectedRevision": get_i64(p, 6),
                "savedRevision": get_opt_i64(p, 7),
            })
        })
        .collect();

    Ok(json!({
        "conversationId": row.get::<_, Option<Uuid>>(0),
        "onboarding": row.get::<_, String>(1),
        "bubblesEnabled": row.get::<_, bool>(2),
        "outputStyle": row.get::<_, String>(3),
        "outputStyleCustom": row.get::<_, Option<String>>(4),
        "snoozedUntil": row.get::<_, Option<DateTime<Utc>>>(5).map(|t| t.to_rfc3339()),
        "nudge": null,
        "preferences": preferences,
    }))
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
                let body = body.clone();
                let user_id_for_chat = user_id.clone();
                Box::pin(async move {
                    let (actor, _) =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Write)
                            .await?;
                    let t_bud = qualified(&tx.schema, "tf_bud_state");
                    let kind = body.get("kind").and_then(Value::as_str).unwrap_or("");
                    match kind {
                        "bootstrap" => {
                            tx.tx
                                .client()
                                .execute(
                                    &format!(
                                        "INSERT INTO {t_bud} (membership_id, onboarding, bubbles_enabled) \
                                         VALUES ($1, 'completed', true) \
                                         ON CONFLICT (membership_id) DO NOTHING"
                                    ),
                                    &[&actor.membership_id],
                                )
                                .await?;
                        }
                        "skip" => {
                            tx.tx
                                .client()
                                .execute(
                                    &format!(
                                        "UPDATE {t_bud} SET onboarding = 'skipped' \
                                         WHERE membership_id = $1 AND onboarding = 'active'"
                                    ),
                                    &[&actor.membership_id],
                                )
                                .await?;
                        }
                        "open" => {
                            let existing = tx
                                .tx
                                .client()
                                .query_opt(
                                    &format!(
                                        "SELECT conversation_id FROM {t_bud} WHERE membership_id = $1"
                                    ),
                                    &[&actor.membership_id],
                                )
                                .await?;
                            let needs_chat = existing
                                .as_ref()
                                .and_then(|r| r.get::<_, Option<Uuid>>(0))
                                .is_none();
                            if needs_chat {
                                let conv_id = Uuid::new_v4();
                                let t_conv = qualified(&tx.schema, "tf_conversations");
                                tx.tx
                                    .client()
                                    .execute(
                                        &format!(
                                            "INSERT INTO {t_conv} (id, owner_user_id, owner_membership_id, title, title_manual) \
                                             VALUES ($1, $2, $3, 'Bud', true)"
                                        ),
                                        &[&conv_id, &user_id_for_chat, &actor.membership_id],
                                    )
                                    .await?;
                                tx.tx
                                    .client()
                                    .execute(
                                        &format!(
                                            "INSERT INTO {t_bud} (membership_id, conversation_id, onboarding, bubbles_enabled) \
                                             VALUES ($1, $2, 'completed', true) \
                                             ON CONFLICT (membership_id) DO UPDATE SET conversation_id = EXCLUDED.conversation_id"
                                        ),
                                        &[&actor.membership_id, &conv_id],
                                    )
                                    .await?;
                            }
                        }
                        "settings" => {
                            if let Some(enabled) = body.get("enabled").and_then(Value::as_bool) {
                                tx.tx
                                    .client()
                                    .execute(
                                        &format!(
                                            "UPDATE {t_bud} SET bubbles_enabled = $2 WHERE membership_id = $1"
                                        ),
                                        &[&actor.membership_id, &enabled],
                                    )
                                    .await?;
                            }
                            if let Some(snooze_val) = body.get("snoozedUntil") {
                                let parsed: Option<DateTime<Utc>> = snooze_val
                                    .as_str()
                                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                                    .map(|dt| dt.with_timezone(&Utc));
                                tx.tx
                                    .client()
                                    .execute(
                                        &format!(
                                            "UPDATE {t_bud} SET snoozed_until = $2 WHERE membership_id = $1"
                                        ),
                                        &[&actor.membership_id, &parsed],
                                    )
                                    .await?;
                            }
                            if let Some(style) = body.get("outputStyle").and_then(Value::as_str) {
                                let custom = body
                                    .get("outputStyleCustom")
                                    .and_then(Value::as_str);
                                tx.tx
                                    .client()
                                    .execute(
                                        &format!(
                                            "UPDATE {t_bud} SET output_style = $2, \
                                             output_style_custom = COALESCE($3, output_style_custom) \
                                             WHERE membership_id = $1"
                                        ),
                                        &[&actor.membership_id, &style, &custom],
                                    )
                                    .await?;
                            }
                        }
                        _ => {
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
                        }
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
                        "timezone": row.get::<_, Option<String>>(3),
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
                        "timezone": row.get::<_, Option<String>>(3),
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
                            "version": 1,
                            "status": "ready",
                            "onboarding": false,
                            "items": r.get::<_, Value>(1),
                        }),
                        None => json!({
                            "version": 1,
                            "status": "empty",
                            "onboarding": false,
                            "items": [],
                        }),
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

const CREDIT_UNIT_SCALE: f64 = 1_000_000_000_000.0;

fn units_to_credits(units: i64) -> f64 {
    (units as f64) / CREDIT_UNIT_SCALE
}

fn str_units_to_credits(units: &str) -> f64 {
    units.parse::<f64>().unwrap_or(0.0) / CREDIT_UNIT_SCALE
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UsageQuery {
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
    #[serde(default)]
    group: Option<String>,
    #[serde(default)]
    tz: Option<String>,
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

    let (Some(from_raw), Some(to_raw), Some(group_raw)) = (
        query.from.as_deref().filter(|s| !s.is_empty()),
        query.to.as_deref().filter(|s| !s.is_empty()),
        query.group.as_deref().filter(|s| !s.is_empty()),
    ) else {
        return Err(ActivityError::BadRequest("invalid-request"));
    };
    let from_dt = DateTime::parse_from_rfc3339(from_raw)
        .map(|d| d.with_timezone(&Utc))
        .map_err(|_| ActivityError::BadRequest("invalid-request"))?;
    let to_dt = DateTime::parse_from_rfc3339(to_raw)
        .map(|d| d.with_timezone(&Utc))
        .map_err(|_| ActivityError::BadRequest("invalid-request"))?;
    if to_dt < from_dt {
        return Err(ActivityError::BadRequest("invalid-request"));
    }
    let _group = group_raw.to_string();
    let _tz = query.tz.unwrap_or_else(|| "UTC".to_string());

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let (actor, is_admin) =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let account =
                        crate::hosted::read_workspace_credit_account(tx.tx.client(), &tx.schema)
                            .await?;
                    let balance = match account {
                        Some(a) => json!({
                            "available": str_units_to_credits(&a.available),
                            "granted": str_units_to_credits(&a.granted),
                            "grace": str_units_to_credits(&a.grace),
                        }),
                        None => json!({
                            "available": null,
                            "granted": null,
                            "grace": null,
                        }),
                    };
                    let t_cu = qualified(&tx.schema, "tf_credit_usage");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT model_id, COALESCE(SUM(charged), 0)::bigint, COUNT(*)::bigint \
                                 FROM {t_cu} \
                                 WHERE created_at >= $1 AND created_at <= $2 \
                                 GROUP BY model_id \
                                 ORDER BY SUM(charged) DESC"
                            ),
                            &[&from_dt, &to_dt],
                        )
                        .await?;
                    let grouped_rows: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            let model_id: String = r.get(0);
                            let charged: i64 = r.get(1);
                            let requests: i64 = r.get(2);
                            json!({
                                "keys": [model_id],
                                "requests": requests,
                                "inputTokens": 0,
                                "outputTokens": 0,
                                "totalTokens": 0,
                                "credits": units_to_credits(charged),
                                "billedUsd": 0,
                                "planValueUsd": 0,
                                "fallbacks": 0,
                            })
                        })
                        .collect();
                    Ok::<_, ActivityError>(json!({
                        "viewer": {
                            "membershipId": actor.membership_id.to_string(),
                            "admin": is_admin,
                        },
                        "balance": balance,
                        "rows": grouped_rows,
                        "series": [],
                        "options": {},
                        "labels": {
                            "models": {},
                            "agents": {},
                            "connections": {},
                        },
                        "detailSince": null,
                        "truncated": false,
                    }))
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
                    let t_agents = qualified(&tx.schema, "tf_agents");
                    let totals = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT COALESCE(SUM(charged), 0)::bigint, \
                                        COALESCE(SUM(reserved) FILTER (WHERE charged IS NULL), 0)::bigint \
                                 FROM {t_cu}"
                            ),
                            &[],
                        )
                        .await?;
                    let used = units_to_credits(totals.get::<_, i64>(0));
                    let held = units_to_credits(totals.get::<_, i64>(1));

                    let day_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT to_char((created_at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS d, \
                                        COALESCE(SUM(charged), 0)::bigint \
                                 FROM {t_cu} \
                                 WHERE created_at >= (((clock_timestamp() AT TIME ZONE 'UTC')::date - 29)::timestamp AT TIME ZONE 'UTC') \
                                 GROUP BY 1 ORDER BY 1 ASC"
                            ),
                            &[],
                        )
                        .await?;
                    let days: Vec<Value> = day_rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "date": r.get::<_, String>(0),
                                "credits": units_to_credits(r.get::<_, i64>(1)),
                            })
                        })
                        .collect();

                    let breakdown_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT u.model_id, u.agent_id, a.display_name, u.activity, \
                                        COALESCE(SUM(u.charged), 0)::bigint, COUNT(*)::bigint \
                                 FROM {t_cu} u \
                                 LEFT JOIN {t_agents} a ON a.id = u.agent_id \
                                 WHERE u.created_at >= (((clock_timestamp() AT TIME ZONE 'UTC')::date - 29)::timestamp AT TIME ZONE 'UTC') \
                                 GROUP BY u.model_id, u.agent_id, a.display_name, u.activity \
                                 ORDER BY SUM(u.charged) DESC"
                            ),
                            &[],
                        )
                        .await?;
                    let breakdown: Vec<Value> = breakdown_rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "modelId": r.get::<_, String>(0),
                                "agentId": r.get::<_, Option<Uuid>>(1).map(|u| u.to_string()),
                                "agentName": r.get::<_, Option<String>>(2),
                                "activity": r.get::<_, String>(3),
                                "credits": units_to_credits(r.get::<_, i64>(4)),
                                "calls": r.get::<_, i64>(5),
                            })
                        })
                        .collect();

                    let series_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT to_char((u.created_at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS d, \
                                        u.model_id, u.agent_id, a.display_name, u.activity, \
                                        COALESCE(SUM(u.charged), 0)::bigint, COUNT(*)::bigint \
                                 FROM {t_cu} u \
                                 LEFT JOIN {t_agents} a ON a.id = u.agent_id \
                                 WHERE u.created_at >= (((clock_timestamp() AT TIME ZONE 'UTC')::date - 29)::timestamp AT TIME ZONE 'UTC') \
                                 GROUP BY 1, u.model_id, u.agent_id, a.display_name, u.activity \
                                 ORDER BY 1 ASC"
                            ),
                            &[],
                        )
                        .await?;
                    let series: Vec<Value> = series_rows
                        .into_iter()
                        .map(|r| {
                            json!({
                                "date": r.get::<_, String>(0),
                                "modelId": r.get::<_, String>(1),
                                "agentId": r.get::<_, Option<Uuid>>(2).map(|u| u.to_string()),
                                "agentName": r.get::<_, Option<String>>(3),
                                "activity": r.get::<_, String>(4),
                                "credits": units_to_credits(r.get::<_, i64>(5)),
                                "calls": r.get::<_, i64>(6),
                            })
                        })
                        .collect();

                    let account =
                        crate::hosted::read_workspace_credit_account(tx.tx.client(), &tx.schema)
                            .await?;
                    let (available, granted, grace) = match account {
                        Some(a) => (
                            Some(str_units_to_credits(&a.available)),
                            Some(str_units_to_credits(&a.granted)),
                            Some(str_units_to_credits(&a.grace)),
                        ),
                        None => (None, None, None),
                    };

                    Ok::<_, ActivityError>(json!({
                        "scope": if is_admin { "workspace" } else { "personal" },
                        "available": available,
                        "granted": granted,
                        "grace": grace,
                        "used": used,
                        "held": held,
                        "unfunded": 0,
                        "days": days,
                        "breakdown": breakdown,
                        "series": series,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodingRunDecisionBody {
    decision: String,
    #[serde(default)]
    command_id: Option<Uuid>,
}

fn coding_run_view_json(row: &tokio_postgres::Row) -> Value {
    let id: Uuid = row.get("id");
    let membership_id: Uuid = row.get("membership_id");
    let conversation_id: Uuid = row.get("conversation_id");
    let agent: String = row.get("agent");
    let model: Option<String> = row.get("model");
    let repository: String = row.get("repository");
    let branch: Option<String> = row.get("branch");
    let task: String = row.get("task");
    let plan_owner_membership_id: Uuid = row.get("plan_owner_membership_id");
    let github_login: Option<String> = row.get("github_login");
    let digest: String = row.get("digest");
    let decision: String = row.get("decision");
    let raw_status: String = row.get("status");
    let expires_at: DateTime<Utc> = row.get("expires_at");
    let expired: bool = row.get("expired");
    let result: Option<Value> = row.get("result");
    let status = if raw_status != "waiting" {
        raw_status
    } else if decision == "denied" {
        "denied".to_string()
    } else if decision == "approved" {
        "approved".to_string()
    } else if expired {
        "expired".to_string()
    } else {
        "awaiting-approval".to_string()
    };
    let outcome = result
        .as_ref()
        .and_then(|v| v.get("status"))
        .and_then(Value::as_str)
        .map(str::to_string);
    json!({
        "id": id,
        "conversationId": conversation_id,
        "agent": agent,
        "model": model,
        "repository": repository,
        "branch": branch,
        "task": task,
        "digest": digest,
        "ownPlan": plan_owner_membership_id == membership_id,
        "githubLogin": github_login,
        "status": status,
        "expiresAt": expires_at.to_rfc3339(),
        "outcome": outcome,
    })
}

async fn get_coding_run_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, run_id)): Path<(Uuid, Uuid)>,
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
                    let t_cr = qualified(&tx.schema, "tf_coding_runs");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, membership_id, conversation_id, agent, \
                                 to_jsonb(r)->>'model' AS model, repository, branch, task, \
                                 plan_owner_membership_id, to_jsonb(r)->>'github_login' AS github_login, \
                                 digest, decision, status, expires_at, result, \
                                 expires_at <= clock_timestamp() AS expired \
                                 FROM {t_cr} r WHERE id = $1 AND membership_id = $2"
                            ),
                            &[&run_id, &actor.membership_id],
                        )
                        .await?
                        .ok_or(ActivityError::NotFound("coding-run-not-found"))?;
                    Ok::<_, ActivityError>(coding_run_view_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(res))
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
    let normalized_decision = match body.decision.as_str() {
        "approve" | "approved" => "approved",
        "decline" | "deny" | "denied" | "cancel" => "denied",
        _ => return Err(ActivityError::BadRequest("invalid-request")),
    };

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
                                "UPDATE {t_cr} r \
                                 SET decision = $3, decision_command_id = $4, decided_at = clock_timestamp() \
                                 WHERE id = $1 AND membership_id = $2 \
                                 RETURNING id, membership_id, conversation_id, turn_id, generation, agent, \
                                 to_jsonb(r)->>'model' AS model, repository, branch, task, \
                                 plan_owner_membership_id, to_jsonb(r)->>'github_login' AS github_login, \
                                 digest, decision, status, expires_at, result, \
                                 expires_at <= clock_timestamp() AS expired"
                            ),
                            &[&run_id, &actor.membership_id, &normalized_decision, &cmd_id],
                        )
                        .await?
                        .ok_or(ActivityError::NotFound("coding-run-not-found"))?;
                    let turn_id: Uuid = row.get("turn_id");
                    let generation: i32 = row.get("generation");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_outbox} SET next_attempt_at = clock_timestamp() WHERE turn_id = $1 AND generation = $2"
                            ),
                            &[&turn_id, &generation],
                        )
                        .await?;
                    Ok::<_, ActivityError>(coding_run_view_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(res))
}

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
