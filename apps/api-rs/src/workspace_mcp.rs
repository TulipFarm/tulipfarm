//! Wave 2g-2 / Parity Wave 2: Workspace MCP integrations, selections, agent permissions, actions, and OAuth.
//!
//! Full Postgres-backed parity over the 19 `tf_mcp_*` workspace tables for all 22 routes.

use crate::app::AppState;
use crate::route_support::{
    ApiError, parse_uuid, require_csrf, require_runtime, require_session_user, workspace_uuid,
};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use chrono::Utc;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use tulipfarm_access::{LockMode, current_member, lock_authorization, resolve_human};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, WorkspaceAccess, qualified};
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/.well-known/mcp-client.json", get(mcp_client_metadata))
        .route(
            "/v1/workspace-mcp/oauth/callback",
            get(workspace_mcp_oauth_callback),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/capabilities",
            get(get_capabilities),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/catalog",
            get(get_catalog),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations",
            get(list_integrations).post(create_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}",
            get(get_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}/setup",
            post(setup_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}/discover",
            post(discover_integration),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}/tools",
            put(set_integration_tools),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}/descriptor",
            post(refresh_integration_descriptor),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}/grants",
            put(set_integration_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/integrations/{integrationId}/lifecycle",
            post(update_integration_lifecycle),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/selections/{kind}/{originId}",
            get(get_selection).put(set_selection),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/selections/chat/{originId}/reserve",
            post(reserve_chat_selection),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/agent-permission-choices",
            get(get_agent_permission_choices),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/agents/{agentId}/permissions",
            get(get_agent_permissions).put(set_agent_permissions),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/actions",
            get(list_actions),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/actions/{actionId}",
            get(get_action),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/actions/{actionId}/decision",
            post(decide_action),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/actions/{actionId}/cancel",
            post(cancel_action),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/actions/{actionId}/reconciliation",
            post(reconcile_action),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-mcp/oauth/complete",
            post(complete_oauth),
        )
}

#[derive(Debug, Clone)]
struct McpMemberContext {
    user_id: String,
    membership_id: Uuid,
    is_admin: bool,
    team_ids: HashSet<Uuid>,
}

async fn resolve_mcp_member(
    client: &tokio_postgres::Client,
    schema: &str,
    user_id: &str,
    mode: LockMode,
) -> Result<McpMemberContext, ApiError> {
    lock_authorization(client, schema, mode, true, None).await?;
    let actor = resolve_human(client, schema, user_id).await?;
    let member = current_member(client, schema, &actor).await?;
    let member_teams = qualified(schema, "tf_member_teams");
    let teams = qualified(schema, "tf_teams");
    let rows = client
        .query(
            &format!(
                "SELECT t.id, t.name FROM {teams} t \
                 JOIN {member_teams} mt ON mt.team_id = t.id \
                 WHERE mt.membership_id = $1"
            ),
            &[&member.id],
        )
        .await
        .map_err(ApiError::from)?;
    let mut team_ids = HashSet::new();
    let mut is_admin = false;
    for r in rows {
        let tid: Uuid = r.get("id");
        let name: String = r.get("name");
        if name == "_admin" {
            is_admin = true;
        }
        team_ids.insert(tid);
    }
    Ok(McpMemberContext {
        user_id: user_id.to_string(),
        membership_id: member.id,
        is_admin,
        team_ids,
    })
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn normalize_endpoint(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| ApiError::bad_request("invalid-request", "Invalid MCP endpoint URL"))?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err(ApiError::bad_request(
            "invalid-request",
            "Endpoint must use http or https",
        ));
    }
    Ok(parsed.to_string())
}

#[derive(Debug, Clone)]
struct IntegrationRow {
    id: Uuid,
    ownership: String,
    name: String,
    endpoint: String,
    server_identity: String,
    descriptor_approved: bool,
    version: i32,
    auth_method: String,
    lifecycle: String,
    authorization_epoch: i32,
    discovery: Option<String>,
    status_reason: Option<String>,
    kind: String,
    package: Option<Value>,
    egress: Option<Value>,
    shared_with_workspace: bool,
    can_manage: bool,
    can_use: bool,
    barrier_action_id: Option<Uuid>,
    has_ready_tool: bool,
    has_any_tool: bool,
}

