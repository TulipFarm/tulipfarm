use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, qualified};
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/auth/options",
            get(crate::better_auth::auth_options_handler),
        )
        .route(
            "/v1/dev/sign-in-link",
            get(crate::better_auth::dev_sign_in_link_handler),
        )
        .route(
            "/v1/dev/session",
            get(crate::better_auth::dev_session_handler),
        )
        .route(
            "/v1/auth/{*path}",
            any(crate::better_auth::auth_wildcard_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/model-catalog",
            get(get_model_catalog),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agent-tasks/{taskId}/api-calls",
            get(list_task_api_calls),
        )
        .route(
            "/v1/workspaces/{workspaceId}/api-calls/{callId}",
            get(get_api_call),
        )
        .route(
            "/v1/workspaces/{workspaceId}/api-calls/{callId}/decision",
            post(decide_api_call),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/execution/files",
            get(list_execution_files),
        )
        .route(
            "/v1/workspaces/{workspaceId}/conversations/{chatId}/execution/files/content",
            get(get_execution_file_content),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/query/translate",
            post(translate_table_query),
        )
        .route(
            "/v1/workspaces/{workspaceId}/tables/{tableId}/query/translations/{requestId}",
            get(get_table_query_translation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/system-packages/validate",
            post(validate_system_package),
        )
        .route(
            "/v1/workspaces/{workspaceId}/system-package-installations",
            get(list_system_package_installations).post(create_system_package_installation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/system-package-installations/{installationId}",
            get(get_system_package_installation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/system-package-installations/{installationId}/resume",
            post(resume_system_package_installation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/system-package-installations/{installationId}/approve",
            post(approve_system_package_installation),
        )
        .route(
            "/v1/workspaces/{workspaceId}/system-package-installations/{installationId}/review",
            post(review_system_package_installation),
        )
}

fn is_valid_family_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 100
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn is_encodable_subscription_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.split(['.', '-']).all(|seg| {
            !seg.is_empty()
                && seg
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

fn is_encodable_byok_slug(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    !bytes.is_empty()
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|b| {
            b.is_ascii_lowercase()
                || b.is_ascii_digit()
                || matches!(*b, b'.' | b'/' | b'_' | b':' | b'-')
        })
}

fn plan_model_family_id(provider: &str, slug: &str, connection_id: Uuid) -> Option<String> {
    if slug == "auto" || slug.is_empty() {
        return None;
    }
    let is_byok = provider.starts_with("byok-");
    let prefix = match provider {
        "chatgpt" => "chatgpt-",
        "claude" => "claude-plan-",
        "copilot" => "copilot-",
        "byok-anthropic" => "byok-anthropic-",
        "byok-openai" => "byok-openai-",
        "byok-google" => "byok-google-",
        "byok-xai" => "byok-xai-",
        "byok-openai-compatible" => "byok-compat-",
        _ => return None,
    };
    let id = if is_byok {
        let lower = slug.to_ascii_lowercase();
        if !is_encodable_byok_slug(&lower) {
            return None;
        }
        let encoded = lower
            .replace("--", "--h")
            .replace('.', "--d")
            .replace('/', "--s")
            .replace('_', "--u")
            .replace(':', "--c");
        if provider == "byok-openai-compatible" {
            let tag = &connection_id.simple().to_string()[..8];
            format!("{prefix}{tag}-{encoded}")
        } else {
            format!("{prefix}{encoded}")
        }
    } else {
        if !is_encodable_subscription_slug(slug) {
            return None;
        }
        format!("{prefix}{}", slug.replace('.', "--"))
    };
    if is_valid_family_id(&id) {
        Some(id)
    } else {
        None
    }
}

fn plan_model_vendor(provider: &str, slug: &str) -> &'static str {
    let lower = slug.to_ascii_lowercase();
    if lower.starts_with("claude") {
        return "anthropic";
    }
    if lower.starts_with("gpt")
        || lower.starts_with("codex")
        || lower.starts_with("chatgpt")
        || (lower.starts_with('o') && lower.as_bytes().get(1).is_some_and(u8::is_ascii_digit))
    {
        return "openai";
    }
    if lower.starts_with("gemini") {
        return "google";
    }
    if lower.starts_with("grok") {
        return "xai";
    }
    match provider {
        "chatgpt" | "byok-openai" => "openai",
        "claude" | "byok-anthropic" => "anthropic",
        "copilot" => "github",
        "byok-google" => "google",
        "byok-xai" => "xai",
        _ => "openai-compatible",
    }
}

struct ConnectedPlanModel {
    family_id: String,
    provider: String,
    slug: String,
    label: String,
    image_input: bool,
    own: bool,
    limited_at: Option<String>,
}

async fn get_model_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let (disabled_families, plan_models) = runtime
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
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let tbl = qualified(&tx.schema, "tf_model_availability");
                    let rows = tx
                        .tx
                        .query(
                            &format!("SELECT family_id FROM {tbl} WHERE enabled = false"),
                            &[],
                        )
                        .await
                        .unwrap_or_default();
                    let disabled: std::collections::HashSet<String> = rows
                        .iter()
                        .map(|r| r.get::<_, String>("family_id"))
                        .collect();

                    let t_conn = qualified(&tx.schema, "tf_subscription_connections");
                    let t_grants = qualified(&tx.schema, "tf_subscription_grants");
                    let t_tm = qualified(&tx.schema, "tf_member_teams");
                    let conn_rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT c.id, c.provider, c.models, c.disabled_models, \
                                        (c.owner_membership_id = $1) AS own, \
                                        (to_jsonb(c)->>'usage_limited_at') AS usage_limited_at \
                                 FROM {t_conn} c \
                                 WHERE c.state = 'connected' \
                                   AND COALESCE((to_jsonb(c)->>'use_for_chat')::boolean, true) \
                                   AND ( \
                                     c.owner_membership_id = $1 \
                                     OR EXISTS ( \
                                       SELECT 1 FROM {t_grants} g \
                                       WHERE g.connection_id = c.id \
                                         AND ( \
                                           g.grantee = 'workspace' \
                                           OR g.membership_id = $1 \
                                           OR g.team_id IN ( \
                                             SELECT tm.team_id FROM {t_tm} tm \
                                             WHERE tm.membership_id = $1 \
                                           ) \
                                         ) \
                                     ) \
                                   ) \
                                 ORDER BY (c.owner_membership_id = $1) DESC, c.created_at ASC"
                            ),
                            &[&member.id],
                        )
                        .await
                        .map_err(|e| {
                            tracing::error!(error = %e, "model catalog subscription query failed");
                            ApiError::from(e)
                        })?;

                    let mut seen = std::collections::HashSet::new();
                    let mut offered = Vec::new();
                    for r in conn_rows {
                        let conn_id: Uuid = r.get(0);
                        let provider: String = r.get(1);
                        let models_val: Option<Value> = r.get(2);
                        let disabled_slugs: Vec<String> = r.get(3);
                        let own: bool = r.get(4);
                        let limited_at: Option<String> = r
                            .get::<_, Option<String>>(5)
                            .and_then(|s| chrono::DateTime::parse_from_rfc3339(&s).ok())
                            .map(|dt| dt.to_rfc3339());
                        let disabled_set: std::collections::HashSet<&str> =
                            disabled_slugs.iter().map(String::as_str).collect();
                        let Some(models_arr) = models_val.and_then(|v| v.as_array().cloned())
                        else {
                            continue;
                        };
                        for item in models_arr {
                            let Some(slug) = item.get("slug").and_then(Value::as_str) else {
                                continue;
                            };
                            if disabled_set.contains(slug) {
                                continue;
                            }
                            let Some(family_id) = plan_model_family_id(&provider, slug, conn_id)
                            else {
                                continue;
                            };
                            if !seen.insert(family_id.clone()) {
                                continue;
                            }
                            let label = item
                                .get("label")
                                .and_then(Value::as_str)
                                .filter(|s| !s.trim().is_empty())
                                .unwrap_or(slug)
                                .to_string();
                            let image_input = item
                                .get("imageInput")
                                .and_then(Value::as_bool)
                                .unwrap_or(true);
                            offered.push(ConnectedPlanModel {
                                family_id,
                                provider: provider.clone(),
                                slug: slug.to_string(),
                                label,
                                image_input,
                                own,
                                limited_at: limited_at.clone(),
                            });
                        }
                    }

                    Ok::<(std::collections::HashSet<String>, Vec<ConnectedPlanModel>), ApiError>((
                        disabled, offered,
                    ))
                })
            },
        )
        .await?;

    let credits_per_usd = state.hosted.credits_per_usd;
    let today = chrono::Utc::now().format("%Y-%m-%d").to_string();
    let catalog = tulipfarm_config::load_model_catalog();
    let mut projected = tulipfarm_config::project_model_catalog(
        &catalog,
        &today,
        &disabled_families,
        credits_per_usd,
    );
    let existing_ids: std::collections::HashSet<String> = projected
        .families
        .iter()
        .filter_map(|f| f.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    for pm in plan_models {
        if existing_ids.contains(&pm.family_id) {
            continue;
        }
        let is_disabled = disabled_families.contains(&pm.family_id);
        let available = !is_disabled;
        let plan_usage = json!({
            "plan": if pm.own { "own" } else { "shared" },
            "status": if pm.limited_at.is_some() { "limit-reached" } else { "available" },
            "limitedAt": pm.limited_at,
            "premiumRequests": Value::Null,
        });
        let display_name = if pm.label.trim().is_empty() {
            pm.slug.as_str()
        } else {
            pm.label.as_str()
        };
        let current_version = {
            let candidate: String = pm
                .slug
                .to_ascii_lowercase()
                .chars()
                .map(|c| {
                    if c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-')
                    {
                        c
                    } else {
                        '-'
                    }
                })
                .take(100)
                .collect();
            let valid = !candidate.is_empty()
                && candidate
                    .as_bytes()
                    .first()
                    .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
            if valid {
                candidate
            } else {
                pm.family_id.clone()
            }
        };
        projected.families.push(json!({
            "id": pm.family_id,
            "displayName": display_name,
            "vendor": plan_model_vendor(&pm.provider, &pm.slug),
            "currentVersion": current_version,
            "provider": pm.provider,
            "inputCreditsPerMillionTokens": Value::Null,
            "outputCreditsPerMillionTokens": Value::Null,
            "speed": 2,
            "quality": 3,
            "imageInput": pm.image_input,
            "imageModelId": Value::Null,
            "planUsage": plan_usage,
            "available": available,
            "unavailableReason": if available { Value::Null } else { json!("workspace-disabled") },
            "mappingRevision": if available { json!("plan-v1") } else { Value::Null },
            "pricingRevision": if available { json!("plan-v1") } else { Value::Null },
            "fallbackFor": [],
        }));
    }
    Ok(Json(json!({
        "families": projected.families,
        "imageModels": projected.image_models,
        "defaultChatFamilyId": projected.default_chat_family_id,
    })))
}

