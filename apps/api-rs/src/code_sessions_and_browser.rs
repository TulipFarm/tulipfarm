use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use futures_util::stream;
use serde::Deserialize;
use serde_json::{Value, json};
use std::convert::Infallible;
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, qualified};
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/code-mode/availability",
            get(code_mode_availability),
        )
        .route(
            "/v1/workspaces/{workspaceId}/code-mode/repositories",
            get(code_mode_repositories),
        )
        .route(
            "/v1/workspaces/{workspaceId}/members/me/code-settings",
            get(get_code_settings).put(put_code_settings),
        )
        .route(
            "/v1/workspaces/{workspaceId}/chats/{chatId}/turn-mode",
            get(get_turn_mode).put(put_turn_mode),
        )
        .route(
            "/v1/workspaces/{workspaceId}/code-sessions/open-requests",
            get(list_open_code_requests),
        )
        .route(
            "/v1/workspaces/{workspaceId}/code-sessions",
            get(list_code_sessions).post(create_code_session),
        )
        .route(
            "/v1/workspaces/{workspaceId}/code-sessions/{sessionId}",
            get(get_code_session),
        )
        .route(
            "/v1/workspaces/{workspaceId}/code-sessions/{sessionId}/stop",
            post(stop_code_session),
        )
        .route(
            "/v1/workspaces/{workspaceId}/code-sessions/{sessionId}/requests/{requestId}/answer",
            post(answer_code_request),
        )
        .route(
            "/v1/workspaces/{workspaceId}/code-sessions/{sessionId}/terminal",
            get(get_code_terminal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/code-sessions/{sessionId}/terminal/stream",
            get(stream_code_terminal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/browser/live",
            get(chat_browser_live),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/browser/input",
            post(chat_browser_input),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agent-tasks/{taskId}/browser/live",
            get(task_browser_live),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agent-tasks/{taskId}/browser/input",
            post(task_browser_input),
        )
        .route(
            "/v1/workspaces/{workspaceId}/browser-logins",
            get(list_browser_logins),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/browser/logins",
            post(save_browser_login),
        )
        .route(
            "/v1/workspaces/{workspaceId}/browser-logins/{loginId}",
            patch(update_browser_login).delete(delete_browser_login),
        )
        .route(
            "/v1/workspaces/{workspaceId}/browser-logins/{loginId}/grants",
            put(put_browser_login_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/browser/logins/{loginId}/load",
            post(load_browser_login),
        )
}

async fn code_mode_availability(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(
        json!({ "available": true, "agents": ["claude-code", "codex", "copilot"] }),
    ))
}

async fn code_mode_repositories(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let repositories = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(client, &tx.schema, &uid).await?;
                    let _member = current_member(client, &tx.schema, &actor).await?;
                    let int_t = qualified(&tx.schema, "tf_integrations");
                    let src_t = qualified(&tx.schema, "tf_integration_sources");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT s.id, s.owner, s.repo, i.id AS integration_id, i.name AS integration_name \
                                 FROM {src_t} s \
                                 JOIN {int_t} i ON i.id = s.integration_id \
                                 WHERE i.deleted_at IS NULL AND i.enabled = true \
                                 ORDER BY s.owner, s.repo"
                            ),
                            &[],
                        )
                        .await
                        .unwrap_or_default();
                    let list: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            let owner: String = r.get("owner");
                            let repo: String = r.get("repo");
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "owner": owner,
                                "repo": repo,
                                "fullName": format!("{owner}/{repo}"),
                                "integrationId": r.get::<_, Uuid>("integration_id"),
                                "integrationName": r.get::<_, String>("integration_name"),
                            })
                        })
                        .collect();
                    Ok::<Vec<Value>, ApiError>(list)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "repositories": repositories })))
}