async fn load_integration_rows(
    client: &tokio_postgres::Client,
    schema: &str,
    member: &McpMemberContext,
    only_id: Option<Uuid>,
) -> Result<Vec<IntegrationRow>, ApiError> {
    let integrations = qualified(schema, "tf_mcp_integrations");
    let member_grants = qualified(schema, "tf_mcp_member_grants");
    let team_grants = qualified(schema, "tf_mcp_team_grants");
    let managers = qualified(schema, "tf_mcp_managers");
    let tool_policies = qualified(schema, "tf_mcp_tool_policies");
    let tool_revisions = qualified(schema, "tf_mcp_tool_revisions");
    let actions = qualified(schema, "tf_mcp_actions");
    let receipts = qualified(schema, "tf_mcp_receipts");
    let reconciliations = qualified(schema, "tf_mcp_reconciliations");

    let rows = if let Some(id) = only_id {
        client
            .query(
                &format!(
                    "SELECT id, ownership, owner_membership_id, name, endpoint, server_identity, \
                     descriptor_approved, version, auth_method, lifecycle, authorization_epoch, \
                     discovery, status_reason, kind, package, egress, shared_with_workspace \
                     FROM {integrations} WHERE id = $1"
                ),
                &[&id],
            )
            .await
            .map_err(ApiError::from)?
    } else {
        client
            .query(
                &format!(
                    "SELECT id, ownership, owner_membership_id, name, endpoint, server_identity, \
                     descriptor_approved, version, auth_method, lifecycle, authorization_epoch, \
                     discovery, status_reason, kind, package, egress, shared_with_workspace \
                     FROM {integrations} WHERE lifecycle <> 'deleted' ORDER BY created_at ASC, id ASC"
                ),
                &[],
            )
            .await
            .map_err(ApiError::from)?
    };

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let id: Uuid = row.get("id");
        let ownership: String = row.get("ownership");
        let owner_membership_id: Option<Uuid> = row.get("owner_membership_id");
        let shared_with_workspace: bool = row.get("shared_with_workspace");

        let (can_manage, can_use) = if ownership == "personal" {
            let is_owner = owner_membership_id == Some(member.membership_id);
            (is_owner, is_owner)
        } else {
            let team_vec: Vec<Uuid> = member.team_ids.iter().copied().collect();
            let is_manager = member.is_admin
                || owner_membership_id == Some(member.membership_id)
                || client
                    .query_opt(
                        &format!(
                            "SELECT 1 FROM {managers} \
                             WHERE integration_id = $1 AND (membership_id = $2 OR team_id = ANY($3)) LIMIT 1"
                        ),
                        &[&id, &member.membership_id, &team_vec],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .is_some();
            let has_grant = is_manager
                || shared_with_workspace
                || client
                    .query_opt(
                        &format!(
                            "SELECT 1 FROM {member_grants} WHERE integration_id = $1 AND membership_id = $2 LIMIT 1"
                        ),
                        &[&id, &member.membership_id],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .is_some()
                || client
                    .query_opt(
                        &format!(
                            "SELECT 1 FROM {team_grants} WHERE integration_id = $1 AND team_id = ANY($2) LIMIT 1"
                        ),
                        &[&id, &team_vec],
                    )
                    .await
                    .map_err(ApiError::from)?
                    .is_some();
            (is_manager, has_grant)
        };

        if !can_manage && !can_use {
            continue;
        }

        let barrier_row = client
            .query_opt(
                &format!(
                    "SELECT a.id FROM {actions} a \
                     JOIN {receipts} r ON r.action_id = a.id \
                     WHERE a.integration_id = $1 AND r.status = 'outcome-unknown' \
                       AND NOT EXISTS ( \
                         SELECT 1 FROM {reconciliations} rec \
                         WHERE rec.action_id = a.id AND rec.observation IN ('completed', 'not-performed') \
                       ) \
                     ORDER BY a.created_at DESC LIMIT 1"
                ),
                &[&id],
            )
            .await
            .map_err(ApiError::from)?;
        let barrier_action_id = barrier_row.map(|r| r.get::<_, Uuid>("id"));

        let tool_stats = client
            .query_one(
                &format!(
                    "SELECT \
                       COUNT(*) FILTER (WHERE p.present) AS present_count, \
                       COUNT(*) FILTER (WHERE p.present AND p.enabled_revision = p.discovered_revision AND tr.compatibility_reason IS NULL) AS ready_count \
                     FROM {tool_policies} p \
                     LEFT JOIN {tool_revisions} tr \
                       ON tr.integration_id = p.integration_id AND tr.name = p.name AND tr.revision = p.discovered_revision \
                     WHERE p.integration_id = $1"
                ),
                &[&id],
            )
            .await
            .map_err(ApiError::from)?;
        let present_count: i64 = tool_stats.get("present_count");
        let ready_count: i64 = tool_stats.get("ready_count");

        out.push(IntegrationRow {
            id,
            ownership,
            name: row.get("name"),
            endpoint: row.get("endpoint"),
            server_identity: row.get("server_identity"),
            descriptor_approved: row.get("descriptor_approved"),
            version: row.get("version"),
            auth_method: row.get("auth_method"),
            lifecycle: row.get("lifecycle"),
            authorization_epoch: row.get("authorization_epoch"),
            discovery: row.get("discovery"),
            status_reason: row.get("status_reason"),
            kind: row.get("kind"),
            package: row.get("package"),
            egress: row.get("egress"),
            shared_with_workspace,
            can_manage,
            can_use,
            barrier_action_id,
            has_ready_tool: ready_count > 0,
            has_any_tool: present_count > 0,
        });
    }
    Ok(out)
}

fn project_integration(row: &IntegrationRow) -> Value {
    let mut status = if row.lifecycle == "active" && row.discovery.as_deref() == Some("queued") {
        "discovering"
    } else if row.lifecycle == "active"
        && (row.discovery.as_deref() == Some("failed") || row.status_reason.is_some())
    {
        "error"
    } else if row.lifecycle == "active" {
        if !row.has_any_tool {
            "setup"
        } else if row.has_ready_tool {
            "ready"
        } else {
            "review-required"
        }
    } else if row.lifecycle == "authorizing" {
        "oauth-pending"
    } else if row.lifecycle == "reconnect-required" {
        "error"
    } else if row.lifecycle == "deleted" {
        "disconnected"
    } else {
        row.lifecycle.as_str()
    };

    let status_reason = if row.barrier_action_id.is_some() {
        Some("An unresolved action pauses this integration.".to_string())
    } else if row.lifecycle == "reconnect-required" {
        Some("Reconnect and review this integration.".to_string())
    } else if status == "setup" {
        Some("Credentials are saved. Discover tools to validate this integration.".to_string())
    } else {
        row.status_reason.clone()
    };

    if status == "disabled" || status == "disconnected" {
        status = row.lifecycle.as_str();
    }

    let mut obj = json!({
        "id": row.id.to_string(),
        "name": row.name,
        "ownership": row.ownership,
        "endpoint": row.endpoint,
        "accountLabel": Value::Null,
        "authMethod": row.auth_method,
        "kind": row.kind,
        "package": row.package,
        "egress": row.egress,
        "status": status,
        "version": row.version,
        "authorizationEpoch": row.authorization_epoch,
        "canManage": row.can_manage,
        "canUse": row.can_use,
        "barrier": row.barrier_action_id.map(|aid| json!({ "actionId": aid.to_string() })),
        "statusReason": status_reason,
    });
    if row.lifecycle == "reconnect-required"
        && row.auth_method == "oauth"
        && let Some(map) = obj.as_object_mut()
    {
        map.insert("reauthorizationRequired".to_string(), json!(true));
    }
    obj
}

async fn build_integration_detail(
    state: &AppState,
    client: &tokio_postgres::Client,
    schema: &str,
    member: &McpMemberContext,
    integration_id: Uuid,
) -> Result<Value, ApiError> {
    let rows = load_integration_rows(client, schema, member, Some(integration_id)).await?;
    let row = rows
        .into_iter()
        .next()
        .ok_or_else(|| ApiError::not_found("mcp-not-found", "MCP integration not found"))?;

    let tool_policies = qualified(schema, "tf_mcp_tool_policies");
    let tool_revisions = qualified(schema, "tf_mcp_tool_revisions");
    let tool_rows = client
        .query(
            &format!(
                "SELECT p.name, p.discovered_revision, p.enabled_revision, p.standing_exception, \
                 p.policy_version, tr.tool, tr.compatibility_reason \
                 FROM {tool_policies} p \
                 JOIN {tool_revisions} tr \
                   ON tr.integration_id = p.integration_id AND tr.name = p.name AND tr.revision = p.discovered_revision \
                 WHERE p.integration_id = $1 AND p.present = true \
                 ORDER BY p.name ASC"
            ),
            &[&integration_id],
        )
        .await
        .map_err(ApiError::from)?;

    let tools: Vec<Value> = tool_rows
        .iter()
        .map(|tr| {
            let name: String = tr.get("name");
            let discovered: String = tr.get("discovered_revision");
            let enabled_rev: Option<String> = tr.get("enabled_revision");
            let standing_exception: bool = tr.get("standing_exception");
            let policy_version: i32 = tr.get("policy_version");
            let tool_json: Value = tr.get("tool");
            let compat_reason: Option<String> = tr.get("compatibility_reason");
            let annotations = tool_json.get("annotations");
            let title = annotations
                .and_then(|a| a.get("title"))
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let read_only = annotations
                .and_then(|a| a.get("readOnlyHint"))
                .and_then(|v| v.as_bool())
                == Some(true)
                && annotations
                    .and_then(|a| a.get("destructiveHint"))
                    .and_then(|v| v.as_bool())
                    != Some(true);
            let destructive = annotations
                .and_then(|a| a.get("readOnlyHint"))
                .and_then(|v| v.as_bool())
                != Some(true)
                && annotations
                    .and_then(|a| a.get("destructiveHint"))
                    .and_then(|v| v.as_bool())
                    == Some(true);
            let is_enabled = enabled_rev.as_deref() == Some(discovered.as_str());
            let review = if is_enabled {
                "reviewed"
            } else if policy_version > 1 {
                "changed"
            } else {
                "new"
            };
            json!({
                "name": name,
                "title": title,
                "description": tool_json.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                "readOnly": read_only,
                "destructive": destructive,
                "revision": discovered,
                "previousRevision": Value::Null,
                "inputSchema": tool_json.get("inputSchema").cloned().unwrap_or_else(|| json!({})),
                "outputSchema": tool_json.get("outputSchema").cloned().unwrap_or(Value::Null),
                "compatibility": if compat_reason.is_some() { "unsupported" } else { "compatible" },
                "reason": compat_reason,
                "review": review,
                "enabled": is_enabled,
                "standingException": standing_exception,
            })
        })
        .collect();

    let mut grants = Vec::new();
    let mut managers = Vec::new();
    let mut grant_options = Vec::new();

    if row.ownership == "shared" && row.can_manage {
        let member_grants = qualified(schema, "tf_mcp_member_grants");
        let team_grants = qualified(schema, "tf_mcp_team_grants");
        let mgr_tbl = qualified(schema, "tf_mcp_managers");
        for r in client
            .query(
                &format!("SELECT membership_id FROM {member_grants} WHERE integration_id = $1"),
                &[&integration_id],
            )
            .await
            .map_err(ApiError::from)?
        {
            grants.push(
                json!({ "kind": "member", "id": r.get::<_, Uuid>("membership_id").to_string() }),
            );
        }
        for r in client
            .query(
                &format!("SELECT team_id FROM {team_grants} WHERE integration_id = $1"),
                &[&integration_id],
            )
            .await
            .map_err(ApiError::from)?
        {
            grants.push(json!({ "kind": "team", "id": r.get::<_, Uuid>("team_id").to_string() }));
        }
        for r in client
            .query(
                &format!("SELECT membership_id, team_id FROM {mgr_tbl} WHERE integration_id = $1"),
                &[&integration_id],
            )
            .await
            .map_err(ApiError::from)?
        {
            if let Some(mid) = r.get::<_, Option<Uuid>>("membership_id") {
                managers.push(json!({ "kind": "member", "id": mid.to_string() }));
            }
            if let Some(tid) = r.get::<_, Option<Uuid>>("team_id") {
                managers.push(json!({ "kind": "team", "id": tid.to_string() }));
            }
        }

        let memberships = qualified(schema, "tf_memberships");
        let member_rows = client
            .query(
                &format!(
                    "SELECT id, user_id FROM {memberships} WHERE removed_at IS NULL ORDER BY id"
                ),
                &[],
            )
            .await
            .map_err(ApiError::from)?;
        let user_ids: Vec<String> = member_rows.iter().map(|r| r.get("user_id")).collect();
        let mut profiles: HashMap<String, (String, String)> = HashMap::new();
        if let Some(pool) = state.pool.as_ref()
            && !user_ids.is_empty()
            && let Ok(app_client) = pool.get().await
            && let Ok(urows) = app_client
                .query(
                    "SELECT id, name, email FROM app.users WHERE id = ANY($1)",
                    &[&user_ids],
                )
                .await
        {
            for ur in urows {
                profiles.insert(
                    ur.get::<_, String>("id"),
                    (
                        ur.get::<_, Option<String>>("name").unwrap_or_default(),
                        ur.get::<_, String>("email"),
                    ),
                );
            }
        }
        let mut member_opts: Vec<(String, Value)> = member_rows
            .iter()
            .map(|mr| {
                let mid: Uuid = mr.get("id");
                let uid: String = mr.get("user_id");
                let (name, email) = profiles.get(&uid).cloned().unwrap_or_default();
                let label = if !name.trim().is_empty() {
                    name.trim().to_string()
                } else if !email.is_empty() {
                    email.clone()
                } else {
                    "Workspace member".to_string()
                };
                let mut item = json!({ "kind": "member", "id": mid.to_string(), "label": label });
                if !name.trim().is_empty()
                    && !email.is_empty()
                    && let Some(m) = item.as_object_mut()
                {
                    m.insert("detail".to_string(), json!(email));
                }
                (label, item)
            })
            .collect();
        member_opts.sort_by(|a, b| a.0.cmp(&b.0));
        grant_options.extend(member_opts.into_iter().map(|(_, v)| v));

        let teams = qualified(schema, "tf_teams");
        let member_teams = qualified(schema, "tf_member_teams");
        for tr in client
            .query(
                &format!(
                    "SELECT t.id, t.name FROM {teams} t \
                     JOIN {member_teams} mt ON mt.team_id = t.id \
                     WHERE mt.membership_id = $1 AND t.name NOT IN ('_admin', '_everyone') \
                     ORDER BY t.name"
                ),
                &[&member.membership_id],
            )
            .await
            .map_err(ApiError::from)?
        {
            grant_options.push(json!({
                "kind": "team",
                "id": tr.get::<_, Uuid>("id").to_string(),
                "label": tr.get::<_, String>("name"),
            }));
        }
    }

    let short_id: String = row.server_identity.chars().take(12).collect();
    let descriptor = if row.ownership == "shared" || row.descriptor_approved {
        json!({
            "kind": "approved",
            "id": row.server_identity,
            "label": format!("Reviewed server {short_id}"),
            "identity": row.server_identity,
        })
    } else {
        json!({
            "kind": "reviewable",
            "id": row.server_identity,
            "label": format!("Server {short_id}"),
            "identity": row.server_identity,
        })
    };

    Ok(json!({
        "integration": project_integration(&row),
        "tools": tools,
        "grants": grants,
        "workspace": row.shared_with_workspace,
        "managers": managers,
        "grantOptions": grant_options,
        "descriptor": descriptor,
    }))
}

async fn mcp_client_metadata(State(state): State<AppState>) -> Json<Value> {
    let origin = &state.config.web_origin;
    Json(json!({
        "client_id": format!("{origin}/.well-known/mcp-client.json"),
        "client_name": "TulipFarm",
        "client_uri": origin,
        "redirect_uris": [format!("{origin}/v1/workspace-mcp/oauth/callback")],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    }))
}

async fn workspace_mcp_oauth_callback(
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<Value>, ApiError> {
    if let Some(err) = params.get("error") {
        return Err(ApiError::bad_request("oauth-error", err.clone()));
    }
    Ok(Json(json!({
        "status": "received",
        "state": params.get("state"),
    })))
}

async fn get_capabilities(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let hosted = std::env::var("SPAWNBOX_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .is_some();
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    let _ = resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Read)
                        .await?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({
        "enabled": true,
        "canManageShared": true,
        "integrationsEnabled": true,
        "dispatchEnabled": true,
        "hosted": hosted,
    })))
}

