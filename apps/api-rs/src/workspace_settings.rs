//! Workspace settings, action-review policy, and command recovery routes.
//!
//! Parity with `apps/api/src/workspace-settings.ts`, `packages/workspaces/src/settings.ts`,
//! and `packages/workspaces/src/action-review.ts`.

use crate::app::AppState;
use crate::auth::authenticate_session;
use crate::workspaces::is_valid_avatar_image;
use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use hmac::{Hmac, Mac};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Sha256;
use std::sync::LazyLock;
use tulipfarm_access::{
    AccessError, LockMode, WorkspaceRole, current_member, lock_authorization, resolve_human,
};
use tulipfarm_workspace_storage::{
    ACTION_REVIEW_MIN_VERSION, COMMON_COMPATIBILITY, CommonCompatibility,
    RecommendationChangeInput, RecommendationChangeKind, ReviewAction, StorageError,
    StorageUnavailableCode, WorkspaceAccess, active_recommendation_members, qualified,
    read_review_policy, record_recommendation_change,
};
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

const SETTINGS_ERROR_CODES: &[&str] = &[
    "workspace-settings-not-found",
    "workspace-settings-request-conflict",
    "workspace-settings-revision-conflict",
    "workspace-settings-confirmation-mismatch",
];

#[derive(Debug, Clone)]
pub enum SettingsRouteError {
    ActionReview(&'static str),
    WorkspaceSettings(String),
    Unavailable,
    BadRequest,
    Internal,
}

impl IntoResponse for SettingsRouteError {
    fn into_response(self) -> Response {
        match self {
            Self::ActionReview(code) => {
                let status = if code == "action-review-admin-required" {
                    StatusCode::FORBIDDEN
                } else {
                    StatusCode::BAD_REQUEST
                };
                (status, Json(json!({ "error": code }))).into_response()
            }
            Self::WorkspaceSettings(code) => {
                let status = if code == "workspace-settings-not-found" {
                    StatusCode::NOT_FOUND
                } else {
                    StatusCode::CONFLICT
                };
                (status, Json(json!({ "error": code }))).into_response()
            }
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "workspace-unavailable" })),
            )
                .into_response(),
            Self::BadRequest => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid-request" })),
            )
                .into_response(),
            Self::Internal => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "workspace-settings-operation-failed" })),
            )
                .into_response(),
        }
    }
}

// --- Closed grammar action-review compiler (exact parity with packages/workspaces/src/action-review.ts) ---

struct PhraseSpec {
    action: ReviewAction,
    regex: Regex,
    label: &'static str,
}

static PHRASES: LazyLock<Vec<PhraseSpec>> = LazyLock::new(|| {
    vec![
        PhraseSpec {
            action: ReviewAction::CreateTable,
            regex: Regex::new(r"^(?:creat(?:e|es|ing)|mak(?:e|es|ing)) (?:a |an? new )?tables?$")
                .unwrap(),
            label: "creating a table",
        },
        PhraseSpec {
            action: ReviewAction::CreateAgent,
            regex: Regex::new(r"^(?:creat(?:e|es|ing)|mak(?:e|es|ing)) (?:an? |an? new )?agents?$")
                .unwrap(),
            label: "creating an agent",
        },
        PhraseSpec {
            action: ReviewAction::CreateSkill,
            regex: Regex::new(r"^(?:creat(?:e|es|ing)|mak(?:e|es|ing)) (?:a |a new )?skills?$")
                .unwrap(),
            label: "creating a skill",
        },
        PhraseSpec {
            action: ReviewAction::CreateWorkflow,
            regex: Regex::new(
                r"^(?:creat(?:e|es|ing)|mak(?:e|es|ing)) (?:an? |a new )?(?:inactive )?workflows?$",
            )
            .unwrap(),
            label: "creating an inactive workflow",
        },
        PhraseSpec {
            action: ReviewAction::CreateRow,
            regex: Regex::new(
                r"^(?:creat(?:e|es|ing)|add(?:s|ing)?|insert(?:s|ing)?) (?:a |a new )?rows?$",
            )
            .unwrap(),
            label: "adding a row",
        },
        PhraseSpec {
            action: ReviewAction::UpdateRow,
            regex: Regex::new(r"^(?:updat(?:e|es|ing)|edit(?:s|ing)?) (?:a |an existing )?rows?$")
                .unwrap(),
            label: "updating a row",
        },
        PhraseSpec {
            action: ReviewAction::DeleteRow,
            regex: Regex::new(
                r"^(?:delet(?:e|es|ing)|remov(?:e|es|ing)) (?:a |an existing )?rows?$",
            )
            .unwrap(),
            label: "deleting a row",
        },
    ]
});

static PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:please )?ask(?: me)? (?:before |when(?:ever)? (?:bud |you )?)").unwrap()
});
static CLAUSE_SPLIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r",? but not before ").unwrap());
static TERM_SPLIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r",\s*(?:and |or )?| (?:and|or) ").unwrap());
static PASSIVE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:a |an |new )?(tables?|agents?|skills?|workflows?|rows?) (?:is|are) (created|added|updated|deleted)$")
        .unwrap()
});
static TABLE_CREATION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(tables?) creation$").unwrap());
static CONFIRMATION_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-f0-9]{64}$").unwrap());

#[derive(Debug, Clone, Serialize)]
pub struct CompiledRule {
    pub actions: Vec<ReviewAction>,
    pub interpretation: String,
}

fn match_phrase(phrase: &str) -> Option<ReviewAction> {
    PHRASES
        .iter()
        .find(|p| p.regex.is_match(phrase))
        .map(|p| p.action)
}

fn label_for(action: ReviewAction) -> &'static str {
    PHRASES
        .iter()
        .find(|p| p.action == action)
        .map(|p| p.label)
        .unwrap_or("")
}

fn format_disjunction(items: &[&str]) -> String {
    match items.len() {
        0 => String::new(),
        1 => items[0].to_string(),
        2 => format!("{} or {}", items[0], items[1]),
        _ => {
            let head = items[..items.len() - 1].join(", ");
            format!("{head}, or {}", items[items.len() - 1])
        }
    }
}

fn parse_action_list(text: &str) -> Result<Vec<ReviewAction>, SettingsRouteError> {
    let mut list: Vec<ReviewAction> = Vec::new();
    let mut verb = String::new();
    for term in TERM_SPLIT_RE.split(text) {
        let active = if let Some(caps) = PASSIVE_RE.captures(term) {
            let noun = &caps[1];
            let op = &caps[2];
            let v = if op == "added" {
                "add"
            } else {
                &op[..op.len() - 1]
            };
            format!("{v} {noun}")
        } else {
            term.to_string()
        };
        let normalized = if let Some(caps) = TABLE_CREATION_RE.captures(&active) {
            format!("create {}", &caps[1])
        } else {
            active
        };

        let explicit = match_phrase(&normalized);
        let action = explicit.or_else(|| match_phrase(&format!("{verb} {normalized}")));
        let Some(action) = action else {
            return Err(SettingsRouteError::ActionReview(
                "action-review-clarification-required",
            ));
        };
        if list.contains(&action) {
            return Err(SettingsRouteError::ActionReview(
                "action-review-clarification-required",
            ));
        }
        list.push(action);
        if explicit.is_some()
            && let Some(first_word) = normalized.split(' ').next()
        {
            verb = first_word.to_string();
        }
    }
    Ok(list)
}

pub fn compile_action_review_rule(rule: &str) -> Result<CompiledRule, SettingsRouteError> {
    let collapsed = rule
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let text = collapsed.strip_suffix('.').unwrap_or(&collapsed);
    let stripped = PREFIX_RE.replace(text, "");
    let clauses: Vec<&str> = CLAUSE_SPLIT_RE.split(&stripped).collect();
    if clauses.len() > 2 {
        return Err(SettingsRouteError::ActionReview(
            "action-review-clarification-required",
        ));
    }
    let actions = parse_action_list(clauses[0])?;
    let excluded = if clauses.len() == 2 {
        parse_action_list(clauses[1])?
    } else {
        Vec::new()
    };
    if excluded.iter().any(|id| actions.contains(id)) {
        return Err(SettingsRouteError::ActionReview(
            "action-review-clarification-required",
        ));
    }
    let action_labels: Vec<&str> = actions.iter().map(|a| label_for(*a)).collect();
    let excluded_labels: Vec<&str> = excluded.iter().map(|a| label_for(*a)).collect();
    let excl_sentence = if excluded_labels.is_empty() {
        String::new()
    } else {
        format!(
            " This rule will not ask before {}.",
            format_disjunction(&excluded_labels)
        )
    };
    let interpretation = format!(
        "Bud will ask before {}.{} Other review requirements still apply.",
        format_disjunction(&action_labels),
        excl_sentence
    );
    Ok(CompiledRule {
        actions,
        interpretation,
    })
}

