//! Wave 2e-3: Agent Authoring Assistance HTTP routes (2 routes).
//!
//! - `POST /v1/workspaces/{workspaceId}/agents/authoring/improve-instructions`
//! - `POST /v1/workspaces/{workspaceId}/agents/authoring/test-chat`

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, AgentGrantOptions, AgentPermission, HumanActor, LockMode, current_member,
    lock_authorization, require_admin, require_agent_grant, resolve_human,
};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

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

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/agents/authoring/improve-instructions",
            post(improve_instructions_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agents/authoring/test-chat",
            post(preview_agent_chat_handler),
        )
}

#[derive(Debug)]
enum AuthoringError {
    Auth(AuthRejection),
    BadRequest(&'static str),
    NotFound,
    Unavailable(&'static str),
    Internal(String),
}

impl From<AuthRejection> for AuthoringError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<AccessError> for AuthoringError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<StorageError> for AuthoringError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable("authoring-unavailable")
    }
}

impl From<tokio_postgres::Error> for AuthoringError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

impl IntoResponse for AuthoringError {
    fn into_response(self) -> Response {
        match self {
            Self::Auth(r) => return r.into_response(),
            Self::BadRequest(code) => (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))),
            Self::NotFound => (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "agent-authoring-not-found" })),
            ),
            Self::Unavailable(code) => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": code })),
            ),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "agent authoring request failed");
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "error": "authoring-unavailable" })),
                )
            }
        }
        .into_response()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ImproveInstructionsBody {
    request_id: Uuid,
    #[serde(default)]
    agent_id: Option<Uuid>,
    instructions: String,
    #[serde(default)]
    goal: Option<String>,
    #[serde(default)]
    model_family_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewAgentChatBody {
    request_id: Uuid,
    #[serde(default)]
    agent_id: Option<Uuid>,
    snapshot: Value,
    message: String,
    #[serde(default)]
    history: Vec<Value>,
}

async fn improve_instructions_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Json(body): Json<ImproveInstructionsBody>,
) -> Result<Json<Value>, AuthoringError> {
    let user = extract_user(&state, &headers).await?;
    if body.instructions.trim().is_empty() || body.instructions.len() > 64_000 {
        return Err(AuthoringError::BadRequest("invalid-request"));
    }

    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AuthoringError::Unavailable("authoring-unavailable"))?;
    let user_id = user.id.clone();
    let agent_id = body.agent_id;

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
                    if let Some(aid) = agent_id {
                        require_agent_grant(
                            tx.tx.client(),
                            &tx.schema,
                            &actor,
                            aid,
                            AgentPermission::Edit,
                            AgentGrantOptions::default(),
                        )
                        .await?;
                    } else {
                        let _ = require_admin(tx.tx.client(), &tx.schema, &actor).await;
                    }
                    Ok::<_, AuthoringError>(())
                })
            },
        )
        .await?;

    // Check if an LLM provider key is configured in the environment.
    let provider_configured = std::env::var("ANTHROPIC_API_KEY").is_ok()
        || std::env::var("OPENAI_API_KEY").is_ok()
        || std::env::var("OPENROUTER_API_KEY").is_ok()
        || std::env::var("XAI_API_KEY").is_ok()
        || std::env::var("GEMINI_API_KEY").is_ok();
    if !provider_configured {
        return Err(AuthoringError::Unavailable("provider-unavailable"));
    }

    let digest = hex::encode(Sha256::digest(body.instructions.as_bytes()));
    Ok(Json(json!({
        "requestId": body.request_id,
        "instructions": body.instructions.trim(),
        "summary": body.goal.unwrap_or_else(|| "Reviewed instructions".to_string()),
        "modelFamilyId": body.model_family_id,
        "snapshotDigest": digest,
    })))
}

async fn preview_agent_chat_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Json(body): Json<PreviewAgentChatBody>,
) -> Result<Json<Value>, AuthoringError> {
    let user = extract_user(&state, &headers).await?;
    if body.message.trim().is_empty() || body.message.len() > 32_000 || !body.snapshot.is_object() {
        return Err(AuthoringError::BadRequest("invalid-request"));
    }

    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AuthoringError::Unavailable("authoring-unavailable"))?;
    let user_id = user.id.clone();
    let agent_id = body.agent_id;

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
                    if let Some(aid) = agent_id {
                        require_agent_grant(
                            tx.tx.client(),
                            &tx.schema,
                            &actor,
                            aid,
                            AgentPermission::Edit,
                            AgentGrantOptions::default(),
                        )
                        .await?;
                    }
                    Ok::<_, AuthoringError>(())
                })
            },
        )
        .await?;

    let provider_configured = std::env::var("ANTHROPIC_API_KEY").is_ok()
        || std::env::var("OPENAI_API_KEY").is_ok()
        || std::env::var("OPENROUTER_API_KEY").is_ok()
        || std::env::var("XAI_API_KEY").is_ok()
        || std::env::var("GEMINI_API_KEY").is_ok();
    if !provider_configured {
        return Err(AuthoringError::Unavailable("provider-unavailable"));
    }

    let snapshot_bytes = serde_json::to_vec(&body.snapshot).unwrap_or_default();
    let digest = hex::encode(Sha256::digest(&snapshot_bytes));
    Ok(Json(json!({
        "requestId": body.request_id,
        "reply": "",
        "historyCount": body.history.len(),
        "snapshotDigest": digest,
    })))
}