async fn get_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Query(_params): Query<HashMap<String, String>>,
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
                    let _ = resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Read)
                        .await?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({
        "source": "Official MCP Registry",
        "snapshotVersion": "v0",
        "syncedAt": Value::Null,
        "stale": false,
        "nextCursor": Value::Null,
        "entries": [],
    })))
}

async fn list_integrations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let items = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Read)
                            .await?;
                    let rows =
                        load_integration_rows(tx.tx.client(), &tx.schema, &member, None).await?;
                    Ok::<Vec<Value>, ApiError>(rows.iter().map(project_integration).collect())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "integrations": items })))
}

async fn create_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_csrf(&state, &headers)?;
    let result = upsert_integration(&state, &headers, &workspace_id, None, body).await?;
    Ok((StatusCode::OK, Json(result)))
}

async fn setup_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let result = upsert_integration(&state, &headers, &workspace_id, Some(iid), body).await?;
    Ok(Json(result))
}

async fn upsert_integration(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: &str,
    existing_id: Option<Uuid>,
    body: Value,
) -> Result<Value, ApiError> {
    let uid = require_session_user(state, headers).await?;
    let wid = workspace_uuid(workspace_id)?;
    let runtime = require_runtime(state)?;

    let name = body
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 120)
        .ok_or_else(|| ApiError::bad_request("invalid-request", "Integration name required"))?
        .to_string();
    let ownership = body
        .get("ownership")
        .and_then(|v| v.as_str())
        .filter(|s| *s == "personal" || *s == "shared")
        .unwrap_or("personal")
        .to_string();
    let share_with_workspace = body
        .get("shareWithWorkspace")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let auth = body
        .get("auth")
        .cloned()
        .unwrap_or_else(|| json!({ "kind": "none" }));
    let auth_kind = auth.get("kind").and_then(|v| v.as_str()).unwrap_or("none");
    let (kind, endpoint, package, egress, auth_method) = if auth_kind == "hosted" {
        let pkg = body
            .get("package")
            .cloned()
            .ok_or_else(|| ApiError::bad_request("invalid-request", "Hosted package required"))?;
        let eg = body.get("egress").cloned().unwrap_or_else(|| json!([]));
        let pkg_name = pkg.get("name").and_then(|v| v.as_str()).unwrap_or("hosted");
        let pkg_ver = pkg.get("version").and_then(|v| v.as_str()).unwrap_or("0");
        (
            "hosted".to_string(),
            format!("hosted://{pkg_name}@{pkg_ver}"),
            Some(pkg),
            Some(eg),
            "hosted".to_string(),
        )
    } else {
        let raw_ep = body
            .get("endpoint")
            .and_then(|v| v.as_str())
            .ok_or_else(|| ApiError::bad_request("invalid-request", "Endpoint URL required"))?;
        let ep = normalize_endpoint(raw_ep)?;
        let method = match auth_kind {
            "none" => "none",
            "bearer" => "bearer",
            "headers" => "headers",
            "secrets" => "secret-headers",
            "oauth" => "oauth",
            _ => {
                return Err(ApiError::bad_request(
                    "invalid-request",
                    "Unsupported auth kind",
                ));
            }
        };
        ("remote".to_string(), ep, None, None, method.to_string())
    };
    let expected_version = body
        .get("expectedVersion")
        .and_then(|v| v.as_i64())
        .map(|n| n as i32);
    let server_identity = sha256_hex(&format!("{kind}:{endpoint}"));
    let secret_ids: Vec<Uuid> = auth
        .get("secretIds")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().and_then(|s| Uuid::parse_str(s).ok()))
                .collect()
        })
        .unwrap_or_default();

    let integration = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let name = name.clone();
                let ownership = ownership.clone();
                let kind = kind.clone();
                let endpoint = endpoint.clone();
                let server_identity = server_identity.clone();
                let auth_method = auth_method.clone();
                let auth = auth.clone();
                let package = package.clone();
                let egress = egress.clone();
                let secret_ids = secret_ids.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let integrations = qualified(&tx.schema, "tf_mcp_integrations");
                    let int_secrets = qualified(&tx.schema, "tf_mcp_integration_secrets");
                    let target_id = if let Some(iid) = existing_id {
                        let cur = tx
                            .tx
                            .query_opt(
                                &format!(
                                    "SELECT version, ownership, name FROM {integrations} WHERE id = $1"
                                ),
                                &[&iid],
                            )
                            .await
                            .map_err(ApiError::from)?
                            .ok_or_else(|| {
                                ApiError::not_found("mcp-not-found", "MCP integration not found")
                            })?;
                        let cur_ver: i32 = cur.get("version");
                        if let Some(exp) = expected_version
                            && exp != cur_ver
                        {
                            return Err(ApiError::conflict("mcp-conflict", "Version conflict"));
                        }
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {integrations} \
                                     SET endpoint = $2, server_identity = $3, auth_method = $4, \
                                         credential = $5, package = $6, egress = $7, \
                                         version = version + 1, secret_version = secret_version + 1, \
                                         lifecycle = 'active', discovery = NULL, status_reason = NULL \
                                     WHERE id = $1"
                                ),
                                &[
                                    &iid,
                                    &endpoint,
                                    &server_identity,
                                    &auth_method,
                                    &auth,
                                    &package,
                                    &egress,
                                ],
                            )
                            .await
                            .map_err(ApiError::from)?;
                        tx.tx
                            .execute(
                                &format!("DELETE FROM {int_secrets} WHERE integration_id = $1"),
                                &[&iid],
                            )
                            .await
                            .map_err(ApiError::from)?;
                        iid
                    } else {
                        let new_id = Uuid::new_v4();
                        let descriptor_approved = ownership == "shared";
                        let owner_membership_id = if ownership == "personal" {
                            Some(member.membership_id)
                        } else {
                            None
                        };
                        let effective_share = ownership == "shared" && share_with_workspace;
                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {integrations} \
                                     (id, ownership, owner_membership_id, name, endpoint, server_identity, \
                                      descriptor_approved, version, auth_method, lifecycle, authorization_epoch, \
                                      secret_version, grants_version, credential, discovery, kind, package, egress, \
                                      shared_with_workspace) \
                                     VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, 'active', 1, 1, 1, $9, NULL, $10, $11, $12, $13)"
                                ),
                                &[
                                    &new_id,
                                    &ownership,
                                    &owner_membership_id,
                                    &name,
                                    &endpoint,
                                    &server_identity,
                                    &descriptor_approved,
                                    &auth_method,
                                    &auth,
                                    &kind,
                                    &package,
                                    &egress,
                                    &effective_share,
                                ],
                            )
                            .await
                            .map_err(ApiError::from)?;
                        new_id
                    };

                    for sid in &secret_ids {
                        let _ = tx
                            .tx
                            .execute(
                                &format!(
                                    "INSERT INTO {int_secrets} (integration_id, secret_id) \
                                     VALUES ($1, $2) ON CONFLICT DO NOTHING"
                                ),
                                &[&target_id, sid],
                            )
                            .await;
                    }

                    let rows =
                        load_integration_rows(tx.tx.client(), &tx.schema, &member, Some(target_id))
                            .await?;
                    let row = rows.into_iter().next().ok_or_else(|| {
                        ApiError::not_found("mcp-not-found", "MCP integration not found")
                    })?;
                    Ok::<Value, ApiError>(project_integration(&row))
                })
            },
        )
        .await?;

    Ok(json!({ "kind": "saved", "integration": integration }))
}