fn compute_preview_confirmation(
    preview_key: &str,
    workspace_id: &str,
    membership_id: &str,
    revision: i32,
    rule: &str,
    compiled: &CompiledRule,
) -> Result<String, SettingsRouteError> {
    // Matches `JSON.stringify([tx.workspaceId, membershipId, revision, rule, compiled])`
    // where `compiled = { actions, interpretation }` (exact key order).
    let payload = serde_json::to_string(&json!([
        workspace_id,
        membership_id,
        revision,
        rule,
        {
            "actions": compiled.actions,
            "interpretation": compiled.interpretation,
        }
    ]))
    .map_err(|_| SettingsRouteError::Internal)?;

    let mut mac = HmacSha256::new_from_slice(preview_key.as_bytes())
        .map_err(|_| SettingsRouteError::Internal)?;
    mac.update(payload.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

// --- Request bodies ---

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RenameWorkspaceBody {
    pub request_id: Uuid,
    pub expected_revision: i64,
    pub name: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SetWorkspaceIconBody {
    pub request_id: Uuid,
    pub expected_revision: i64,
    pub icon: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DeleteWorkspaceBody {
    pub request_id: Uuid,
    pub expected_revision: i64,
    pub confirmation_name: String,
    pub acknowledge_retained_data: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PreviewReviewBody {
    pub rule: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
pub enum SaveReviewBody {
    #[serde(rename_all = "camelCase")]
    Auto { expected_revision: i32 },
    #[serde(rename_all = "camelCase")]
    Ask {
        expected_revision: i32,
        rule: String,
        confirmation: String,
    },
}

// --- Core settings executor ---

fn map_storage_err(err: StorageError) -> SettingsRouteError {
    match err {
        StorageError::Unavailable(StorageUnavailableCode::Disabled) => {
            SettingsRouteError::WorkspaceSettings("workspace-settings-not-found".into())
        }
        StorageError::Unavailable(_) => SettingsRouteError::Unavailable,
        StorageError::Db(pg) => {
            if let Some(db) = pg.as_db_error()
                && SETTINGS_ERROR_CODES.contains(&db.message())
            {
                return SettingsRouteError::WorkspaceSettings(db.message().to_string());
            }
            SettingsRouteError::Internal
        }
        _ => SettingsRouteError::Internal,
    }
}

async fn lock_and_resolve_member<C: tokio_postgres::GenericClient>(
    client: &C,
    schema: &str,
    user_id: Uuid,
    mode: LockMode,
) -> Result<(tulipfarm_access::HumanActor, tulipfarm_access::Membership), SettingsRouteError> {
    if let Err(err) = lock_authorization(client, schema, mode, true, None).await {
        return Err(match err {
            AccessError::Denied | AccessError::WorkspaceMembershipDenied { .. } => {
                SettingsRouteError::WorkspaceSettings("workspace-settings-not-found".into())
            }
            _ => SettingsRouteError::Internal,
        });
    }
    let actor = resolve_human(client, schema, &user_id.to_string())
        .await
        .map_err(|err| match err {
            AccessError::Denied | AccessError::WorkspaceMembershipDenied { .. } => {
                SettingsRouteError::WorkspaceSettings("workspace-settings-not-found".into())
            }
            _ => SettingsRouteError::Internal,
        })?;
    let member = current_member(client, schema, &actor)
        .await
        .map_err(|err| match err {
            AccessError::Denied | AccessError::WorkspaceMembershipDenied { .. } => {
                SettingsRouteError::WorkspaceSettings("workspace-settings-not-found".into())
            }
            _ => SettingsRouteError::Internal,
        })?;
    Ok((actor, member))
}

async fn execute_settings_command(
    state: &AppState,
    workspace_id: Uuid,
    user_id: Uuid,
    command: Option<Value>,
) -> Result<Value, SettingsRouteError> {
    let runtime = state
        .workspace_runtime
        .as_ref()
        .ok_or(SettingsRouteError::Unavailable)?;

    let is_delete = command
        .as_ref()
        .and_then(|c| c.get("kind").and_then(Value::as_str))
        == Some("delete");
    let access = if is_delete {
        WorkspaceAccess::Exclusive
    } else {
        WorkspaceAccess::Shared
    };
    let ws_lower = workspace_id.to_string().to_lowercase();

    let res: Result<Result<Value, SettingsRouteError>, StorageError> = runtime
        .transaction(
            &ws_lower,
            COMMON_COMPATIBILITY,
            access,
            move |wtx| {
                Box::pin(async move {
                    let schema = wtx.schema.clone();
                    let mode = if command.is_some() {
                        LockMode::Write
                    } else {
                        LockMode::Read
                    };
                    let (actor, member) =
                        match lock_and_resolve_member(&*wtx.tx, &schema, user_id, mode).await {
                            Ok(pair) => pair,
                            Err(e) => return Ok(Err(e)),
                        };
                    if command.is_some() && member.role != WorkspaceRole::Admin {
                        return Ok(Err(SettingsRouteError::WorkspaceSettings(
                            "workspace-settings-not-found".into(),
                        )));
                    }

                    let row = wtx
                        .tx
                        .query_one(
                            "SELECT app.workspace_settings($1::uuid, $2::uuid, $3::uuid, $4::jsonb) AS result",
                            &[&workspace_id, &user_id, &actor.membership_id, &command],
                        )
                        .await?;
                    let mut result_val: Value = row.get("result");

                    let Some(cmd) = &command else {
                        if let Some(obj) = result_val.as_object_mut() {
                            obj.insert(
                                "canManage".to_string(),
                                json!(member.role == WorkspaceRole::Admin),
                            );
                        }
                        return Ok(Ok(result_val));
                    };

                    let kind = cmd.get("kind").and_then(Value::as_str).unwrap_or("");
                    let req_id_str = cmd.get("requestId").and_then(Value::as_str).unwrap_or("");
                    let req_id = Uuid::parse_str(req_id_str).unwrap_or_else(|_| Uuid::new_v4());
                    let op = format!("workspace.{kind}");

                    let audit_table = qualified(&schema, "tf_audit_events");
                    wtx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {audit_table}(id,actor_id,operation,subject_id) \
                                 VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING"
                            ),
                            &[&req_id, &actor.membership_id, &op, &workspace_id],
                        )
                        .await?;

                    if kind == "delete" {
                        let members = active_recommendation_members(&*wtx.tx, &schema).await?;
                        let ws_str = workspace_id.to_string();
                        record_recommendation_change(
                            &*wtx.tx,
                            &schema,
                            RecommendationChangeInput {
                                id: req_id,
                                kind: RecommendationChangeKind::Settings,
                                source_id: &ws_str,
                                membership_ids: &members,
                                invalidate: true,
                            },
                        )
                        .await?;
                    }

                    Ok(Ok(result_val))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(val)) => Ok(val),
        Ok(Err(e)) => Err(e),
        Err(e) => Err(map_storage_err(e)),
    }
}

// --- Route handlers ---

pub async fn get_workspace_settings_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return SettingsRouteError::BadRequest.into_response();
    };

    match execute_settings_command(&state, workspace_id, user_id, None).await {
        Ok(val) => (StatusCode::OK, Json(val)).into_response(),
        Err(err) => err.into_response(),
    }
}

pub async fn rename_workspace_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    method: Method,
    headers: HeaderMap,
    body: Result<Json<RenameWorkspaceBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return SettingsRouteError::BadRequest.into_response();
    };
    let Ok(Json(input)) = body else {
        return SettingsRouteError::BadRequest.into_response();
    };
    let trimmed = input.name.trim();
    if trimmed.is_empty() || trimmed.len() > 80 || input.expected_revision < 0 {
        return SettingsRouteError::BadRequest.into_response();
    }

    let cmd = json!({
        "kind": "rename",
        "requestId": input.request_id,
        "expectedRevision": input.expected_revision,
        "name": trimmed,
    });

    match execute_settings_command(&state, workspace_id, user_id, Some(cmd)).await {
        Ok(val) => (StatusCode::OK, Json(val)).into_response(),
        Err(err) => err.into_response(),
    }
}

pub async fn set_workspace_icon_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    method: Method,
    headers: HeaderMap,
    body: Result<Json<SetWorkspaceIconBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return SettingsRouteError::BadRequest.into_response();
    };
    let Ok(Json(input)) = body else {
        return SettingsRouteError::BadRequest.into_response();
    };
    if input.expected_revision < 0
        || input
            .icon
            .as_deref()
            .is_some_and(|i| !is_valid_avatar_image(i))
    {
        return SettingsRouteError::BadRequest.into_response();
    }

    let cmd = json!({
        "kind": "icon",
        "requestId": input.request_id,
        "expectedRevision": input.expected_revision,
        "icon": input.icon,
    });

    match execute_settings_command(&state, workspace_id, user_id, Some(cmd)).await {
        Ok(val) => (StatusCode::OK, Json(val)).into_response(),
        Err(err) => err.into_response(),
    }
}