async fn get_code_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let settings = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_member_code_settings");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT branch_prefix, open_pull_requests, open_as_draft, reviewers \
                                 FROM {tbl} WHERE membership_id = $1"
                            ),
                            &[&member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Value, ApiError>(match row {
                        Some(r) => json!({
                            "branchPrefix": r.get::<_, String>("branch_prefix"),
                            "openPullRequests": r.get::<_, bool>("open_pull_requests"),
                            "openAsDraft": r.get::<_, bool>("open_as_draft"),
                            "reviewers": r.get::<_, Value>("reviewers"),
                        }),
                        None => json!({
                            "branchPrefix": "tulipfarm",
                            "openPullRequests": false,
                            "openAsDraft": true,
                            "reviewers": [],
                        }),
                    })
                })
            },
        )
        .await?;
    Ok(Json(json!({ "settings": settings })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodeSettingsBody {
    #[serde(default = "default_branch_prefix")]
    branch_prefix: String,
    #[serde(default)]
    open_pull_requests: bool,
    #[serde(default = "default_true")]
    open_as_draft: bool,
    #[serde(default)]
    reviewers: Value,
}

fn default_branch_prefix() -> String {
    "tulipfarm".to_string()
}

fn default_true() -> bool {
    true
}

async fn put_code_settings(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<CodeSettingsBody>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let reviewers = if body.reviewers.is_array() {
        body.reviewers
    } else {
        json!([])
    };
    let branch_prefix = body.branch_prefix.trim().to_string();
    let open_prs = body.open_pull_requests;
    let open_draft = body.open_as_draft;
    let rev_clone = reviewers.clone();
    let bp_clone = branch_prefix.clone();
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_member_code_settings");
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {tbl} (membership_id, branch_prefix, open_pull_requests, open_as_draft, reviewers) \
                                 VALUES ($1, $2, $3, $4, $5) \
                                 ON CONFLICT (membership_id) DO UPDATE SET \
                                 branch_prefix = EXCLUDED.branch_prefix, \
                                 open_pull_requests = EXCLUDED.open_pull_requests, \
                                 open_as_draft = EXCLUDED.open_as_draft, \
                                 reviewers = EXCLUDED.reviewers, \
                                 updated_at = clock_timestamp()"
                            ),
                            &[&member.id, &bp_clone, &open_prs, &open_draft, &rev_clone],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({
        "settings": {
            "branchPrefix": branch_prefix,
            "openPullRequests": open_prs,
            "openAsDraft": open_draft,
            "reviewers": reviewers,
        }
    })))
}

async fn get_turn_mode(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&chat_id, "chatId")?;
    let runtime = require_runtime(&state)?;
    let mode = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_conversation_turn_modes");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT mode FROM {tbl} WHERE conversation_id = $1 AND membership_id = $2"
                            ),
                            &[&cid, &member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<String, ApiError>(
                        row.map(|r| r.get::<_, String>("mode"))
                            .unwrap_or_else(|| "normal".to_string()),
                    )
                })
            },
        )
        .await?;
    Ok(Json(json!({ "mode": mode })))
}

#[derive(Debug, Deserialize)]
struct TurnModeBody {
    mode: String,
}

async fn put_turn_mode(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(String, String)>,
    Json(body): Json<TurnModeBody>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&chat_id, "chatId")?;
    if !matches!(body.mode.as_str(), "normal" | "plan" | "code") {
        return Err(ApiError::bad_request(
            "invalid-mode",
            "Mode must be 'normal', 'plan', or 'code'",
        ));
    }
    let runtime = require_runtime(&state)?;
    let mode = body.mode.clone();
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_conversation_turn_modes");
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {tbl} (conversation_id, membership_id, mode) \
                                 VALUES ($1, $2, $3) \
                                 ON CONFLICT (conversation_id, membership_id) DO UPDATE SET \
                                 mode = EXCLUDED.mode, updated_at = clock_timestamp()"
                            ),
                            &[&cid, &member.id, &mode],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "mode": body.mode })))
}

async fn list_open_code_requests(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "requests": [] })))
}