async fn list_task_api_calls(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, task_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&task_id, "taskId")?;
    let runtime = require_runtime(&state)?;
    let calls = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_api_calls");
                let rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT id, method, redacted_url, host, purpose, status, response_status, \
                             duration_ms, error_code, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                             FROM {tbl} WHERE task_id = $1 ORDER BY created_at DESC LIMIT 100"
                        ),
                        &[&tid],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Vec<Value>, ApiError>(
                    rows.iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id").to_string(),
                                "method": r.get::<_, String>("method"),
                                "redactedUrl": r.get::<_, String>("redacted_url"),
                                "host": r.get::<_, String>("host"),
                                "purpose": r.get::<_, Option<String>>("purpose"),
                                "status": r.get::<_, String>("status"),
                                "responseStatus": r.get::<_, Option<i32>>("response_status"),
                                "durationMs": r.get::<_, Option<i32>>("duration_ms"),
                                "errorCode": r.get::<_, Option<String>>("error_code"),
                                "createdAt": r.get::<_, String>("created_at"),
                            })
                        })
                        .collect(),
                )
            })
        })
        .await?;
    Ok(Json(json!({ "calls": calls })))
}

async fn get_api_call(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, call_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&call_id, "callId")?;
    let runtime = require_runtime(&state)?;
    let call = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_api_calls");
                let row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id, method, redacted_url, host, request, purpose, digest, status, \
                             response_status, duration_ms, error_code, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                             FROM {tbl} WHERE id = $1"
                        ),
                        &[&cid],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::not_found("api-call-not-found", "API call not found"))?;
                Ok::<Value, ApiError>(json!({
                    "id": row.get::<_, Uuid>("id").to_string(),
                    "method": row.get::<_, String>("method"),
                    "redactedUrl": row.get::<_, String>("redacted_url"),
                    "host": row.get::<_, String>("host"),
                    "request": row.get::<_, Option<Value>>("request"),
                    "purpose": row.get::<_, Option<String>>("purpose"),
                    "digest": row.get::<_, Option<String>>("digest"),
                    "status": row.get::<_, String>("status"),
                    "responseStatus": row.get::<_, Option<i32>>("response_status"),
                    "durationMs": row.get::<_, Option<i32>>("duration_ms"),
                    "errorCode": row.get::<_, Option<String>>("error_code"),
                    "createdAt": row.get::<_, String>("created_at"),
                }))
            })
        })
        .await?;
    Ok(Json(json!({ "call": call })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiCallDecisionBody {
    decision: String,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    command_id: Option<String>,
}

async fn decide_api_call(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, call_id)): Path<(String, String)>,
    Json(body): Json<ApiCallDecisionBody>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&call_id, "callId")?;
    if body.decision != "approve" && body.decision != "reject" {
        return Err(ApiError::bad_request(
            "invalid-decision",
            "Decision must be 'approve' or 'reject'",
        ));
    }
    let command_id = body
        .command_id
        .as_deref()
        .and_then(|s| Uuid::parse_str(s).ok())
        .unwrap_or_else(Uuid::new_v4);
    let runtime = require_runtime(&state)?;
    let decision = body.decision.clone();
    runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let calls = qualified(&tx.schema, "tf_api_calls");
                let decisions = qualified(&tx.schema, "tf_api_call_decisions");
                let row = tx
                    .tx
                    .query_opt(
                        &format!("SELECT digest FROM {calls} WHERE id = $1"),
                        &[&cid],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::not_found("api-call-not-found", "API call not found"))?;
                let digest: String = row
                    .get::<_, Option<String>>("digest")
                    .ok_or_else(|| ApiError::bad_request("no-digest", "API call does not require approval"))?;
                tx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {decisions} (call_id, membership_id, command_id, digest, decision, reason) \
                             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (call_id) DO NOTHING"
                        ),
                        &[&cid, &member.id, &command_id, &digest, &decision, &body.reason],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<(), ApiError>(())
            })
        })
        .await?;
    Ok(Json(
        json!({ "callId": cid.to_string(), "decision": body.decision }),
    ))
}