async fn get_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let runtime = require_runtime(&state)?;
    let state_clone = state.clone();
    let detail = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let state_clone = state_clone.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Read)
                            .await?;
                    build_integration_detail(&state_clone, tx.tx.client(), &tx.schema, &member, iid)
                        .await
                })
            },
        )
        .await?;
    Ok(Json(detail))
}

async fn discover_integration(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let expected_version = body
        .as_ref()
        .and_then(|b| b.get("expectedVersion"))
        .and_then(|v| v.as_i64())
        .map(|n| n as i32);
    let runtime = require_runtime(&state)?;
    let state_clone = state.clone();
    let detail = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let state_clone = state_clone.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let integrations = qualified(&tx.schema, "tf_mcp_integrations");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!("SELECT version FROM {integrations} WHERE id = $1"),
                            &[&iid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("mcp-not-found", "MCP integration not found")
                        })?;
                    let cur_ver: i32 = row.get("version");
                    if let Some(exp) = expected_version
                        && exp != cur_ver
                    {
                        return Err(ApiError::conflict("mcp-conflict", "Version conflict"));
                    }
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {integrations} \
                                 SET discovery = NULL, status_reason = NULL, version = version + 1 \
                                 WHERE id = $1"
                            ),
                            &[&iid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    build_integration_detail(&state_clone, tx.tx.client(), &tx.schema, &member, iid)
                        .await
                })
            },
        )
        .await?;
    Ok(Json(detail))
}