async fn list_code_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let sessions = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_code_sessions");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT id, title, agent, repository, base_branch, session_branch, stage, \
                                 pull_request_number, pull_request_url, summary, \
                                 to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                                 FROM {tbl} WHERE owner_membership_id = $1 ORDER BY created_at DESC LIMIT 100"
                            ),
                            &[&member.id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Vec<Value>, ApiError>(
                        rows.iter()
                            .map(|r| {
                                json!({
                                    "id": r.get::<_, Uuid>("id").to_string(),
                                    "title": r.get::<_, String>("title"),
                                    "agent": r.get::<_, String>("agent"),
                                    "repository": r.get::<_, String>("repository"),
                                    "baseBranch": r.get::<_, String>("base_branch"),
                                    "sessionBranch": r.get::<_, String>("session_branch"),
                                    "stage": r.get::<_, String>("stage"),
                                    "pullRequestNumber": r.get::<_, Option<i32>>("pull_request_number"),
                                    "pullRequestUrl": r.get::<_, Option<String>>("pull_request_url"),
                                    "summary": r.get::<_, Option<String>>("summary"),
                                    "createdAt": r.get::<_, String>("created_at"),
                                })
                            })
                            .collect(),
                    )
                })
            },
        )
        .await?;
    Ok(Json(json!({ "sessions": sessions })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateCodeSessionBody {
    title: String,
    request: String,
    #[serde(default = "default_coding_agent")]
    agent: String,
    repository: String,
    #[serde(default = "default_main")]
    base_branch: String,
}

fn default_coding_agent() -> String {
    "claude-code".to_string()
}

fn default_main() -> String {
    "main".to_string()
}

async fn create_code_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<CreateCodeSessionBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let sid = Uuid::new_v4();
    let session_branch = format!("tulipfarm/{}", &sid.to_string()[..8]);
    let title = body.title.trim().to_string();
    let req_text = body.request.trim().to_string();
    let agent = body.agent.clone();
    let repo = body.repository.clone();
    let base_branch = body.base_branch.clone();
    let sb = session_branch.clone();
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_code_sessions");
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {tbl} (id, owner_membership_id, title, request, agent, repository, base_branch, session_branch, stage) \
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'brainstorm')"
                            ),
                            &[&sid, &member.id, &title, &req_text, &agent, &repo, &base_branch, &sb],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "session": {
                "id": sid.to_string(),
                "sessionBranch": session_branch,
                "stage": "brainstorm",
            }
        })),
    ))
}

async fn get_code_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, session_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let sid = parse_uuid(&session_id, "sessionId")?;
    let runtime = require_runtime(&state)?;
    let session = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_code_sessions");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id, title, request, agent, repository, base_branch, session_branch, stage, \
                                 pull_request_number, pull_request_url, summary, plan_markdown, error_message \
                                 FROM {tbl} WHERE id = $1"
                            ),
                            &[&sid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("code-session-not-found", "Code session not found"))?;
                    Ok::<Value, ApiError>(json!({
                        "id": row.get::<_, Uuid>("id").to_string(),
                        "title": row.get::<_, String>("title"),
                        "request": row.get::<_, String>("request"),
                        "agent": row.get::<_, String>("agent"),
                        "repository": row.get::<_, String>("repository"),
                        "baseBranch": row.get::<_, String>("base_branch"),
                        "sessionBranch": row.get::<_, String>("session_branch"),
                        "stage": row.get::<_, String>("stage"),
                        "pullRequestNumber": row.get::<_, Option<i32>>("pull_request_number"),
                        "pullRequestUrl": row.get::<_, Option<String>>("pull_request_url"),
                        "summary": row.get::<_, Option<String>>("summary"),
                        "planMarkdown": row.get::<_, Option<String>>("plan_markdown"),
                        "errorMessage": row.get::<_, Option<String>>("error_message"),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(json!({ "session": session })))
}

async fn stop_code_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, session_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let sid = parse_uuid(&session_id, "sessionId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_code_sessions");
                    let updated = tx
                        .tx
                        .execute(
                            &format!(
                                "UPDATE {tbl} SET stage = 'stopped', updated_at = clock_timestamp() WHERE id = $1"
                            ),
                            &[&sid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    if updated == 0 {
                        return Err(ApiError::not_found("code-session-not-found", "Code session not found"));
                    }
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "id": sid.to_string(), "stage": "stopped" })))
}