async fn list_execution_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(String, String)>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let cid = parse_uuid(&chat_id, "chatId")?;
    let after = params
        .get("after")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let after = after.clone();
                Box::pin(async move {
                    let client = tx.tx.client();
                    lock_authorization(client, &tx.schema, LockMode::Read, true, None).await?;
                    let actor = resolve_human(client, &tx.schema, &uid).await?;
                    let _member = current_member(client, &tx.schema, &actor).await?;
                    let areas_t = qualified(&tx.schema, "tf_execution_areas");
                    let area = client
                        .query_opt(
                            &format!(
                                "SELECT id, manifest_id FROM {areas_t} \
                                 WHERE conversation_id = $1 AND state = 'active' LIMIT 1"
                            ),
                            &[&cid],
                        )
                        .await
                        .ok()
                        .flatten();
                    let Some(area_row) = area else {
                        return Ok::<_, ApiError>(json!({
                            "manifestId": Value::Null,
                            "files": [],
                            "after": Value::Null,
                        }));
                    };
                    let area_id: Uuid = area_row.get("id");
                    let manifest_id: Option<Uuid> = area_row.get("manifest_id");
                    let Some(mid) = manifest_id else {
                        return Ok::<_, ApiError>(json!({
                            "manifestId": Value::Null,
                            "files": [],
                            "after": Value::Null,
                        }));
                    };
                    let files_t = qualified(&tx.schema, "tf_execution_manifest_files");
                    let rows = client
                        .query(
                            &format!(
                                "SELECT path, size, sha256, executable \
                                 FROM {files_t} \
                                 WHERE area_id = $1 AND manifest_id = $2 \
                                   AND ($3::text IS NULL OR path > $3) \
                                 ORDER BY path ASC LIMIT 100"
                            ),
                            &[&area_id, &mid, &after],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let files: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            json!({
                                "path": r.get::<_, String>("path"),
                                "size": r.get::<_, i64>("size"),
                                "sha256": r.get::<_, String>("sha256"),
                                "executable": r.get::<_, bool>("executable"),
                            })
                        })
                        .collect();
                    let next_after = if rows.len() == 100 {
                        rows.last()
                            .map(|r| Value::String(r.get::<_, String>("path")))
                            .unwrap_or(Value::Null)
                    } else {
                        Value::Null
                    };
                    Ok::<_, ApiError>(json!({
                        "manifestId": mid.to_string(),
                        "files": files,
                        "after": next_after,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(payload))
}

async fn get_execution_file_content(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, chat_id)): Path<(String, String)>,
    Query(_params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _cid = parse_uuid(&chat_id, "chatId")?;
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
    Err(ApiError::not_found(
        "execution-file-not-found",
        "Execution file not found",
    ))
}

async fn translate_table_query(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let tid = parse_uuid(&table_id, "tableId")?;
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
    let request_id = Uuid::new_v4();
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({
            "requestId": request_id.to_string(),
            "tableId": tid.to_string(),
            "status": "pending",
            "prompt": body.get("prompt").cloned().unwrap_or(Value::Null),
        })),
    ))
}