async fn replay_delete_receipt(
    state: &AppState,
    workspace_id: Uuid,
    user_id: Uuid,
    input: &DeleteWorkspaceBody,
) -> Result<Option<Value>, SettingsRouteError> {
    let pool = state.pool.as_ref().ok_or(SettingsRouteError::Unavailable)?;
    let client = pool
        .get()
        .await
        .map_err(|_| SettingsRouteError::Unavailable)?;
    let row = client
        .query_opt(
            "SELECT command, receipt FROM app.workspace_settings_commands \
             WHERE workspace_id = $1 AND request_id = $2 AND user_id = $3",
            &[&workspace_id, &input.request_id, &user_id],
        )
        .await
        .map_err(|_| SettingsRouteError::Internal)?;
    let Some(row) = row else {
        return Ok(None);
    };
    let stored_cmd: Value = row.get("command");
    let receipt: Value = row.get("receipt");
    let kind_ok = stored_cmd.get("kind").and_then(Value::as_str) == Some("delete")
        && receipt.get("kind").and_then(Value::as_str) == Some("delete");
    let rev_ok =
        stored_cmd.get("expectedRevision").and_then(Value::as_i64) == Some(input.expected_revision);
    let name_ok = stored_cmd.get("confirmationName").and_then(Value::as_str)
        == Some(input.confirmation_name.as_str());
    if !kind_ok || !rev_ok || !name_ok {
        return Err(SettingsRouteError::WorkspaceSettings(
            "workspace-settings-request-conflict".into(),
        ));
    }
    Ok(Some(receipt))
}