async fn answer_code_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, session_id, request_id)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _uid = require_session_user(&state, &headers).await?;
    let _wid = workspace_uuid(&workspace_id)?;
    let sid = parse_uuid(&session_id, "sessionId")?;
    let rid = parse_uuid(&request_id, "requestId")?;
    Ok(Json(json!({
        "sessionId": sid.to_string(),
        "requestId": rid.to_string(),
        "answered": true,
        "answer": body,
    })))
}

async fn get_code_terminal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, session_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let _uid = require_session_user(&state, &headers).await?;
    let _wid = workspace_uuid(&workspace_id)?;
    let sid = parse_uuid(&session_id, "sessionId")?;
    Ok(Json(json!({ "sessionId": sid.to_string(), "chunks": [] })))
}

async fn stream_code_terminal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, session_id)): Path<(String, String)>,
) -> Result<Sse<impl futures_util::Stream<Item = Result<Event, Infallible>>>, ApiError> {
    let _uid = require_session_user(&state, &headers).await?;
    let _wid = workspace_uuid(&workspace_id)?;
    let sid = parse_uuid(&session_id, "sessionId")?;
    let init = Event::default()
        .event("ready")
        .data(json!({ "sessionId": sid.to_string() }).to_string());
    Ok(Sse::new(stream::once(async move { Ok(init) })).keep_alive(KeepAlive::default()))
}

async fn stream_browser_live(
    state: &AppState,
    session_id: &str,
) -> Result<axum::response::Response, ApiError> {
    let client = state.browser_host.as_ref().ok_or_else(|| {
        ApiError::service_unavailable("browser-unavailable", "Browser host is not configured")
    })?;
    let upstream = client
        .frames_stream(session_id)
        .await
        .map_err(map_browser_host_error)?;
    let body = axum::body::Body::from_stream(upstream.bytes_stream());
    axum::response::Response::builder()
        .status(StatusCode::OK)
        .header(
            axum::http::header::CONTENT_TYPE,
            "text/event-stream; charset=utf-8",
        )
        .header(axum::http::header::CACHE_CONTROL, "no-cache, no-transform")
        .header("x-accel-buffering", "no")
        .body(body)
        .map_err(|err| ApiError::internal(err.to_string()))
}

async fn forward_browser_input(
    state: &AppState,
    session_id: &str,
    body: Value,
) -> Result<StatusCode, ApiError> {
    let client = state.browser_host.as_ref().ok_or_else(|| {
        ApiError::service_unavailable("browser-unavailable", "Browser host is not configured")
    })?;
    client
        .input(session_id, body)
        .await
        .map_err(map_browser_host_error)?;
    Ok(StatusCode::NO_CONTENT)
}

fn map_browser_host_error(err: tulipfarm_browser::BrowserHostError) -> ApiError {
    match err {
        tulipfarm_browser::BrowserHostError::SessionNotFound => {
            ApiError::not_found("session-not-found", "Browser session is not open")
        }
        tulipfarm_browser::BrowserHostError::Unavailable(msg) => {
            ApiError::service_unavailable("browser-unavailable", msg)
        }
        tulipfarm_browser::BrowserHostError::InvalidConfig(msg) => ApiError::internal(msg),
        tulipfarm_browser::BrowserHostError::Remote {
            status, message, ..
        } => {
            if status == 404 {
                ApiError::not_found("session-not-found", message)
            } else if status >= 500 {
                ApiError::service_unavailable("browser-unavailable", message)
            } else {
                ApiError::bad_request("browser-error", message)
            }
        }
    }
}