async fn get_table_query_translation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id, request_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let _tid = parse_uuid(&table_id, "tableId")?;
    let _rid = parse_uuid(&request_id, "requestId")?;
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
    Err(ApiError::not_found(
        "translation-not-found",
        "Query translation not found",
    ))
}

async fn validate_system_package(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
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
    let valid = body.is_object();
    Ok(Json(json!({ "valid": valid, "issues": [] })))
}

async fn list_system_package_installations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let installations = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_system_package_installations");
                let rows = tx
                    .tx
                    .query(
                        &format!(
                            "SELECT id, status, version, package_digest, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                             to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
                             FROM {tbl} ORDER BY created_at DESC LIMIT 100"
                        ),
                        &[],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Vec<Value>, ApiError>(
                    rows.iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id").to_string(),
                                "status": r.get::<_, String>("status"),
                                "version": r.get::<_, i32>("version"),
                                "packageDigest": r.get::<_, String>("package_digest"),
                                "createdAt": r.get::<_, String>("created_at"),
                                "updatedAt": r.get::<_, String>("updated_at"),
                            })
                        })
                        .collect(),
                )
            })
        })
        .await?;
    Ok(Json(
        json!({ "installations": installations, "nextCursor": Value::Null }),
    ))
}

async fn create_system_package_installation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let request_id = body
        .get("requestId")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok())
        .unwrap_or_else(Uuid::new_v4);
    let package = body.get("package").cloned().unwrap_or_else(|| json!({}));
    let bindings = body.get("bindings").cloned().unwrap_or_else(|| json!({}));
    let inst = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_system_package_installations");
                let id = Uuid::new_v4();
                let digest = "0".repeat(64);
                let empty_obj = json!({});
                tx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {tbl} (id, membership_id, user_id, request_id, package_digest, input_digest, package, bindings, identities, nodes) \
                             VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8, $8) \
                             ON CONFLICT (membership_id, request_id) DO NOTHING"
                        ),
                        &[&id, &member.id, &uid, &request_id, &digest, &package, &bindings, &empty_obj],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<Value, ApiError>(json!({
                    "id": id.to_string(),
                    "status": "pending",
                }))
            })
        })
        .await?;
    Ok((StatusCode::CREATED, Json(json!({ "installation": inst }))))
}