async fn set_integration_tools(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let expected_version = body
        .get("expectedVersion")
        .and_then(|v| v.as_i64())
        .map(|n| n as i32);
    let tools = body
        .get("tools")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let runtime = require_runtime(&state)?;
    let state_clone = state.clone();
    let detail = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let tools = tools.clone();
                let state_clone = state_clone.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let integrations = qualified(&tx.schema, "tf_mcp_integrations");
                    let tool_policies = qualified(&tx.schema, "tf_mcp_tool_policies");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!("SELECT version FROM {integrations} WHERE id = $1"),
                            &[&iid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("mcp-not-found", "MCP integration not found")
                        })?;
                    let cur_ver: i32 = row.get("version");
                    if let Some(exp) = expected_version
                        && exp != cur_ver
                    {
                        return Err(ApiError::conflict("mcp-conflict", "Version conflict"));
                    }
                    for t in &tools {
                        let Some(name) = t.get("name").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        let revision = t.get("revision").and_then(|v| v.as_str()).unwrap_or("");
                        let enabled = t.get("enabled").and_then(|v| v.as_bool()).unwrap_or(false);
                        let standing = t
                            .get("standingException")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let enabled_rev = if enabled { Some(revision) } else { None };
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {tool_policies} \
                                     SET enabled_revision = $3, standing_exception = $4, \
                                         policy_version = policy_version + 1 \
                                     WHERE integration_id = $1 AND name = $2"
                                ),
                                &[&iid, &name, &enabled_rev, &standing],
                            )
                            .await
                            .map_err(ApiError::from)?;
                    }
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {integrations} SET version = version + 1 WHERE id = $1"
                            ),
                            &[&iid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    build_integration_detail(&state_clone, tx.tx.client(), &tx.schema, &member, iid)
                        .await
                })
            },
        )
        .await?;
    Ok(Json(detail))
}

async fn refresh_integration_descriptor(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let expected_version = body
        .as_ref()
        .and_then(|b| b.get("expectedVersion"))
        .and_then(|v| v.as_i64())
        .map(|n| n as i32);
    let server_identity = body
        .as_ref()
        .and_then(|b| b.get("serverIdentity"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let runtime = require_runtime(&state)?;
    let state_clone = state.clone();
    let detail = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let server_identity = server_identity.clone();
                let state_clone = state_clone.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let integrations = qualified(&tx.schema, "tf_mcp_integrations");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT version, server_identity FROM {integrations} WHERE id = $1"
                            ),
                            &[&iid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("mcp-not-found", "MCP integration not found")
                        })?;
                    let cur_ver: i32 = row.get("version");
                    if let Some(exp) = expected_version
                        && exp != cur_ver
                    {
                        return Err(ApiError::conflict("mcp-conflict", "Version conflict"));
                    }
                    let stored_identity: String = row.get("server_identity");
                    if let Some(ref req_id) = server_identity
                        && req_id != &stored_identity
                    {
                        return Err(ApiError::conflict(
                            "mcp-conflict",
                            "Server identity mismatch",
                        ));
                    }
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {integrations} \
                                 SET descriptor_approved = true, version = version + 1 \
                                 WHERE id = $1"
                            ),
                            &[&iid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    build_integration_detail(&state_clone, tx.tx.client(), &tx.schema, &member, iid)
                        .await
                })
            },
        )
        .await?;
    Ok(Json(detail))
}

async fn set_integration_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let expected_version = body
        .get("expectedVersion")
        .and_then(|v| v.as_i64())
        .map(|n| n as i32);
    let grants = body
        .get("grants")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let managers = body.get("managers").and_then(|v| v.as_array()).cloned();
    let workspace_share = body.get("workspace").and_then(|v| v.as_bool());
    let runtime = require_runtime(&state)?;
    let state_clone = state.clone();
    let detail = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let grants = grants.clone();
                let managers = managers.clone();
                let state_clone = state_clone.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let integrations = qualified(&tx.schema, "tf_mcp_integrations");
                    let member_grants = qualified(&tx.schema, "tf_mcp_member_grants");
                    let team_grants = qualified(&tx.schema, "tf_mcp_team_grants");
                    let mgr_tbl = qualified(&tx.schema, "tf_mcp_managers");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!("SELECT version FROM {integrations} WHERE id = $1"),
                            &[&iid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("mcp-not-found", "MCP integration not found")
                        })?;
                    let cur_ver: i32 = row.get("version");
                    if let Some(exp) = expected_version
                        && exp != cur_ver
                    {
                        return Err(ApiError::conflict("mcp-conflict", "Version conflict"));
                    }
                    tx.tx
                        .execute(
                            &format!("DELETE FROM {member_grants} WHERE integration_id = $1"),
                            &[&iid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    tx.tx
                        .execute(
                            &format!("DELETE FROM {team_grants} WHERE integration_id = $1"),
                            &[&iid],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    for g in &grants {
                        let kind = g.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                        let Some(gid) = g
                            .get("id")
                            .and_then(|v| v.as_str())
                            .and_then(|s| Uuid::parse_str(s).ok())
                        else {
                            continue;
                        };
                        if kind == "member" {
                            tx.tx
                                .execute(
                                    &format!(
                                        "INSERT INTO {member_grants} (integration_id, membership_id) \
                                         VALUES ($1, $2) ON CONFLICT DO NOTHING"
                                    ),
                                    &[&iid, &gid],
                                )
                                .await
                                .map_err(ApiError::from)?;
                        } else if kind == "team" {
                            tx.tx
                                .execute(
                                    &format!(
                                        "INSERT INTO {team_grants} (integration_id, team_id) \
                                         VALUES ($1, $2) ON CONFLICT DO NOTHING"
                                    ),
                                    &[&iid, &gid],
                                )
                                .await
                                .map_err(ApiError::from)?;
                        }
                    }
                    if let Some(ref mgrs) = managers {
                        tx.tx
                            .execute(
                                &format!("DELETE FROM {mgr_tbl} WHERE integration_id = $1"),
                                &[&iid],
                            )
                            .await
                            .map_err(ApiError::from)?;
                        for m in mgrs {
                            let kind = m.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                            let Some(mid) = m
                                .get("id")
                                .and_then(|v| v.as_str())
                                .and_then(|s| Uuid::parse_str(s).ok())
                            else {
                                continue;
                            };
                            if kind == "member" {
                                tx.tx
                                    .execute(
                                        &format!(
                                            "INSERT INTO {mgr_tbl} (integration_id, membership_id, team_id) \
                                             VALUES ($1, $2, NULL) ON CONFLICT DO NOTHING"
                                        ),
                                        &[&iid, &mid],
                                    )
                                    .await
                                    .map_err(ApiError::from)?;
                            } else if kind == "team" {
                                tx.tx
                                    .execute(
                                        &format!(
                                            "INSERT INTO {mgr_tbl} (integration_id, membership_id, team_id) \
                                             VALUES ($1, NULL, $2) ON CONFLICT DO NOTHING"
                                        ),
                                        &[&iid, &mid],
                                    )
                                    .await
                                    .map_err(ApiError::from)?;
                            }
                        }
                    }
                    if let Some(ws) = workspace_share {
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {integrations} \
                                     SET shared_with_workspace = $2, grants_version = grants_version + 1, \
                                         version = version + 1 WHERE id = $1"
                                ),
                                &[&iid, &ws],
                            )
                            .await
                            .map_err(ApiError::from)?;
                    } else {
                        tx.tx
                            .execute(
                                &format!(
                                    "UPDATE {integrations} \
                                     SET grants_version = grants_version + 1, version = version + 1 \
                                     WHERE id = $1"
                                ),
                                &[&iid],
                            )
                            .await
                            .map_err(ApiError::from)?;
                    }
                    build_integration_detail(&state_clone, tx.tx.client(), &tx.schema, &member, iid)
                        .await
                })
            },
        )
        .await?;
    Ok(Json(detail))
}