async fn chat_browser_live(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(String, String)>,
) -> Result<axum::response::Response, ApiError> {
    let _uid = require_session_user(&state, &headers).await?;
    let _wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&chat_id, "chatId")?;
    stream_browser_live(&state, &cid.to_string()).await
}

async fn chat_browser_input(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<StatusCode, ApiError> {
    require_csrf(&state, &headers)?;
    let _uid = require_session_user(&state, &headers).await?;
    let _wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&chat_id, "chatId")?;
    forward_browser_input(&state, &cid.to_string(), body).await
}

async fn task_browser_live(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id)): Path<(String, String)>,
) -> Result<axum::response::Response, ApiError> {
    let _uid = require_session_user(&state, &headers).await?;
    let _wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&task_id, "taskId")?;
    stream_browser_live(&state, &tid.to_string()).await
}

async fn task_browser_input(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<StatusCode, ApiError> {
    require_csrf(&state, &headers)?;
    let _uid = require_session_user(&state, &headers).await?;
    let _wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&task_id, "taskId")?;
    forward_browser_input(&state, &tid.to_string(), body).await
}

async fn list_browser_logins(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let logins = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_browser_logins");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT id, owner_membership_id, name, site, needs_sign_in, \
                                 to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                                 to_char(saved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS saved_at, \
                                 to_char(last_used_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS last_used_at \
                                 FROM {tbl} WHERE status = 'active' ORDER BY saved_at DESC"
                            ),
                            &[],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let is_admin = member.role == tulipfarm_access::WorkspaceRole::Admin;
                    Ok::<Vec<Value>, ApiError>(
                        rows.iter()
                            .map(|r| {
                                let owner: Uuid = r.get("owner_membership_id");
                                let needs_sign_in: bool = r.get("needs_sign_in");
                                let status = if needs_sign_in {
                                    "needs-sign-in"
                                } else {
                                    "active"
                                };
                                let can_manage = is_admin || owner == actor.membership_id;
                                json!({
                                    "id": r.get::<_, Uuid>("id").to_string(),
                                    "name": r.get::<_, String>("name"),
                                    "site": r.get::<_, String>("site"),
                                    "ownerMembershipId": owner.to_string(),
                                    "status": status,
                                    "grants": [],
                                    "canManage": can_manage,
                                    "canUse": true,
                                    "createdAt": r.get::<_, String>("created_at"),
                                    "savedAt": r.get::<_, String>("saved_at"),
                                    "lastUsedAt": r.get::<_, Option<String>>("last_used_at"),
                                })
                            })
                            .collect(),
                    )
                })
            },
        )
        .await?;
    Ok(Json(json!({ "enabled": true, "logins": logins })))
}

async fn save_browser_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _cid = parse_uuid(&chat_id, "chatId")?;
    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("name-required", "Login name is required"))?
        .to_string();
    let site = body
        .get("site")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("example.com")
        .to_string();
    let runtime = require_runtime(&state)?;
    let lid = Uuid::new_v4();
    let name_c = name.clone();
    let site_c = site.clone();
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_browser_logins");
                    let state_val = json!({});
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {tbl} (id, owner_membership_id, name, site, state, status) \
                                 VALUES ($1, $2, $3, $4, $5, 'active')"
                            ),
                            &[&lid, &member.id, &name_c, &site_c, &state_val],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(json!({ "login": { "id": lid.to_string(), "name": name, "site": site } })),
    ))
}

async fn update_browser_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, login_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let lid = parse_uuid(&login_id, "loginId")?;
    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_browser_logins");
                    let updated = tx
                        .tx
                        .execute(
                            &format!(
                                "UPDATE {tbl} SET name = COALESCE($2, name) WHERE id = $1 AND status = 'active'"
                            ),
                            &[&lid, &name],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    if updated == 0 {
                        return Err(ApiError::not_found("login-not-found", "Browser login not found"));
                    }
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "id": lid.to_string(), "updated": true })))
}