async fn get_system_package_installation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, installation_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&installation_id, "installationId")?;
    let runtime = require_runtime(&state)?;
    let inst = runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_system_package_installations");
                let row = tx
                    .tx
                    .query_opt(
                        &format!(
                            "SELECT id, status, version, package, bindings, nodes, \
                             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at, \
                             to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS updated_at \
                             FROM {tbl} WHERE id = $1"
                        ),
                        &[&iid],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .ok_or_else(|| {
                        ApiError::not_found("installation-not-found", "System package installation not found")
                    })?;
                Ok::<Value, ApiError>(json!({
                    "id": row.get::<_, Uuid>("id").to_string(),
                    "status": row.get::<_, String>("status"),
                    "version": row.get::<_, i32>("version"),
                    "package": row.get::<_, Value>("package"),
                    "bindings": row.get::<_, Value>("bindings"),
                    "nodes": row.get::<_, Value>("nodes"),
                    "createdAt": row.get::<_, String>("created_at"),
                    "updatedAt": row.get::<_, String>("updated_at"),
                }))
            })
        })
        .await?;
    Ok(Json(json!({ "installation": inst })))
}

async fn resume_system_package_installation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, installation_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&installation_id, "installationId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_system_package_installations");
                let updated = tx
                    .tx
                    .execute(
                        &format!(
                            "UPDATE {tbl} SET status = 'running', updated_at = clock_timestamp() WHERE id = $1"
                        ),
                        &[&iid],
                    )
                    .await
                    .map_err(ApiError::from)?;
                if updated == 0 {
                    return Err(ApiError::not_found(
                        "installation-not-found",
                        "System package installation not found",
                    ));
                }
                Ok::<(), ApiError>(())
            })
        })
        .await?;
    Ok(Json(json!({ "id": iid.to_string(), "status": "running" })))
}