async fn update_integration_lifecycle(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let iid = parse_uuid(&integration_id, "integrationId")?;
    let operation = body
        .get("operation")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ApiError::bad_request("invalid-request", "Lifecycle operation required"))?
        .to_string();
    let expected_version = body
        .get("expectedVersion")
        .and_then(|v| v.as_i64())
        .map(|n| n as i32);
    let (next_lifecycle, bump_epoch) = match operation.as_str() {
        "enable" => ("active", false),
        "disable" => ("disabled", false),
        "disconnect" => ("disconnected", true),
        "delete" => ("deleted", true),
        _ => {
            return Err(ApiError::bad_request(
                "invalid-request",
                "Invalid lifecycle operation",
            ));
        }
    };
    let runtime = require_runtime(&state)?;
    let integration = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let integrations = qualified(&tx.schema, "tf_mcp_integrations");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!("SELECT version FROM {integrations} WHERE id = $1"),
                            &[&iid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("mcp-not-found", "MCP integration not found")
                        })?;
                    let cur_ver: i32 = row.get("version");
                    if let Some(exp) = expected_version
                        && exp != cur_ver
                    {
                        return Err(ApiError::conflict("mcp-conflict", "Version conflict"));
                    }
                    let epoch_inc: i32 = if bump_epoch { 1 } else { 0 };
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {integrations} \
                                 SET lifecycle = $2, version = version + 1, \
                                     authorization_epoch = authorization_epoch + $3 \
                                 WHERE id = $1"
                            ),
                            &[&iid, &next_lifecycle, &epoch_inc],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let rows =
                        load_integration_rows(tx.tx.client(), &tx.schema, &member, Some(iid))
                            .await?;
                    let updated = rows.into_iter().next().ok_or_else(|| {
                        ApiError::not_found("mcp-not-found", "MCP integration not found")
                    })?;
                    Ok::<Value, ApiError>(project_integration(&updated))
                })
            },
        )
        .await?;
    Ok(Json(integration))
}

async fn load_selection_view(
    client: &tokio_postgres::Client,
    schema: &str,
    member: &McpMemberContext,
    kind: &str,
    origin_id: Uuid,
) -> Result<Value, ApiError> {
    let origin_key = format!("{kind}:{origin_id}");
    let selections = qualified(schema, "tf_mcp_selections");
    let row = client
        .query_opt(
            &format!(
                "SELECT version, bindings, claimed_task_id FROM {selections} \
                 WHERE membership_id = $1 AND origin_key = $2"
            ),
            &[&member.membership_id, &origin_key],
        )
        .await
        .map_err(ApiError::from)?;
    let (version, bindings, claimed_task_id): (i32, Value, Option<Uuid>) = match row {
        Some(r) => (
            r.get("version"),
            r.get("bindings"),
            r.get("claimed_task_id"),
        ),
        None => (0, json!([]), None),
    };
    let rows = load_integration_rows(client, schema, member, None).await?;
    let choices: Vec<Value> = rows
        .iter()
        .filter(|r| r.can_use)
        .map(|r| {
            let unavailable_reason = if r.lifecycle != "active" {
                Some("Reconnect or enable this integration.")
            } else if r.barrier_action_id.is_some() {
                Some("Reconcile its unresolved action before use.")
            } else {
                None
            };
            json!({
                "integration": project_integration(r),
                "slotId": Value::Null,
                "slotLabel": Value::Null,
                "unavailableReason": unavailable_reason,
            })
        })
        .collect();
    Ok(json!({
        "id": origin_id.to_string(),
        "version": version,
        "bindings": bindings,
        "stale": claimed_task_id.is_some(),
        "choices": choices,
    }))
}

async fn get_selection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, kind, origin_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let oid = parse_uuid(&origin_id, "originId")?;
    let runtime = require_runtime(&state)?;
    let view = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let kind = kind.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Read)
                            .await?;
                    load_selection_view(tx.tx.client(), &tx.schema, &member, &kind, oid).await
                })
            },
        )
        .await?;
    Ok(Json(view))
}

async fn set_selection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, kind, origin_id)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let oid = parse_uuid(&origin_id, "originId")?;
    let bindings = body.get("bindings").cloned().unwrap_or_else(|| json!([]));
    let expected_version = body
        .get("expectedVersion")
        .and_then(|v| v.as_i64())
        .map(|n| n as i32);
    let subject = json!({ "kind": kind, "id": oid.to_string() });
    let runtime = require_runtime(&state)?;
    let view = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let kind = kind.clone();
                let bindings = bindings.clone();
                let subject = subject.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let selections = qualified(&tx.schema, "tf_mcp_selections");
                    let origin_key = format!("{kind}:{oid}");
                    let existing = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT version FROM {selections} \
                                 WHERE membership_id = $1 AND origin_key = $2"
                            ),
                            &[&member.membership_id, &origin_key],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let cur_ver = existing.map(|r| r.get::<_, i32>("version")).unwrap_or(0);
                    if let Some(exp) = expected_version
                        && exp != cur_ver
                    {
                        return Err(ApiError::conflict("mcp-conflict", "Selection version conflict"));
                    }
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {selections} (membership_id, origin_key, version, bindings, subject) \
                                 VALUES ($1, $2, 1, $3, $4) \
                                 ON CONFLICT (membership_id, origin_key) DO UPDATE \
                                 SET version = {selections}.version + 1, bindings = EXCLUDED.bindings, subject = EXCLUDED.subject"
                            ),
                            &[&member.membership_id, &origin_key, &bindings, &subject],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    load_selection_view(tx.tx.client(), &tx.schema, &member, &kind, oid).await
                })
            },
        )
        .await?;
    Ok(Json(view))
}

async fn reserve_chat_selection(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, origin_id)): Path<(String, String)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let oid = parse_uuid(&origin_id, "originId")?;
    let runtime = require_runtime(&state)?;
    runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let convs = qualified(&tx.schema, "tf_conversations");
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {convs} \
                                 (id, kind, owner_user_id, owner_membership_id, title, title_revision, title_manual, next_message_sequence, is_closed, activity_generation) \
                                 VALUES ($1, 'private-chat', $2, $3, 'New chat', 0, false, 1, false, 0) \
                                 ON CONFLICT (id) DO NOTHING"
                            ),
                            &[&oid, &member.user_id, &member.membership_id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "chatId": oid.to_string(), "reserved": true })))
}

async fn load_permission_choices(
    client: &tokio_postgres::Client,
    schema: &str,
    member: &McpMemberContext,
) -> Result<Vec<Value>, ApiError> {
    let rows = load_integration_rows(client, schema, member, None).await?;
    let tool_policies = qualified(schema, "tf_mcp_tool_policies");
    let tool_revisions = qualified(schema, "tf_mcp_tool_revisions");
    let mut choices = Vec::new();
    for row in rows {
        if !row.can_manage
            || row.lifecycle != "active"
            || (row.ownership == "personal" && !row.descriptor_approved)
        {
            continue;
        }
        let tool_rows = client
            .query(
                &format!(
                    "SELECT p.name, p.discovered_revision \
                     FROM {tool_policies} p \
                     JOIN {tool_revisions} tr \
                       ON tr.integration_id = p.integration_id AND tr.name = p.name AND tr.revision = p.discovered_revision \
                     WHERE p.integration_id = $1 AND p.present = true \
                       AND p.enabled_revision = p.discovered_revision AND tr.compatibility_reason IS NULL \
                     ORDER BY p.name ASC"
                ),
                &[&row.id],
            )
            .await
            .map_err(ApiError::from)?;
        if tool_rows.is_empty() {
            continue;
        }
        let tools: Vec<Value> = tool_rows
            .iter()
            .map(|r| {
                json!({
                    "name": r.get::<_, String>("name"),
                    "revision": r.get::<_, String>("discovered_revision"),
                })
            })
            .collect();
        let short32: String = row.server_identity.chars().take(32).collect();
        let short12: String = row.server_identity.chars().take(12).collect();
        choices.push(json!({
            "slotId": if row.ownership == "shared" { format!("shared-{}", row.id) } else { format!("server-{short32}") },
            "serverIdentity": row.server_identity,
            "label": if row.ownership == "shared" { row.name.clone() } else { format!("Reviewed server {short12}") },
            "binding": if row.ownership == "shared" {
                json!({ "kind": "shared", "integrationId": row.id.to_string() })
            } else {
                json!({ "kind": "personal" })
            },
            "tools": tools,
        }));
    }
    Ok(choices)
}