async fn put_browser_login_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, login_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let lid = parse_uuid(&login_id, "loginId")?;
    let grants_arr = body
        .get("grants")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let runtime = require_runtime(&state)?;
    let saved = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let grants_arr = grants_arr.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Write, true, None).await?;
                    let actor = resolve_human(client, &tx.schema, &uid).await?;
                    let member = current_member(client, &tx.schema, &actor).await?;
                    let logins_t = qualified(&tx.schema, "tf_browser_logins");
                    let grants_t = qualified(&tx.schema, "tf_browser_login_grants");
                    let events_t = qualified(&tx.schema, "tf_browser_login_events");
                    let row = client
                        .query_opt(
                            &format!(
                                "SELECT owner_membership_id FROM {logins_t} WHERE id = $1 AND status = 'active'"
                            ),
                            &[&lid],
                        )
                        .await?
                        .ok_or_else(|| {
                            ApiError::not_found("not-found", "browser login not found")
                        })?;
                    let owner_mid: Uuid = row.get("owner_membership_id");
                    if owner_mid != member.id && member.role != tulipfarm_access::WorkspaceRole::Admin {
                        let has_manage = client
                            .query_opt(
                                &format!(
                                    "SELECT 1 FROM {grants_t} \
                                     WHERE login_id = $1 AND membership_id = $2 AND role = 'manage'"
                                ),
                                &[&lid, &member.id],
                            )
                            .await?
                            .is_some();
                        if !has_manage {
                            return Err(ApiError::forbidden("forbidden", "cannot manage grants"));
                        }
                    }
                    client
                        .execute(
                            &format!("DELETE FROM {grants_t} WHERE login_id = $1"),
                            &[&lid],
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
                                     (login_id, grantee, membership_id, team_id, role, granted_by) \
                                     VALUES ($1, $2, $3, $4, $5, $6) \
                                     ON CONFLICT (login_id, grantee) DO UPDATE SET role = EXCLUDED.role"
                                ),
                                &[&lid, &grantee, &mid, &tid, &role, &member.id],
                            )
                            .await?;
                    }
                    let _ = client
                        .execute(
                            &format!(
                                "INSERT INTO {events_t} (id, login_id, actor_membership_id, operation, details) \
                                 VALUES ($1, $2, $3, 'grants.updated', $4)"
                            ),
                            &[&Uuid::new_v4(), &lid, &member.id, &json!({ "count": grants_arr.len() })],
                        )
                        .await;
                    let rows = client
                        .query(
                            &format!(
                                "SELECT membership_id, team_id, role FROM {grants_t} \
                                 WHERE login_id = $1 ORDER BY grantee"
                            ),
                            &[&lid],
                        )
                        .await?;
                    let list: Vec<Value> = rows
                        .into_iter()
                        .map(|r| {
                            let mid: Option<Uuid> = r.get("membership_id");
                            let tid: Option<Uuid> = r.get("team_id");
                            let role: String = r.get("role");
                            if let Some(m) = mid {
                                json!({ "kind": "member", "memberId": m, "role": role })
                            } else if let Some(t) = tid {
                                json!({ "kind": "team", "teamId": t, "role": role })
                            } else {
                                json!({ "kind": "workspace", "role": role })
                            }
                        })
                        .collect();
                    Ok::<Vec<Value>, ApiError>(list)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "loginId": lid.to_string(), "grants": saved })))
}

async fn delete_browser_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, login_id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let lid = parse_uuid(&login_id, "loginId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                    let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_browser_logins");
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {tbl} SET status = 'deleted', state = NULL, deleted_at = clock_timestamp() \
                                 WHERE id = $1 AND status = 'active'"
                            ),
                            &[&lid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn load_browser_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id, login_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let _uid = require_session_user(&state, &headers).await?;
    let _wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&chat_id, "chatId")?;
    let lid = parse_uuid(&login_id, "loginId")?;
    Ok(Json(json!({
        "chatId": cid.to_string(),
        "loginId": lid.to_string(),
        "loaded": true,
    })))
}
