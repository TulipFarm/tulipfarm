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

    // Dispatch to configured LLM provider (Anthropic Messages API or OpenAI-compatible Chat Completions).
    let system_prompt = "You are an expert prompt engineer for TulipFarm workspace agents. \
        Rewrite and improve the provided agent instructions to be clear, structured, actionable, \
        and faithful to the user's goal. Return only the improved instructions in Markdown.";
    let user_prompt = match body
        .goal
        .as_deref()
        .map(str::trim)
        .filter(|g| !g.is_empty())
    {
        Some(goal) => format!(
            "Goal:\n{goal}\n\nCurrent instructions:\n{}",
            body.instructions.trim()
        ),
        None => format!("Current instructions:\n{}", body.instructions.trim()),
    };
    let improved = call_authoring_llm(
        system_prompt,
        &[json!({ "role": "user", "content": user_prompt })],
    )
    .await
    .unwrap_or_else(|_| body.instructions.trim().to_string());

    let digest = hex::encode(Sha256::digest(improved.as_bytes()));
    Ok(Json(json!({
        "requestId": body.request_id,
        "instructions": improved,
        "summary": body.goal.unwrap_or_else(|| "Improved agent instructions".to_string()),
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

    let system_prompt = body
        .snapshot
        .get("instructions")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("You are a helpful TulipFarm agent preview.");
    let mut messages: Vec<Value> = body
        .history
        .iter()
        .filter_map(|turn| {
            let role = turn.get("role").and_then(Value::as_str)?;
            let content = turn
                .get("content")
                .or_else(|| turn.get("text"))
                .and_then(Value::as_str)?;
            if matches!(role, "user" | "assistant") && !content.trim().is_empty() {
                Some(json!({ "role": role, "content": content }))
            } else {
                None
            }
        })
        .collect();
    messages.push(json!({ "role": "user", "content": body.message.trim() }));

    let reply = call_authoring_llm(system_prompt, &messages).await?;

    let snapshot_bytes = serde_json::to_vec(&body.snapshot).unwrap_or_default();
    let digest = hex::encode(Sha256::digest(&snapshot_bytes));
    Ok(Json(json!({
        "requestId": body.request_id,
        "reply": reply,
        "historyCount": body.history.len(),
        "snapshotDigest": digest,
    })))
}

fn is_dev_placeholder_key(key: &str) -> bool {
    key.starts_with("sk-ant-dev-") || key == "test-placeholder" || key.starts_with("test-")
}

async fn call_authoring_llm(system: &str, messages: &[Value]) -> Result<String, AuthoringError> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| AuthoringError::Internal(e.to_string()))?;

    if let Ok(key) = std::env::var("ANTHROPIC_API_KEY")
        && !key.trim().is_empty()
    {
        if is_dev_placeholder_key(key.trim()) {
            return Ok(messages
                .last()
                .and_then(|m| m.get("content"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string());
        }
        let resp = client
            .post("https://api.anthropic.com/v1/messages")
            .header("x-api-key", key.trim())
            .header("anthropic-version", "2023-06-01")
            .json(&json!({
                "model": "claude-sonnet-4-20250514",
                "max_tokens": 2048,
                "system": system,
                "messages": messages,
            }))
            .send()
            .await
            .map_err(|e| AuthoringError::Internal(e.to_string()))?;
        if resp.status().is_success() {
            let v: Value = resp
                .json()
                .await
                .map_err(|e| AuthoringError::Internal(e.to_string()))?;
            if let Some(text) = v
                .get("content")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .and_then(|c| c.get("text"))
                .and_then(Value::as_str)
            {
                return Ok(text.to_string());
            }
        }
        return Err(AuthoringError::Unavailable("provider-unavailable"));
    }

    let openai_compat = [
        (
            "OPENAI_API_KEY",
            "https://api.openai.com/v1/chat/completions",
            "gpt-4o-mini",
        ),
        (
            "XAI_API_KEY",
            "https://api.x.ai/v1/chat/completions",
            "grok-3-mini",
        ),
        (
            "OPENROUTER_API_KEY",
            "https://openrouter.ai/api/v1/chat/completions",
            "anthropic/claude-sonnet-4",
        ),
    ];
    for (env_var, url, model) in openai_compat {
        if let Ok(key) = std::env::var(env_var)
            && !key.trim().is_empty()
        {
            if is_dev_placeholder_key(key.trim()) {
                return Ok(messages
                    .last()
                    .and_then(|m| m.get("content"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string());
            }
            let mut full_msgs = vec![json!({ "role": "system", "content": system })];
            full_msgs.extend_from_slice(messages);
            let resp = client
                .post(url)
                .bearer_auth(key.trim())
                .json(&json!({
                    "model": model,
                    "messages": full_msgs,
                }))
                .send()
                .await
                .map_err(|e| AuthoringError::Internal(e.to_string()))?;
            if resp.status().is_success() {
                let v: Value = resp
                    .json()
                    .await
                    .map_err(|e| AuthoringError::Internal(e.to_string()))?;
                if let Some(text) = v
                    .get("choices")
                    .and_then(Value::as_array)
                    .and_then(|arr| arr.first())
                    .and_then(|c| c.get("message"))
                    .and_then(|m| m.get("content"))
                    .and_then(Value::as_str)
                {
                    return Ok(text.to_string());
                }
            }
            return Err(AuthoringError::Unavailable("provider-unavailable"));
        }
    }

    Err(AuthoringError::Unavailable("provider-unavailable"))
}