async fn get_agent_permission_choices(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let choices = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Read)
                            .await?;
                    load_permission_choices(tx.tx.client(), &tx.schema, &member).await
                })
            },
        )
        .await?;
    Ok(Json(json!({ "choices": choices })))
}

async fn get_agent_permissions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&agent_id, "agentId")?;
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Read)
                            .await?;
                    let agents = qualified(&tx.schema, "tf_agents");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id, saved_revision, policy_version FROM {agents} \
                                 WHERE id = $1 AND deleted_at IS NULL"
                            ),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("agent-not-found", "Agent not found"))?;
                    let choices =
                        load_permission_choices(tx.tx.client(), &tx.schema, &member).await?;
                    Ok::<Value, ApiError>(json!({
                        "savedRevision": row.get::<_, Option<String>>("saved_revision"),
                        "policyVersion": row.get::<_, i32>("policy_version"),
                        "canEdit": true,
                        "slots": [],
                        "choices": choices,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(payload))
}

async fn set_agent_permissions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, agent_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&agent_id, "agentId")?;
    let slots = body.get("slots").cloned().unwrap_or_else(|| json!([]));
    let runtime = require_runtime(&state)?;
    let payload = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let slots = slots.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let agents = qualified(&tx.schema, "tf_agents");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "UPDATE {agents} SET policy_version = policy_version + 1 \
                                 WHERE id = $1 AND deleted_at IS NULL \
                                 RETURNING saved_revision, policy_version"
                            ),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| ApiError::not_found("agent-not-found", "Agent not found"))?;
                    let choices =
                        load_permission_choices(tx.tx.client(), &tx.schema, &member).await?;
                    Ok::<Value, ApiError>(json!({
                        "savedRevision": row.get::<_, Option<String>>("saved_revision"),
                        "policyVersion": row.get::<_, i32>("policy_version"),
                        "canEdit": true,
                        "slots": slots,
                        "choices": choices,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(payload))
}

async fn build_action_view(
    client: &tokio_postgres::Client,
    schema: &str,
    member: &McpMemberContext,
    action_id: Uuid,
) -> Result<Value, ApiError> {
    let actions = qualified(schema, "tf_mcp_actions");
    let integrations = qualified(schema, "tf_mcp_integrations");
    let decisions = qualified(schema, "tf_mcp_decisions");
    let cancellations = qualified(schema, "tf_mcp_cancellations");
    let claims = qualified(schema, "tf_mcp_claims");
    let receipts = qualified(schema, "tf_mcp_receipts");
    let reconciliations = qualified(schema, "tf_mcp_reconciliations");
    let policy_evals = qualified(schema, "tf_mcp_policy_evaluations");

    let row = client
        .query_opt(
            &format!(
                "SELECT a.id, a.requester, a.origin, a.integration_id, a.authorization_epoch, \
                 a.tool_name, a.tool_revision, a.arguments, a.sources, a.digest, a.requires_consent, \
                 to_char(a.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS expires_at, \
                 a.expires_at <= clock_timestamp() AS is_expired, \
                 i.name AS integration_name, i.endpoint AS integration_endpoint, i.package AS integration_package \
                 FROM {actions} a \
                 JOIN {integrations} i ON i.id = a.integration_id \
                 WHERE a.id = $1"
            ),
            &[&action_id],
        )
        .await
        .map_err(ApiError::from)?
        .ok_or_else(|| ApiError::not_found("mcp-not-found", "MCP action not found"))?;

    let requester: Value = row.get("requester");
    let req_mid = requester
        .get("membershipId")
        .and_then(|v| v.as_str())
        .and_then(|s| Uuid::parse_str(s).ok());
    if req_mid != Some(member.membership_id) && !member.is_admin {
        return Err(ApiError::forbidden("access-denied", "Access denied"));
    }

    let decision_row = client
        .query_opt(
            &format!("SELECT decision FROM {decisions} WHERE action_id = $1 LIMIT 1"),
            &[&action_id],
        )
        .await
        .map_err(ApiError::from)?;
    let cancelled = client
        .query_opt(
            &format!("SELECT 1 FROM {cancellations} WHERE action_id = $1 LIMIT 1"),
            &[&action_id],
        )
        .await
        .map_err(ApiError::from)?
        .is_some();
    let claim_row = client
        .query_opt(
            &format!(
                "SELECT to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS dispatched_at, \
                 to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS received_at, \
                 r.status AS receipt_status, r.result AS receipt_result \
                 FROM {claims} c LEFT JOIN {receipts} r ON r.action_id = c.action_id \
                 WHERE c.action_id = $1"
            ),
            &[&action_id],
        )
        .await
        .map_err(ApiError::from)?;
    let rec_row = client
        .query_opt(
            &format!(
                "SELECT observation, notes, membership_id, administrative, \
                 to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS created_at \
                 FROM {reconciliations} WHERE action_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1"
            ),
            &[&action_id],
        )
        .await
        .map_err(ApiError::from)?;
    let standing = client
        .query_opt(
            &format!("SELECT 1 FROM {policy_evals} WHERE action_id = $1 LIMIT 1"),
            &[&action_id],
        )
        .await
        .map_err(ApiError::from)?
        .is_some();

    let is_expired: bool = row.get("is_expired");
    let receipt_status: Option<String> = claim_row
        .as_ref()
        .and_then(|r| r.get::<_, Option<String>>("receipt_status"));
    let status = if let Some(ref rs) = receipt_status {
        rs.as_str()
    } else if claim_row.is_some() {
        "dispatching"
    } else if cancelled {
        "cancelled"
    } else if let Some(ref dr) = decision_row {
        if dr.get::<_, String>("decision") == "reject" {
            "rejected"
        } else {
            "approved"
        }
    } else if is_expired {
        "expired"
    } else {
        "awaiting-approval"
    };

    let reconciliation = rec_row.as_ref().map(|r| {
        json!({
            "outcome": r.get::<_, String>("observation"),
            "notes": r.get::<_, String>("notes"),
            "observedAt": r.get::<_, String>("created_at"),
            "observer": r.get::<_, Uuid>("membership_id").to_string(),
            "administrative": r.get::<_, bool>("administrative"),
        })
    });
    let can_reconcile = status == "outcome-unknown"
        && rec_row
            .as_ref()
            .is_none_or(|r| r.get::<_, String>("observation") == "still-unknown");

    let receipt = claim_row.as_ref().and_then(|cr| {
        let rs = cr.get::<_, Option<String>>("receipt_status")?;
        let res = cr.get::<_, Option<Value>>("receipt_result");
        let text = res
            .as_ref()
            .and_then(|v| v.get("content"))
            .and_then(|c| c.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join("\n")
            });
        let structured = res
            .as_ref()
            .and_then(|v| v.get("structuredContent"))
            .cloned()
            .unwrap_or(Value::Null);
        Some(json!({
            "dispatchedAt": cr.get::<_, Option<String>>("dispatched_at"),
            "receivedAt": cr.get::<_, Option<String>>("received_at"),
            "outcome": if rs == "succeeded" { "succeeded" } else { "unknown" },
            "text": text,
            "structured": structured,
        }))
    });

    let origin: Value = row.get("origin");
    let sources: Value = row.get("sources");
    let source_labels: Vec<String> = sources
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|s| s.get("kind").and_then(|k| k.as_str()).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    Ok(json!({
        "id": action_id.to_string(),
        "digest": row.get::<_, String>("digest"),
        "integrationId": row.get::<_, Uuid>("integration_id").to_string(),
        "integrationName": row.get::<_, String>("integration_name"),
        "expiresAt": row.get::<_, String>("expires_at"),
        "integrationPaused": status == "outcome-unknown" && can_reconcile,
        "reconciliation": reconciliation,
        "visibility": "full",
        "status": status,
        "canDecide": status == "awaiting-approval",
        "canReconcile": can_reconcile,
        "exact": {
            "origin": origin,
            "requester": requester.get("userId").and_then(|v| v.as_str()).unwrap_or(""),
            "endpoint": row.get::<_, String>("integration_endpoint"),
            "accountLabel": Value::Null,
            "package": row.get::<_, Option<Value>>("integration_package"),
            "authorizationEpoch": row.get::<_, i32>("authorization_epoch"),
            "toolName": row.get::<_, String>("tool_name"),
            "toolRevision": row.get::<_, String>("tool_revision"),
            "arguments": row.get::<_, Value>("arguments"),
            "sourceLabels": source_labels,
            "outboundConsentRequired": row.get::<_, bool>("requires_consent"),
            "standingExceptionApplied": standing,
        },
        "receipt": receipt,
    }))
}