pub async fn delete_workspace_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    method: Method,
    headers: HeaderMap,
    body: Result<Json<DeleteWorkspaceBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return SettingsRouteError::BadRequest.into_response();
    };
    let Ok(Json(input)) = body else {
        return SettingsRouteError::BadRequest.into_response();
    };
    if input.expected_revision < 0
        || input.confirmation_name.is_empty()
        || input.confirmation_name.len() > 80
        || !input.acknowledge_retained_data
    {
        return SettingsRouteError::BadRequest.into_response();
    }

    match replay_delete_receipt(&state, workspace_id, user_id, &input).await {
        Ok(Some(receipt)) => return (StatusCode::OK, Json(receipt)).into_response(),
        Ok(None) => {}
        Err(err) => return err.into_response(),
    }

    let cmd = json!({
        "kind": "delete",
        "requestId": input.request_id,
        "expectedRevision": input.expected_revision,
        "confirmationName": input.confirmation_name,
        "acknowledgeRetainedData": true,
    });

    match execute_settings_command(&state, workspace_id, user_id, Some(cmd)).await {
        Ok(val) => (StatusCode::OK, Json(val)).into_response(),
        Err(SettingsRouteError::WorkspaceSettings(code))
            if code == "workspace-settings-not-found" =>
        {
            match replay_delete_receipt(&state, workspace_id, user_id, &input).await {
                Ok(Some(receipt)) => (StatusCode::OK, Json(receipt)).into_response(),
                Ok(None) => SettingsRouteError::WorkspaceSettings(code).into_response(),
                Err(err) => err.into_response(),
            }
        }
        Err(err) => err.into_response(),
    }
}