async fn approve_system_package_installation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, installation_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&installation_id, "installationId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let _member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let tbl = qualified(&tx.schema, "tf_system_package_installations");
                let updated = tx
                    .tx
                    .execute(
                        &format!(
                            "UPDATE {tbl} SET status = 'running', updated_at = clock_timestamp() WHERE id = $1"
                        ),
                        &[&iid],
                    )
                    .await
                    .map_err(ApiError::from)?;
                if updated == 0 {
                    return Err(ApiError::not_found(
                        "installation-not-found",
                        "System package installation not found",
                    ));
                }
                Ok::<(), ApiError>(())
            })
        })
        .await?;
    Ok(Json(json!({ "id": iid.to_string(), "approved": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewBody {
    resource_key: String,
    decision: String,
    #[serde(default)]
    request_id: Option<String>,
}

async fn review_system_package_installation(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, installation_id)): Path<(String, String)>,
    Json(body): Json<ReviewBody>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&installation_id, "installationId")?;
    if body.decision != "approve" && body.decision != "reject" {
        return Err(ApiError::bad_request(
            "invalid-decision",
            "Decision must be 'approve' or 'reject'",
        ));
    }
    let request_id = body
        .request_id
        .as_deref()
        .and_then(|s| Uuid::parse_str(s).ok())
        .unwrap_or_else(Uuid::new_v4);
    let runtime = require_runtime(&state)?;
    let decision = body.decision.clone();
    let resource_key = body.resource_key.clone();
    runtime
        .transaction_try(&wid.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, move |tx| {
            let uid = uid.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, true, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &uid).await?;
                let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let reviews = qualified(&tx.schema, "tf_system_package_reviews");
                let digest = "0".repeat(64);
                tx.tx
                    .execute(
                        &format!(
                            "INSERT INTO {reviews} (installation_id, resource_key, membership_id, request_id, digest, decision) \
                             VALUES ($1, $2, $3, $4, $5, $6) \
                             ON CONFLICT (installation_id, resource_key) DO NOTHING"
                        ),
                        &[&iid, &resource_key, &member.id, &request_id, &digest, &decision],
                    )
                    .await
                    .map_err(ApiError::from)?;
                Ok::<(), ApiError>(())
            })
        })
        .await?;
    Ok(Json(json!({
        "installationId": iid.to_string(),
        "resourceKey": body.resource_key,
        "decision": body.decision,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_model_family_id_validates_slugs_for_catalog_schema() {
        let conn = Uuid::parse_str("12345678-1234-1234-1234-123456789abc").unwrap();
        assert_eq!(
            plan_model_family_id("chatgpt", "gpt-5.1-codex", conn).as_deref(),
            Some("chatgpt-gpt-5--1-codex")
        );
        assert_eq!(
            plan_model_family_id("claude", "claude-sonnet-4-5", conn).as_deref(),
            Some("claude-plan-claude-sonnet-4-5")
        );
        assert_eq!(
            plan_model_family_id("copilot", "claude-3.7-sonnet", conn).as_deref(),
            Some("copilot-claude-3--7-sonnet")
        );
        assert_eq!(plan_model_family_id("copilot", "auto", conn), None);
        assert_eq!(
            plan_model_family_id("copilot", "claude_3_5_sonnet", conn),
            None
        );
        assert_eq!(plan_model_family_id("chatgpt", "GPT-5", conn), None);
        assert_eq!(plan_model_family_id("copilot", "foo/bar", conn), None);
        assert_eq!(
            plan_model_family_id("byok-openai-compatible", "Anthropic/claude_4:beta", conn)
                .as_deref(),
            Some("byok-compat-12345678-anthropic--sclaude--u4--cbeta")
        );
    }
}