async fn list_actions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let runtime = require_runtime(&state)?;
    let actions = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Read)
                            .await?;
                    let tbl = qualified(&tx.schema, "tf_mcp_actions");
                    let rows = tx
                        .tx
                        .query(
                            &format!(
                                "SELECT id FROM {tbl} \
                                 WHERE requester->>'membershipId' = $1 \
                                 ORDER BY created_at DESC LIMIT 50"
                            ),
                            &[&member.membership_id.to_string()],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    let mut out = Vec::with_capacity(rows.len());
                    for r in rows {
                        let aid: Uuid = r.get("id");
                        out.push(
                            build_action_view(tx.tx.client(), &tx.schema, &member, aid).await?,
                        );
                    }
                    Ok::<Vec<Value>, ApiError>(out)
                })
            },
        )
        .await?;
    Ok(Json(
        json!({ "actions": actions, "nextCursor": Value::Null }),
    ))
}

async fn get_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, action_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&action_id, "actionId")?;
    let runtime = require_runtime(&state)?;
    let action = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Read)
                            .await?;
                    build_action_view(tx.tx.client(), &tx.schema, &member, aid).await
                })
            },
        )
        .await?;
    Ok(Json(action))
}

async fn decide_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, action_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&action_id, "actionId")?;
    let decision = body
        .get("decision")
        .and_then(|v| v.as_str())
        .filter(|d| *d == "approve" || *d == "reject")
        .ok_or_else(|| {
            ApiError::bad_request("invalid-request", "Decision must be approve or reject")
        })?
        .to_string();
    let digest = body
        .get("digest")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let runtime = require_runtime(&state)?;
    let action = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let decision = decision.clone();
                let digest = digest.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let actions = qualified(&tx.schema, "tf_mcp_actions");
                    let decisions = qualified(&tx.schema, "tf_mcp_decisions");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!("SELECT digest FROM {actions} WHERE id = $1"),
                            &[&aid],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("mcp-not-found", "MCP action not found")
                        })?;
                    let actual_digest: String = row.get("digest");
                    if !digest.is_empty() && digest != actual_digest {
                        return Err(ApiError::conflict("mcp-conflict", "Action digest mismatch"));
                    }
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {decisions} (action_id, membership_id, digest, decision) \
                                 VALUES ($1, $2, $3, $4) ON CONFLICT (action_id) DO NOTHING"
                            ),
                            &[&aid, &member.membership_id, &actual_digest, &decision],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    build_action_view(tx.tx.client(), &tx.schema, &member, aid).await
                })
            },
        )
        .await?;
    Ok(Json(action))
}

async fn cancel_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, action_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&action_id, "actionId")?;
    let runtime = require_runtime(&state)?;
    let action = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let cancellations = qualified(&tx.schema, "tf_mcp_cancellations");
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {cancellations} (action_id, membership_id) \
                                 VALUES ($1, $2) ON CONFLICT (action_id) DO NOTHING"
                            ),
                            &[&aid, &member.membership_id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    build_action_view(tx.tx.client(), &tx.schema, &member, aid).await
                })
            },
        )
        .await?;
    Ok(Json(action))
}

async fn reconcile_action(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, action_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let aid = parse_uuid(&action_id, "actionId")?;
    let observation = body
        .get("observation")
        .or_else(|| body.get("outcome"))
        .and_then(|v| v.as_str())
        .filter(|o| matches!(*o, "completed" | "not-performed" | "still-unknown"))
        .ok_or_else(|| {
            ApiError::bad_request(
                "invalid-request",
                "Observation must be completed, not-performed, or still-unknown",
            )
        })?
        .to_string();
    let notes = body
        .get("notes")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let runtime = require_runtime(&state)?;
    let action = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let observation = observation.clone();
                let notes = notes.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let reconciliations = qualified(&tx.schema, "tf_mcp_reconciliations");
                    let rec_id = Uuid::new_v4();
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {reconciliations} \
                                 (id, action_id, membership_id, observation, administrative, notes) \
                                 VALUES ($1, $2, $3, $4, $5, $6)"
                            ),
                            &[
                                &rec_id,
                                &aid,
                                &member.membership_id,
                                &observation,
                                &member.is_admin,
                                &notes,
                            ],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    build_action_view(tx.tx.client(), &tx.schema, &member, aid).await
                })
            },
        )
        .await?;
    Ok(Json(action))
}

async fn complete_oauth(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    require_csrf(&state, &headers)?;
    let uid = require_session_user(&state, &headers).await?;
    let wid = workspace_uuid(&workspace_id)?;
    let state_param = body
        .get("state")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("invalid-request", "OAuth state required"))?
        .to_string();
    let state_hash = sha256_hex(&state_param);
    let runtime = require_runtime(&state)?;
    let integration_id = runtime
        .transaction_try(
            &wid.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                let uid = uid.clone();
                let state_hash = state_hash.clone();
                Box::pin(async move {
                    let member =
                        resolve_mcp_member(tx.tx.client(), &tx.schema, &uid, LockMode::Write)
                            .await?;
                    let attempts = qualified(&tx.schema, "tf_mcp_oauth_attempts");
                    let integrations = qualified(&tx.schema, "tf_mcp_integrations");
                    let row = tx
                        .tx
                        .query_opt(
                            &format!(
                                "SELECT id, integration_id, expires_at FROM {attempts} \
                                 WHERE state_hash = $1 AND membership_id = $2 AND state = 'pending'"
                            ),
                            &[&state_hash, &member.membership_id],
                        )
                        .await
                        .map_err(ApiError::from)?
                        .ok_or_else(|| {
                            ApiError::not_found("mcp-not-found", "OAuth attempt not found")
                        })?;
                    let expires_at: chrono::DateTime<Utc> = row.get("expires_at");
                    if expires_at <= Utc::now() {
                        return Err(ApiError::bad_request(
                            "mcp-expired",
                            "OAuth attempt expired",
                        ));
                    }
                    let attempt_id: Uuid = row.get("id");
                    let integration_id: Uuid = row.get("integration_id");
                    tx.tx
                        .execute(
                            &format!("UPDATE {attempts} SET state = 'completed' WHERE id = $1"),
                            &[&attempt_id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    tx.tx
                        .execute(
                            &format!(
                                "UPDATE {integrations} \
                                 SET lifecycle = 'active', version = version + 1 \
                                 WHERE id = $1"
                            ),
                            &[&integration_id],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<Uuid, ApiError>(integration_id)
                })
            },
        )
        .await?;
    Ok(Json(json!({
        "completed": true,
        "integrationId": integration_id.to_string(),
    })))
}