pub async fn get_settings_command_handler(
    State(state): State<AppState>,
    Path((workspace_id_raw, request_id_raw)): Path<(String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(request_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&request_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return SettingsRouteError::BadRequest.into_response();
    };

    let Some(pool) = &state.pool else {
        return SettingsRouteError::Unavailable.into_response();
    };
    let Ok(client) = pool.get().await else {
        return SettingsRouteError::Unavailable.into_response();
    };

    match client
        .query_opt(
            "SELECT receipt FROM app.workspace_settings_commands \
             WHERE workspace_id = $1 AND user_id = $2 AND request_id = $3 \
               AND command->>'kind' IN ('rename', 'icon', 'delete')",
            &[&workspace_id, &user_id, &request_id],
        )
        .await
    {
        Ok(Some(row)) => {
            let receipt: Value = row.get("receipt");
            (StatusCode::OK, Json(receipt)).into_response()
        }
        Ok(None) => SettingsRouteError::WorkspaceSettings("workspace-settings-not-found".into())
            .into_response(),
        Err(_) => SettingsRouteError::Internal.into_response(),
    }
}

pub async fn get_model_availability_command_handler(
    State(state): State<AppState>,
    Path((workspace_id_raw, request_id_raw)): Path<(String, String)>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(request_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&request_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return SettingsRouteError::BadRequest.into_response();
    };

    let Some(pool) = &state.pool else {
        return SettingsRouteError::Unavailable.into_response();
    };
    let Ok(client) = pool.get().await else {
        return SettingsRouteError::Unavailable.into_response();
    };

    match client
        .query_opt(
            "SELECT receipt FROM app.workspace_settings_commands \
             WHERE workspace_id = $1 AND user_id = $2 AND request_id = $3 \
               AND command->>'kind' = 'model-availability'",
            &[&workspace_id, &user_id, &request_id],
        )
        .await
    {
        Ok(Some(row)) => {
            let receipt: Value = row.get("receipt");
            (StatusCode::OK, Json(receipt)).into_response()
        }
        Ok(None) => SettingsRouteError::WorkspaceSettings("workspace-settings-not-found".into())
            .into_response(),
        Err(_) => SettingsRouteError::Internal.into_response(),
    }
}

// --- Action review routes ---

fn action_review_compat() -> CommonCompatibility {
    CommonCompatibility {
        minimum: ACTION_REVIEW_MIN_VERSION,
        maximum: COMMON_COMPATIBILITY.maximum,
    }
}

pub async fn get_action_review_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return SettingsRouteError::BadRequest.into_response();
    };

    let Some(runtime) = &state.workspace_runtime else {
        return SettingsRouteError::Unavailable.into_response();
    };
    let ws = workspace_id.to_string();

    let res: Result<Result<Value, SettingsRouteError>, StorageError> = runtime
        .transaction(
            &ws,
            action_review_compat(),
            WorkspaceAccess::Shared,
            move |wtx| {
                Box::pin(async move {
                    let schema = wtx.schema.clone();
                    let (_actor, member) =
                        match lock_and_resolve_member(&*wtx.tx, &schema, user_id, LockMode::Read)
                            .await
                        {
                            Ok(pair) => pair,
                            Err(e) => return Ok(Err(e)),
                        };
                    let policy = read_review_policy(&*wtx.tx, &schema, wtx.common_version).await?;
                    let mut val = serde_json::to_value(policy).unwrap_or_default();
                    if let Some(obj) = val.as_object_mut() {
                        obj.insert(
                            "canManage".to_string(),
                            json!(member.role == WorkspaceRole::Admin),
                        );
                    }
                    Ok(Ok(val))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(val)) => (StatusCode::OK, Json(val)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(err) => map_storage_err(err).into_response(),
    }
}

pub async fn preview_action_review_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    method: Method,
    headers: HeaderMap,
    body: Result<Json<PreviewReviewBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return SettingsRouteError::BadRequest.into_response();
    };
    let Ok(Json(input)) = body else {
        return SettingsRouteError::BadRequest.into_response();
    };
    let rule = input.rule.trim().to_string();
    if rule.is_empty() || rule.len() > 500 {
        return SettingsRouteError::BadRequest.into_response();
    }

    let Some(runtime) = &state.workspace_runtime else {
        return SettingsRouteError::Unavailable.into_response();
    };
    let ws = workspace_id.to_string();
    let ws_clone = ws.clone();

    let res: Result<Result<Value, SettingsRouteError>, StorageError> = runtime
        .transaction(
            &ws,
            action_review_compat(),
            WorkspaceAccess::Shared,
            move |wtx| {
                Box::pin(async move {
                    let schema = wtx.schema.clone();
                    let (actor, member) =
                        match lock_and_resolve_member(&*wtx.tx, &schema, user_id, LockMode::Read)
                            .await
                        {
                            Ok(pair) => pair,
                            Err(e) => return Ok(Err(e)),
                        };
                    if member.role != WorkspaceRole::Admin {
                        return Ok(Err(SettingsRouteError::ActionReview(
                            "action-review-admin-required",
                        )));
                    }
                    let policy = read_review_policy(&*wtx.tx, &schema, wtx.common_version).await?;
                    let compiled = match compile_action_review_rule(&rule) {
                        Ok(c) => c,
                        Err(e) => return Ok(Err(e)),
                    };
                    let table = qualified(&schema, "tf_action_review");
                    let key_row = wtx
                        .tx
                        .query_one(
                            &format!("SELECT preview_key FROM {table} WHERE id = 1"),
                            &[],
                        )
                        .await?;
                    let preview_key: Uuid = key_row.get("preview_key");
                    let confirmation = match compute_preview_confirmation(
                        &preview_key.to_string(),
                        &ws_clone,
                        &actor.membership_id.to_string(),
                        policy.revision,
                        &rule,
                        &compiled,
                    ) {
                        Ok(c) => c,
                        Err(e) => return Ok(Err(e)),
                    };
                    Ok(Ok(json!({
                        "revision": policy.revision,
                        "actions": compiled.actions,
                        "interpretation": compiled.interpretation,
                        "confirmation": confirmation,
                    })))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(val)) => (StatusCode::OK, Json(val)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(err) => map_storage_err(err).into_response(),
    }
}

pub async fn save_action_review_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    method: Method,
    headers: HeaderMap,
    body: Result<Json<SaveReviewBody>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, true).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let (Ok(workspace_id), Ok(user_id)) = (
        Uuid::parse_str(&workspace_id_raw),
        Uuid::parse_str(&session.user.id),
    ) else {
        return SettingsRouteError::BadRequest.into_response();
    };
    let Ok(Json(command)) = body else {
        return SettingsRouteError::BadRequest.into_response();
    };

    match &command {
        SaveReviewBody::Auto { expected_revision } => {
            if *expected_revision < 0 {
                return SettingsRouteError::BadRequest.into_response();
            }
        }
        SaveReviewBody::Ask {
            expected_revision,
            rule,
            confirmation,
        } => {
            let trimmed = rule.trim();
            if *expected_revision < 0
                || trimmed.is_empty()
                || trimmed.len() > 500
                || !CONFIRMATION_RE.is_match(confirmation)
            {
                return SettingsRouteError::BadRequest.into_response();
            }
        }
    }

    let Some(runtime) = &state.workspace_runtime else {
        return SettingsRouteError::Unavailable.into_response();
    };
    let ws = workspace_id.to_string();
    let ws_clone = ws.clone();

    let res: Result<Result<Value, SettingsRouteError>, StorageError> = runtime
        .transaction(
            &ws,
            action_review_compat(),
            WorkspaceAccess::Shared,
            move |wtx| {
                Box::pin(async move {
                    let schema = wtx.schema.clone();
                    let (actor, member) =
                        match lock_and_resolve_member(&*wtx.tx, &schema, user_id, LockMode::Write)
                            .await
                        {
                            Ok(pair) => pair,
                            Err(e) => return Ok(Err(e)),
                        };
                    if member.role != WorkspaceRole::Admin {
                        return Ok(Err(SettingsRouteError::ActionReview(
                            "action-review-admin-required",
                        )));
                    }

                    let policy = read_review_policy(&*wtx.tx, &schema, wtx.common_version).await?;
                    let (mode_str, expected_rev, rule_opt, actions_vec, interp_opt) = match &command
                    {
                        SaveReviewBody::Auto { expected_revision } => {
                            ("auto", *expected_revision, None, Vec::<String>::new(), None)
                        }
                        SaveReviewBody::Ask {
                            expected_revision,
                            rule,
                            confirmation,
                        } => {
                            if policy.revision != *expected_revision {
                                return Ok(Err(SettingsRouteError::WorkspaceSettings(
                                    "workspace-settings-revision-conflict".into(),
                                )));
                            }
                            let trimmed_rule = rule.trim().to_string();
                            let compiled = match compile_action_review_rule(&trimmed_rule) {
                                Ok(c) => c,
                                Err(e) => return Ok(Err(e)),
                            };
                            let table = qualified(&schema, "tf_action_review");
                            let key_row = wtx
                                .tx
                                .query_one(
                                    &format!("SELECT preview_key FROM {table} WHERE id = 1"),
                                    &[],
                                )
                                .await?;
                            let preview_key: Uuid = key_row.get("preview_key");
                            let expected_conf = match compute_preview_confirmation(
                                &preview_key.to_string(),
                                &ws_clone,
                                &actor.membership_id.to_string(),
                                policy.revision,
                                &trimmed_rule,
                                &compiled,
                            ) {
                                Ok(c) => c,
                                Err(e) => return Ok(Err(e)),
                            };
                            if confirmation != &expected_conf {
                                return Ok(Err(SettingsRouteError::WorkspaceSettings(
                                    "workspace-settings-confirmation-mismatch".into(),
                                )));
                            }
                            let acts = compiled
                                .actions
                                .iter()
                                .map(|a| a.as_str().to_string())
                                .collect();
                            (
                                "ask",
                                *expected_revision,
                                Some(trimmed_rule),
                                acts,
                                Some(compiled.interpretation),
                            )
                        }
                    };

                    if policy.revision != expected_rev {
                        return Ok(Err(SettingsRouteError::WorkspaceSettings(
                            "workspace-settings-revision-conflict".into(),
                        )));
                    }

                    let fn_name = qualified(&schema, "tf_set_action_review");
                    let saved_row = wtx
                        .tx
                        .query_one(
                            &format!("SELECT {fn_name}($1,$2,$3,$4,$5,$6,$7) AS saved"),
                            &[
                                &user_id,
                                &actor.membership_id,
                                &policy.revision,
                                &mode_str,
                                &rule_opt,
                                &actions_vec,
                                &interp_opt,
                            ],
                        )
                        .await?;
                    let saved: bool = saved_row.get("saved");
                    if !saved {
                        return Ok(Err(SettingsRouteError::WorkspaceSettings(
                            "workspace-settings-revision-conflict".into(),
                        )));
                    }

                    let audit_table = qualified(&schema, "tf_audit_events");
                    wtx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {audit_table}(id,actor_id,operation,subject_id) \
                             VALUES($1,$2,'workspace.action-review',$3)"
                            ),
                            &[&Uuid::new_v4(), &actor.membership_id, &workspace_id],
                        )
                        .await?;

                    let updated = read_review_policy(&*wtx.tx, &schema, wtx.common_version).await?;
                    let mut val = serde_json::to_value(updated).unwrap_or_default();
                    if let Some(obj) = val.as_object_mut() {
                        obj.insert("canManage".to_string(), json!(true));
                    }
                    Ok(Ok(val))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(val)) => (StatusCode::OK, Json(val)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(err) => map_storage_err(err).into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compiles_action_review_rules_with_exact_ts_grammar_parity() {
        let c =
            compile_action_review_rule("Please ask me before creating a table or deleting rows.")
                .unwrap();
        assert_eq!(
            c.actions,
            vec![ReviewAction::CreateTable, ReviewAction::DeleteRow]
        );
        assert_eq!(
            c.interpretation,
            "Bud will ask before creating a table or deleting a row. Other review requirements still apply."
        );

        let c2 = compile_action_review_rule(
            "Ask before creating tables, agents, and skills, but not before adding a row.",
        )
        .unwrap();
        assert_eq!(
            c2.actions,
            vec![
                ReviewAction::CreateTable,
                ReviewAction::CreateAgent,
                ReviewAction::CreateSkill
            ]
        );
        assert_eq!(
            c2.interpretation,
            "Bud will ask before creating a table, creating an agent, or creating a skill. This rule will not ask before adding a row. Other review requirements still apply."
        );

        // Passive voice & table creation shorthand
        let c3 =
            compile_action_review_rule("Ask whenever a row is deleted or table creation").unwrap();
        assert_eq!(
            c3.actions,
            vec![ReviewAction::DeleteRow, ReviewAction::CreateTable]
        );

        // Ambiguous / overlapping exclusions must request clarification
        assert!(compile_action_review_rule("ask before doing risky things").is_err());
        assert!(
            compile_action_review_rule("ask before deleting rows but not before deleting rows")
                .is_err()
        );
    }

    #[test]
    fn computes_deterministic_hmac_confirmation() {
        let compiled = compile_action_review_rule("Ask before deleting rows").unwrap();
        let conf = compute_preview_confirmation(
            "00000000-0000-0000-0000-000000000001",
            "00000000-0000-0000-0000-000000000002",
            "00000000-0000-0000-0000-000000000003",
            0,
            "Ask before deleting rows",
            &compiled,
        )
        .unwrap();
        assert_eq!(conf.len(), 64);
        assert!(CONFIRMATION_RE.is_match(&conf));
    }
}
