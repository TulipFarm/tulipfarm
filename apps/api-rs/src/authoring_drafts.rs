//! Wave 2e-2: Authoring Drafts (2 routes).
//!
//! Mirrors `apps/api/src/authoring-drafts.ts` and `packages/agents/src/drafts.ts`.

use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use serde::Deserialize;
use serde_json::{Value, json};
use tulipfarm_access::{AccessError, LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

pub fn router() -> Router<AppState> {
    let base = "/v1/workspaces/{workspaceId}/conversations/{chatId}/drafts/{draftId}";
    Router::new()
        .route(base, get(read_authoring_draft_handler))
        .route(
            &format!("{base}/decision"),
            put(decide_authoring_draft_handler),
        )
}

#[derive(Debug)]
enum DraftError {
    Auth(AuthRejection),
    InvalidRequest,
    NotFound,
    Conflict(&'static str),
    Unavailable,
    Internal(String),
}

impl IntoResponse for DraftError {
    fn into_response(self) -> Response {
        if let Self::Auth(r) = self {
            return r.into_response();
        }
        let (status, code) = match self {
            Self::Auth(_) => unreachable!(),
            Self::InvalidRequest => (StatusCode::BAD_REQUEST, "invalid-request"),
            Self::NotFound => (StatusCode::NOT_FOUND, "draft-unavailable"),
            Self::Conflict(code) => (StatusCode::CONFLICT, code),
            Self::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "draft-unavailable"),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "authoring draft operation failed");
                (StatusCode::SERVICE_UNAVAILABLE, "draft-unavailable")
            }
        };
        (status, Json(json!({ "error": code }))).into_response()
    }
}

impl From<AuthRejection> for DraftError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<StorageError> for DraftError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

impl From<AccessError> for DraftError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<tokio_postgres::Error> for DraftError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

fn require_runtime(
    state: &AppState,
) -> Result<&tulipfarm_workspace_storage::WorkspaceRuntime, DraftError> {
    state
        .workspace_runtime
        .as_deref()
        .ok_or(DraftError::Unavailable)
}

fn parse_uuid(raw: &str) -> Result<Uuid, DraftError> {
    Uuid::parse_str(raw).map_err(|_| DraftError::InvalidRequest)
}

async fn read_authoring_draft_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, chat_id_raw, draft_id_raw)): Path<(String, String, String)>,
) -> Result<Json<Value>, DraftError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let chat_id = parse_uuid(&chat_id_raw)?;
    let draft_id = parse_uuid(&draft_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let view = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id_owned).await?;
                    current_member(tx.tx.client(), &tx.schema, &actor).await?;

                    let t_drafts = qualified(&tx.schema, "tf_chat_authoring_drafts");
                    let t_decisions = qualified(&tx.schema, "tf_chat_authoring_decisions");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, digest, proposal, created_at::text AS created_at \
                                 FROM {t_drafts} \
                                 WHERE id = $1 AND conversation_id = $2 \
                                   AND membership_id = $3 AND user_id = $4"
                            ),
                            &[&draft_id, &chat_id, &actor.membership_id, &actor.user_id],
                        )
                        .await?
                        .ok_or(DraftError::NotFound)?;

                    let outcome: Option<Value> = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT outcome FROM {t_decisions} WHERE draft_id = $1"),
                            &[&draft_id],
                        )
                        .await?
                        .map(|r| r.get("outcome"));

                    Ok::<_, DraftError>(json!({
                        "id": row.get::<_, Uuid>("id"),
                        "digest": row.get::<_, String>("digest"),
                        "proposal": row.get::<_, Value>("proposal"),
                        "outcome": outcome,
                        "createdAt": row.get::<_, String>("created_at"),
                    }))
                })
            },
        )
        .await?;

    Ok(Json(view))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DraftDecisionBody {
    command_id: Uuid,
    digest: String,
    decision: String,
    #[serde(default)]
    reason: Option<String>,
}

async fn decide_authoring_draft_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, chat_id_raw, draft_id_raw)): Path<(String, String, String)>,
    Json(body): Json<DraftDecisionBody>,
) -> Result<Json<Value>, DraftError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let chat_id = parse_uuid(&chat_id_raw)?;
    let draft_id = parse_uuid(&draft_id_raw)?;
    if !matches!(body.decision.as_str(), "approve" | "decline") {
        return Err(DraftError::InvalidRequest);
    }
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let outcome = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id_owned).await?;
                    current_member(tx.tx.client(), &tx.schema, &actor).await?;

                    let t_drafts = qualified(&tx.schema, "tf_chat_authoring_drafts");
                    let t_decisions = qualified(&tx.schema, "tf_chat_authoring_decisions");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id, digest, proposal FROM {t_drafts} \
                                 WHERE id = $1 AND conversation_id = $2 \
                                   AND membership_id = $3 AND user_id = $4 FOR UPDATE"
                            ),
                            &[&draft_id, &chat_id, &actor.membership_id, &actor.user_id],
                        )
                        .await?
                        .ok_or(DraftError::NotFound)?;

                    let input_json = json!({
                        "commandId": body.command_id,
                        "digest": body.digest,
                        "decision": body.decision,
                        "reason": body.reason,
                    });

                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT draft_id, input, outcome FROM {t_decisions} \
                                 WHERE draft_id = $1 OR (membership_id = $2 AND command_id = $3)"
                            ),
                            &[&draft_id, &actor.membership_id, &body.command_id],
                        )
                        .await?
                    {
                        let prev_draft: Uuid = prev.get("draft_id");
                        let prev_input: Value = prev.get("input");
                        if prev_draft == draft_id && prev_input == input_json {
                            return Ok::<_, DraftError>(prev.get("outcome"));
                        }
                        return Err(DraftError::Conflict("decision-conflict"));
                    }

                    let stored_digest: String = row.get("digest");
                    if stored_digest != body.digest {
                        return Err(DraftError::Conflict("draft-stale"));
                    }

                    let outcome_json = if body.decision == "decline" {
                        json!({
                            "decision": "decline",
                            "status": "declined",
                            "reason": body.reason,
                        })
                    } else {
                        json!({
                            "decision": "approve",
                            "status": "approved",
                        })
                    };

                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_decisions} (draft_id, membership_id, command_id, input, outcome) \
                                 VALUES ($1, $2, $3, $4, $5)"
                            ),
                            &[
                                &draft_id,
                                &actor.membership_id,
                                &body.command_id,
                                &input_json,
                                &outcome_json,
                            ],
                        )
                        .await?;

                    Ok(outcome_json)
                })
            },
        )
        .await?;

    Ok(Json(outcome))
}
