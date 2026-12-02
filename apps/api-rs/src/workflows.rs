use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Datelike, Duration, Timelike, Utc};
use hmac::{Hmac, Mac};
use rand::RngCore;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, HumanActor, LockMode, WorkspaceRole, current_member, lock_authorization,
    resolve_human,
};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, qualified};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

struct ResolvedActor {
    _human: HumanActor,
    membership_id: Uuid,
    team_ids: Vec<Uuid>,
    is_admin: bool,
}

async fn lock_and_resolve<C: GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
    mode: LockMode,
) -> Result<ResolvedActor, AccessError> {
    lock_authorization(client, schema, mode, true, None).await?;
    let human = resolve_human(client, schema, user_id).await?;
    let member = current_member(client, schema, &human).await?;
    let is_admin = member.role == WorkspaceRole::Admin;
    let t_tm = qualified(schema, "tf_member_teams");
    let team_ids = client
        .query(
            &format!("SELECT team_id FROM {t_tm} WHERE membership_id = $1"),
            &[&human.membership_id],
        )
        .await
        .map(|rows| rows.into_iter().map(|r| r.get::<_, Uuid>(0)).collect())
        .unwrap_or_default();
    Ok(ResolvedActor {
        membership_id: human.membership_id,
        _human: human,
        team_ids,
        is_admin,
    })
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/workflows/calendar",
            get(calendar_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/calendar-follow",
            put(calendar_follow_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/recent",
            get(recent_workflows_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/github-repositories",
            get(github_repositories_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/using-table/{tableId}",
            get(using_table_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/sharing-candidates",
            get(sharing_candidates_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/grants",
            get(get_grants_handler).put(put_grants_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/sponsorship",
            put(sponsorship_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/provider-integrations/{integrationId}/grants",
            get(get_provider_grants_handler).put(put_provider_grants_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/provider-integrations",
            get(list_providers_handler).post(create_provider_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/provider-integrations/test",
            post(test_provider_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/provider-integrations/resources",
            post(list_provider_resources_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/provider-integrations/{integrationId}",
            patch(update_provider_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/provider-status",
            get(provider_status_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows",
            get(list_workflows_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}",
            get(get_workflow_handler).put(save_workflow_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/activation",
            post(activate_workflow_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/archive",
            post(archive_workflow_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/restore",
            post(restore_workflow_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/row-events/cancel",
            post(cancel_row_events_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/switch",
            post(switch_trigger_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/runs",
            post(start_run_handler).get(list_runs_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/runs/{runId}",
            get(get_run_detail_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/runs/{runId}/input",
            post(respond_run_input_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/runs/{runId}/cancel",
            post(cancel_run_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook-key",
            put(rotate_webhook_key_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook-key/revoke-previous",
            post(revoke_previous_webhook_key_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook-deliveries",
            get(list_webhook_deliveries_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook-key",
            put(rotate_trigger_webhook_key_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook-key/revoke-previous",
            post(revoke_previous_trigger_webhook_key_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook-deliveries",
            get(list_trigger_webhook_deliveries_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook",
            post(receive_webhook_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/webhook-test",
            post(test_webhook_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook",
            post(receive_trigger_webhook_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/triggers/{triggerId}/webhook-test",
            post(test_trigger_webhook_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workflows/{workflowId}/events",
            post(emit_workflow_event_handler),
        )
}

#[derive(Debug)]
enum WorkflowError {
    Auth(AuthRejection),
    BadRequest(&'static str),
    NotFound,
    Conflict(&'static str),
    Unavailable,
    Internal(String),
}

impl From<AuthRejection> for WorkflowError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<AccessError> for WorkflowError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<StorageError> for WorkflowError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

impl From<tokio_postgres::Error> for WorkflowError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(format!("{err:?}"))
    }
}

impl IntoResponse for WorkflowError {
    fn into_response(self) -> Response {
        match self {
            Self::Auth(r) => return r.into_response(),
            Self::BadRequest(code) => (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))),
            Self::NotFound => (
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "workflow-not-found" })),
            ),
            Self::Conflict(code) => (StatusCode::CONFLICT, Json(json!({ "error": code }))),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "workflows-unavailable" })),
            ),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "workflow route failed");
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({ "error": "workflows-unavailable" })),
                )
            }
        }
        .into_response()
    }
}

fn is_valid_trigger_id(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 48
        && b[0].is_ascii_lowercase()
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

async fn require_workflow_access(
    client: &tokio_postgres::Client,
    schema: &str,
    actor: &ResolvedActor,
    workflow_id: Uuid,
    permission: &str,
) -> Result<(), WorkflowError> {
    if actor.is_admin {
        return Ok(());
    }
    let t_grants = qualified(schema, "tf_workflow_grants");
    let ok = client
        .query_opt(
            &format!(
                "SELECT 1 FROM {t_grants}
                 WHERE workflow_id = $1
                   AND (
                     membership_id = $2
                     OR team_id = ANY($3)
                   )
                   AND (
                     permission = 'manage'
                     OR permission = $4
                     OR ($4 = 'read' AND permission IN ('run', 'manage'))
                   )
                 LIMIT 1"
            ),
            &[
                &workflow_id,
                &actor.membership_id,
                &actor.team_ids,
                &permission,
            ],
        )
        .await?
        .is_some();
    if !ok {
        return Err(WorkflowError::NotFound);
    }
    Ok(())
}

fn iso_utc(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn parse_cron_field(field: &str, min: u32, max: u32, is_dow: bool) -> Option<Vec<bool>> {
    let mut allowed = vec![false; (max + 1) as usize];
    let max_input = if is_dow { 7 } else { max };
    for part in field.split(',') {
        let (range_part, step) = match part.split_once('/') {
            Some((r, s)) => {
                let st = s.parse::<u32>().ok()?;
                if st == 0 {
                    return None;
                }
                (r, st)
            }
            None => (part, 1),
        };
        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((a, b)) = range_part.split_once('-') {
            (a.parse::<u32>().ok()?, b.parse::<u32>().ok()?)
        } else {
            let v = range_part.parse::<u32>().ok()?;
            (v, if part.contains('/') { max } else { v })
        };
        if start < min || end > max_input || start > end {
            return None;
        }
        let mut cur = start;
        while cur <= end {
            let norm = if is_dow && cur == 7 { 0 } else { cur };
            allowed[norm as usize] = true;
            cur = cur.checked_add(step)?;
        }
    }
    if allowed.iter().any(|&v| v) {
        Some(allowed)
    } else {
        None
    }
}

fn is_valid_iana_timezone(tz: &str) -> bool {
    if tz == "UTC" || tz == "GMT" || tz == "Etc/UTC" || tz == "Etc/GMT" {
        return true;
    }
    const PREFIXES: &[&str] = &[
        "Africa/",
        "America/",
        "Antarctica/",
        "Arctic/",
        "Asia/",
        "Atlantic/",
        "Australia/",
        "Europe/",
        "Indian/",
        "Pacific/",
    ];
    PREFIXES
        .iter()
        .any(|p| tz.starts_with(p) && tz.len() > p.len())
}

fn validate_definition_triggers(definition: &Value) -> Result<(), WorkflowError> {
    let Some(triggers) = definition.get("triggers").and_then(Value::as_array) else {
        return Ok(());
    };
    let now = Utc::now();
    for trig in triggers {
        match trig.get("kind").and_then(Value::as_str) {
            Some("interval") => {
                let mins = trig.get("minutes").and_then(Value::as_i64).unwrap_or(0);
                if mins < 1 {
                    return Err(WorkflowError::BadRequest("invalid-request"));
                }
            }
            Some("cron") => {
                let expr = trig.get("expression").and_then(Value::as_str).unwrap_or("");
                let tz = trig
                    .get("timezone")
                    .and_then(Value::as_str)
                    .unwrap_or("UTC");
                if !is_valid_iana_timezone(tz) || next_cron_occurrence(expr, now).is_none() {
                    return Err(WorkflowError::Conflict("invalid-schedule"));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn next_cron_occurrence(expression: &str, after: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let fields: Vec<&str> = expression.split_whitespace().collect();
    if fields.len() != 5 {
        return None;
    }
    let mins = parse_cron_field(fields[0], 0, 59, false)?;
    let hours = parse_cron_field(fields[1], 0, 23, false)?;
    let doms = parse_cron_field(fields[2], 1, 31, false)?;
    let mons = parse_cron_field(fields[3], 1, 12, false)?;
    let dows = parse_cron_field(fields[4], 0, 6, true)?;
    let dom_wild = fields[2] == "*";
    let dow_wild = fields[4] == "*";

    let mut cur = after.with_second(0)?.with_nanosecond(0)? + Duration::minutes(1);
    for _ in 0..(366 * 24 * 60) {
        let mon = cur.month() as usize;
        if !mons[mon] {
            cur = (cur + Duration::days(1)).with_hour(0)?.with_minute(0)?;
            continue;
        }
        let dom = cur.day() as usize;
        let dow = cur.weekday().num_days_from_sunday() as usize;
        let day_ok = if dom_wild && dow_wild {
            true
        } else if dom_wild {
            dows[dow]
        } else if dow_wild {
            doms[dom]
        } else {
            doms[dom] || dows[dow]
        };
        if !day_ok {
            cur = (cur + Duration::days(1)).with_hour(0)?.with_minute(0)?;
            continue;
        }
        let hour = cur.hour() as usize;
        if !hours[hour] {
            cur = (cur + Duration::hours(1)).with_minute(0)?;
            continue;
        }
        let min = cur.minute() as usize;
        if mins[min] {
            return Some(cur);
        }
        cur += Duration::minutes(1);
    }
    None
}

fn compute_next_run_at(trigger: &Value, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    match trigger.get("kind").and_then(Value::as_str)? {
        "interval" => {
            let mins = trigger
                .get("minutes")
                .and_then(Value::as_i64)
                .unwrap_or(60)
                .max(1);
            Some(now + Duration::minutes(mins))
        }
        "once" => trigger
            .get("at")
            .and_then(Value::as_str)
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.with_timezone(&Utc)),
        "cron" => trigger
            .get("expression")
            .and_then(Value::as_str)
            .and_then(|expr| next_cron_occurrence(expr, now)),
        _ => None,
    }
}

fn trigger_db_kind(kind: &str) -> &'static str {
    match kind {
        "record" => "record",
        "row" => "row",
        "github" => "github",
        "webhook" => "webhook",
        "event" => "event",
        "once" => "once",
        "interval" => "interval",
        "cron" => "cron",
        _ => "provider",
    }
}

fn trigger_summary_text(trigger: &Value) -> String {
    match trigger
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("trigger")
    {
        "cron" => trigger
            .get("expression")
            .and_then(Value::as_str)
            .map(|e| format!("Cron {e}"))
            .unwrap_or_else(|| "Cron schedule".to_string()),
        "interval" => trigger
            .get("minutes")
            .and_then(Value::as_i64)
            .map(|m| format!("Every {m} minutes"))
            .unwrap_or_else(|| "Interval schedule".to_string()),
        "once" => trigger
            .get("at")
            .and_then(Value::as_str)
            .map(|a| format!("Once at {a}"))
            .unwrap_or_else(|| "One-time schedule".to_string()),
        "webhook" => "Webhook".to_string(),
        other => other.to_string(),
    }
}

struct TriggerDbState {
    enabled: bool,
    next_run_at: Option<DateTime<Utc>>,
    webhook_digest: Option<String>,
    webhook_secret: Option<Value>,
    webhook_previous: Option<Value>,
    webhook_previous_expires_at: Option<DateTime<Utc>>,
}

fn build_trigger_webhook_json(state: Option<&TriggerDbState>, now: DateTime<Utc>) -> Value {
    let Some(st) = state else {
        return json!({
            "configured": false,
            "mode": null,
            "rotation": true,
            "previous": null,
        });
    };
    let (configured, mode) = if st.webhook_digest.is_some() {
        (true, Some("bearer"))
    } else if let Some(ref secret) = st.webhook_secret {
        let m = secret
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("signed");
        (true, Some(m))
    } else {
        (false, None)
    };
    let previous = match (&st.webhook_previous, st.webhook_previous_expires_at) {
        (Some(prev), Some(exp)) if exp > now => {
            let pm = prev.get("mode").and_then(Value::as_str).unwrap_or("bearer");
            Some(json!({
                "mode": pm,
                "expiresAt": exp.to_rfc3339(),
            }))
        }
        _ => None,
    };
    json!({
        "configured": configured,
        "mode": mode,
        "rotation": true,
        "previous": previous,
    })
}

fn workflow_summary_with_triggers(
    row: &tokio_postgres::Row,
    active_definition: Option<&Value>,
    trigger_states: &std::collections::HashMap<String, TriggerDbState>,
) -> Value {
    let id: Uuid = row.get("id");
    let revision: Uuid = row.get("revision");
    let active_revision: Option<Uuid> = row.get("active_revision");
    let enabled: bool = row.get("enabled");
    let generation: i32 = row.get("generation");
    let row_next_run_at: Option<DateTime<Utc>> = row.get("next_run_at");
    let archived_at: Option<DateTime<Utc>> = row.get("archived_at");
    let activated_at: Option<DateTime<Utc>> = row.get("activated_at");
    let sponsor_membership_id: Option<Uuid> = row.get("sponsor_membership_id");
    let definition: Value = row.get("definition");
    let name = definition
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("Workflow")
        .to_string();
    let active_def = active_definition.or(if active_revision.is_some() {
        Some(&definition)
    } else {
        None
    });
    let active_triggers = match active_def {
        Some(def) => def.get("triggers").cloned().unwrap_or_else(|| json!([])),
        None => Value::Null,
    };
    let now = Utc::now();
    let mut earliest_next: Option<DateTime<Utc>> = None;
    let triggers: Vec<Value> = active_triggers
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|t| {
                    let tid = t.get("id").and_then(Value::as_str)?;
                    let kind = t.get("kind").and_then(Value::as_str)?;
                    let st = trigger_states.get(tid);
                    let trig_enabled = st.map(|s| s.enabled).unwrap_or(true);
                    let trig_next = if enabled && trig_enabled {
                        st.and_then(|s| s.next_run_at)
                    } else {
                        None
                    };
                    if let Some(nt) = trig_next {
                        earliest_next = Some(match earliest_next {
                            Some(cur) if cur <= nt => cur,
                            _ => nt,
                        });
                    }
                    let webhook = if kind == "webhook" {
                        build_trigger_webhook_json(st, now)
                    } else {
                        Value::Null
                    };
                    Some(json!({
                        "id": tid,
                        "kind": kind,
                        "enabled": trig_enabled,
                        "summary": trigger_summary_text(t),
                        "nextRunAt": trig_next.map(|dt| dt.to_rfc3339()),
                        "webhook": webhook,
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    let effective_next = if enabled {
        earliest_next.or(row_next_run_at)
    } else {
        None
    };
    json!({
        "id": id,
        "name": name,
        "revision": revision,
        "activeRevision": active_revision,
        "enabled": enabled,
        "generation": generation,
        "nextRunAt": effective_next.map(iso_utc),
        "archivedAt": archived_at.map(iso_utc),
        "activatedAt": activated_at.map(iso_utc),
        "sponsorMembershipId": sponsor_membership_id,
        "definition": definition,
        "activeTriggers": active_triggers,
        "triggers": triggers,
        "capabilities": {
            "read": true,
            "invoke": true,
            "manage": true,
        },
    })
}

fn workflow_summary_json(row: &tokio_postgres::Row) -> Value {
    workflow_summary_with_triggers(row, None, &std::collections::HashMap::new())
}

async fn load_trigger_states_for_workflows<C: GenericClient>(
    client: &C,
    schema: &str,
    workflow_ids: &[Uuid],
) -> Result<
    std::collections::HashMap<Uuid, std::collections::HashMap<String, TriggerDbState>>,
    WorkflowError,
> {
    let mut map: std::collections::HashMap<
        Uuid,
        std::collections::HashMap<String, TriggerDbState>,
    > = std::collections::HashMap::new();
    if workflow_ids.is_empty() {
        return Ok(map);
    }
    let t_trig = qualified(schema, "tf_workflow_triggers");
    let rows = client
        .query(
            &format!(
                "SELECT workflow_id, trigger_id, enabled, next_run_at, webhook_digest,
                        webhook_secret, webhook_previous, webhook_previous_expires_at
                 FROM {t_trig}
                 WHERE workflow_id = ANY($1)"
            ),
            &[&workflow_ids],
        )
        .await?;
    for r in rows {
        let wf_id: Uuid = r.get("workflow_id");
        let tid: String = r.get("trigger_id");
        map.entry(wf_id).or_default().insert(
            tid,
            TriggerDbState {
                enabled: r.get("enabled"),
                next_run_at: r.get("next_run_at"),
                webhook_digest: r.get("webhook_digest"),
                webhook_secret: r.get("webhook_secret"),
                webhook_previous: r.get("webhook_previous"),
                webhook_previous_expires_at: r.get("webhook_previous_expires_at"),
            },
        );
    }
    Ok(map)
}

async fn load_workflow_summary<C: GenericClient>(
    client: &C,
    schema: &str,
    workflow_id: Uuid,
) -> Result<Value, WorkflowError> {
    let t_wf = qualified(schema, "tf_workflows");
    let t_rev = qualified(schema, "tf_workflow_revisions");
    let row = client
        .query_opt(
            &format!(
                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id,
                        r.definition, ar.definition AS active_definition
                 FROM {t_wf} w
                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                 LEFT JOIN {t_rev} ar ON ar.workflow_id = w.id AND ar.id = w.active_revision
                 WHERE w.id = $1"
            ),
            &[&workflow_id],
        )
        .await?
        .ok_or(WorkflowError::NotFound)?;
    let active_def: Option<Value> = row.get("active_definition");
    let states = load_trigger_states_for_workflows(client, schema, &[workflow_id]).await?;
    let empty = std::collections::HashMap::new();
    let wf_states = states.get(&workflow_id).unwrap_or(&empty);
    Ok(workflow_summary_with_triggers(
        &row,
        active_def.as_ref(),
        wf_states,
    ))
}

#[derive(Debug, Deserialize)]
struct CalendarQuery {
    #[serde(default)]
    _from: Option<String>,
    #[serde(default)]
    _to: Option<String>,
}

async fn calendar_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Query(_query): Query<CalendarQuery>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_follow = qualified(&tx.schema, "tf_calendar_workflow_follows");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT w.id, w.next_run_at, r.definition,
                                        EXISTS(SELECT 1 FROM {t_follow} f WHERE f.membership_id = $1 AND f.workflow_id = w.id) AS followed
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = COALESCE(w.active_revision, w.revision)
                                 WHERE w.archived_at IS NULL AND w.enabled = true AND w.next_run_at IS NOT NULL
                                 ORDER BY w.next_run_at ASC
                                 LIMIT 100"
                            ),
                            &[&actor.membership_id],
                        )
                        .await?;
                    let workflows: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let id: Uuid = r.get("id");
                            let next_run_at: Option<DateTime<Utc>> = r.get("next_run_at");
                            let def: Value = r.get("definition");
                            let followed: bool = r.get("followed");
                            let occurrences: Vec<Value> = next_run_at
                                .map(|t| {
                                    vec![json!({
                                        "at": t.to_rfc3339(),
                                        "status": "scheduled",
                                    })]
                                })
                                .unwrap_or_default();
                            json!({
                                "id": id,
                                "name": def.get("name").and_then(Value::as_str).unwrap_or("Workflow"),
                                "following": followed,
                                "personal": false,
                                "enabled": true,
                                "occurrences": occurrences,
                                "more": false,
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(json!({
                        "workflows": workflows,
                        "actions": [],
                        "more": false,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
struct CalendarFollowBody {
    #[serde(alias = "followed")]
    following: bool,
}

async fn calendar_follow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<CalendarFollowBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "read")
                        .await?;
                    let t_follow = qualified(&tx.schema, "tf_calendar_workflow_follows");
                    if body.following {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_follow} (membership_id, workflow_id)
                                     VALUES ($1, $2) ON CONFLICT DO NOTHING"
                                ),
                                &[&actor.membership_id, &workflow_id],
                            )
                            .await?;
                    } else {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "DELETE FROM {t_follow} WHERE membership_id = $1 AND workflow_id = $2"
                                ),
                                &[&actor.membership_id, &workflow_id],
                            )
                            .await?;
                    }
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "following": body.following })))
}

async fn recent_workflows_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT w.id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.archived_at IS NULL
                                   AND ({is_admin} OR EXISTS(
                                     SELECT 1 FROM {t_grants} g
                                     WHERE g.workflow_id = w.id
                                       AND (g.membership_id = $1 OR g.team_id = ANY($2))
                                   ))
                                 ORDER BY r.created_at DESC
                                 LIMIT 3",
                                is_admin = if actor.is_admin { "TRUE" } else { "FALSE" },
                            ),
                            &[&actor.membership_id, &actor.team_ids],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let id: Uuid = r.get("id");
                            let def: Value = r.get("definition");
                            json!({
                                "id": id,
                                "name": def.get("name").and_then(Value::as_str).unwrap_or("Workflow"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(items)
                })
            },
        )
        .await?;
    Ok(Json(Value::Array(items)))
}

async fn github_repositories_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let items = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let _actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_conn = qualified(&tx.schema, "tf_provider_integrations");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, name, source FROM {t_conn} WHERE enabled = true ORDER BY name ASC"
                            ),
                            &[],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .iter()
                        .filter_map(|r| {
                            let source: Value = r.get("source");
                            if source.get("kind").and_then(Value::as_str) != Some("github") {
                                return None;
                            }
                            let repo_id = source
                                .get("repositoryId")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| r.get::<_, Uuid>("id").to_string());
                            let full_name = source
                                .get("fullName")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| r.get::<_, String>("name"));
                            let owner_id = source
                                .get("ownerId")
                                .and_then(Value::as_str)
                                .map(str::to_string);
                            Some(json!({
                                "repositoryId": repo_id,
                                "fullName": full_name,
                                "ownerId": owner_id,
                            }))
                        })
                        .collect();
                    Ok::<_, WorkflowError>(items)
                })
            },
        )
        .await?;
    Ok(Json(Value::Array(items)))
}

async fn using_table_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, table_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(AgentApiUnavailableWrapper::new())
        .map_err(|_| WorkflowError::Unavailable)?;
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
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                    let table_str = table_id.to_string();
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT w.id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.active_revision
                                 WHERE w.archived_at IS NULL AND w.enabled = true
                                   AND r.definition::text LIKE '%' || $3 || '%'
                                   AND ({is_admin} OR EXISTS(
                                     SELECT 1 FROM {t_grants} g
                                     WHERE g.workflow_id = w.id
                                       AND (g.membership_id = $1 OR g.team_id = ANY($2))
                                   ))",
                                is_admin = if actor.is_admin { "TRUE" } else { "FALSE" },
                            ),
                            &[&actor.membership_id, &actor.team_ids, &table_str],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let id: Uuid = r.get("id");
                            let def: Value = r.get("definition");
                            json!({
                                "id": id,
                                "name": def.get("name").and_then(Value::as_str).unwrap_or("Workflow"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(items)
                })
            },
        )
        .await?;
    Ok(Json(Value::Array(items)))
}

struct AgentApiUnavailableWrapper;
impl AgentApiUnavailableWrapper {
    fn new() -> Self {
        Self
    }
}

async fn sharing_candidates_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let (caller_membership_id, people_raw, teams) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_mem = qualified(&tx.schema, "tf_memberships");
                    let t_teams = qualified(&tx.schema, "tf_teams");
                    let mem_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, user_id FROM {t_mem} WHERE removed_at IS NULL AND id <> $1 ORDER BY id ASC"
                            ),
                            &[&actor.membership_id],
                        )
                        .await?;
                    let people_raw: Vec<(Uuid, String)> = mem_rows
                        .iter()
                        .map(|r| (r.get("id"), r.get("user_id")))
                        .collect();
                    let team_rows = if actor.is_admin {
                        tx.tx
                            .client()
                            .query(&format!("SELECT id, name FROM {t_teams} ORDER BY name ASC"), &[])
                            .await?
                    } else {
                        tx.tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT id, name FROM {t_teams} WHERE id = ANY($1) ORDER BY name ASC"
                                ),
                                &[&actor.team_ids],
                            )
                            .await?
                    };
                    let teams: Vec<Value> = team_rows
                        .iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "name": r.get::<_, String>("name"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>((actor.membership_id, people_raw, teams))
                })
            },
        )
        .await?;

    let mut names = std::collections::HashMap::<String, String>::new();
    if let Some(pool) = &state.pool
        && !people_raw.is_empty()
        && let Ok(client) = pool.get().await
    {
        let ids: Vec<String> = people_raw.iter().map(|(_, u)| u.clone()).collect();
        if let Ok(rows) = client
            .query(
                "SELECT id, name, email FROM app.users WHERE id = ANY($1)",
                &[&ids],
            )
            .await
        {
            for r in rows {
                let id: String = r.get("id");
                let name: String = r.get("name");
                let email: String = r.get("email");
                names.insert(id, format!("{name} ({email})"));
            }
        }
    }

    let people: Vec<Value> = people_raw
        .into_iter()
        .map(|(membership_id, uid)| {
            let name = names
                .get(&uid)
                .cloned()
                .unwrap_or_else(|| "Workspace member".to_string());
            json!({ "id": membership_id, "userId": uid, "name": name })
        })
        .collect();
    Ok(Json(json!({
        "membershipId": caller_membership_id,
        "people": people,
        "teams": teams,
    })))
}

async fn get_grants_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let grants = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "read",
                    )
                    .await?;
                    let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT CASE WHEN membership_id IS NOT NULL THEN 'member' ELSE 'team' END AS subject_kind,
                                        COALESCE(membership_id, team_id) AS subject_id,
                                        permission
                                 FROM {t_grants}
                                 WHERE workflow_id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    let grants: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            json!({
                                "subjectKind": r.get::<_, String>("subject_kind"),
                                "subjectId": r.get::<_, Uuid>("subject_id"),
                                "permission": r.get::<_, String>("permission"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(grants)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "grants": grants })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrantEntry {
    subject_kind: String,
    subject_id: Uuid,
    permission: String,
}

#[derive(Debug, Deserialize)]
struct PutGrantsBody {
    grants: Vec<GrantEntry>,
}

async fn put_grants_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<PutGrantsBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    for g in &body.grants {
        if !matches!(g.subject_kind.as_str(), "member" | "team")
            || !matches!(g.permission.as_str(), "read" | "run" | "manage")
        {
            return Err(WorkflowError::BadRequest("invalid-request"));
        }
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let grants: Vec<(String, Uuid, String)> = body
                    .grants
                    .iter()
                    .map(|g| (g.subject_kind.clone(), g.subject_id, g.permission.clone()))
                    .collect();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_grants} WHERE workflow_id = $1"),
                            &[&workflow_id],
                        )
                        .await?;
                    for (kind, sid, perm) in &grants {
                        let (member_id, team_id): (Option<Uuid>, Option<Uuid>) =
                            if kind == "team" {
                                (None, Some(*sid))
                            } else {
                                (Some(*sid), None)
                            };
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_grants} (workflow_id, membership_id, team_id, permission)
                                     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING"
                                ),
                                &[&workflow_id, &member_id, &team_id, perm],
                            )
                            .await?;
                    }
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "saved": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SponsorshipBody {
    revision: Uuid,
    #[serde(default)]
    audience: Vec<Uuid>,
}

async fn sponsorship_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<SponsorshipBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let audience = body.audience.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_aud = qualified(&tx.schema, "tf_workflow_history_audience");
                    let sponsorship_id = Uuid::new_v4();
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_wf}
                                 SET sponsor_membership_id = $2,
                                     sponsorship_id = $3,
                                     sponsorship_revision = $4,
                                     generation = generation + 1
                                 WHERE id = $1"
                            ),
                            &[&workflow_id, &actor.membership_id, &sponsorship_id, &body.revision],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::NotFound);
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_aud} WHERE workflow_id = $1"),
                            &[&workflow_id],
                        )
                        .await?;
                    for mid in &audience {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_aud} (workflow_id, membership_id) VALUES ($1, $2) ON CONFLICT DO NOTHING"
                                ),
                                &[&workflow_id, mid],
                            )
                            .await?;
                    }
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(workflow_summary_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn get_provider_grants_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let grants = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let _actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_pg = qualified(&tx.schema, "tf_workflow_provider_grants");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT CASE WHEN membership_id IS NOT NULL THEN 'member' ELSE 'team' END AS subject_kind,
                                        COALESCE(membership_id, team_id) AS subject_id,
                                        permission
                                 FROM {t_pg}
                                 WHERE integration_id = $1"
                            ),
                            &[&integration_id],
                        )
                        .await?;
                    let grants: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            json!({
                                "subjectKind": r.get::<_, String>("subject_kind"),
                                "subjectId": r.get::<_, Uuid>("subject_id"),
                                "permission": r.get::<_, String>("permission"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(grants)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "grants": grants })))
}

async fn put_provider_grants_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<PutGrantsBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let grants: Vec<(String, Uuid, String)> = body
                    .grants
                    .iter()
                    .map(|g| (g.subject_kind.clone(), g.subject_id, g.permission.clone()))
                    .collect();
                Box::pin(async move {
                    let _actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_pg = qualified(&tx.schema, "tf_workflow_provider_grants");
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_pg} WHERE integration_id = $1"),
                            &[&integration_id],
                        )
                        .await?;
                    for (kind, sid, perm) in &grants {
                        let (member_id, team_id): (Option<Uuid>, Option<Uuid>) =
                            if kind == "team" {
                                (None, Some(*sid))
                            } else {
                                (Some(*sid), None)
                            };
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_pg} (integration_id, membership_id, team_id, permission)
                                     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING"
                                ),
                                &[&integration_id, &member_id, &team_id, perm],
                            )
                            .await?;
                    }
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "saved": true })))
}

async fn list_providers_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    let t_conn = qualified(&tx.schema, "tf_provider_integrations");
                    let t_pg = qualified(&tx.schema, "tf_workflow_provider_grants");
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT c.id, c.name, c.source, c.generation, c.enabled
                                 FROM {t_conn} c
                                 WHERE {is_admin} OR c.membership_id = $1
                                    OR EXISTS(
                                      SELECT 1 FROM {t_pg} g
                                      WHERE g.integration_id = c.id
                                        AND (g.membership_id = $1 OR g.team_id = ANY($2))
                                    )
                                 ORDER BY c.name ASC",
                                is_admin = if actor.is_admin { "TRUE" } else { "FALSE" },
                            ),
                            &[&actor.membership_id, &actor.team_ids],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "name": r.get::<_, String>("name"),
                                "source": r.get::<_, Value>("source"),
                                "generation": r.get::<_, i32>("generation"),
                                "enabled": r.get::<_, bool>("enabled"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(items)
                })
            },
        )
        .await?;
    Ok(Json(Value::Array(items)))
}

async fn test_provider_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(_workspace_id): Path<Uuid>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    let _user = extract_user(&state, &headers).await?;
    if !body.is_object() {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    Ok(Json(json!({ "ok": true, "checked": true })))
}

async fn list_provider_resources_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(_workspace_id): Path<Uuid>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    let _user = extract_user(&state, &headers).await?;
    if !body.is_object() {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    Ok(Json(json!({ "resources": [] })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateProviderBody {
    #[serde(default)]
    id: Option<Uuid>,
    name: String,
    source: Value,
    credential: Value,
}

async fn create_provider_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Json(body): Json<CreateProviderBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    if body.name.trim().is_empty() || !body.source.is_object() {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();
    let digest = hex::encode(Sha256::digest(
        serde_json::to_vec(&json!({ "name": &body.name, "source": &body.source }))
            .unwrap_or_default(),
    ));

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let name = body.name.trim().to_string();
                let source = body.source.clone();
                let credential = body.credential.clone();
                let digest = digest.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_conn = qualified(&tx.schema, "tf_provider_integrations");
                    let id = body.id.unwrap_or_else(Uuid::new_v4);
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_conn}
                                    (id, name, source, membership_id, credential, creation_digest)
                                 VALUES ($1, $2, $3, $4, $5, $6)
                                 ON CONFLICT (id) DO NOTHING"
                            ),
                            &[
                                &id,
                                &name,
                                &source,
                                &actor.membership_id,
                                &credential,
                                &digest,
                            ],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "saved": true })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProviderBody {
    #[serde(default)]
    credential: Option<Value>,
    #[serde(default)]
    enabled: Option<bool>,
}

async fn update_provider_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, integration_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<UpdateProviderBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let credential = body.credential.clone();
                Box::pin(async move {
                    let _actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_conn = qualified(&tx.schema, "tf_provider_integrations");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_conn}
                                 SET credential = COALESCE($2, credential),
                                     enabled = COALESCE($3, enabled),
                                     generation = generation + 1
                                 WHERE id = $1"
                            ),
                            &[&integration_id, &credential, &body.enabled],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::NotFound);
                    }
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "saved": true })))
}

async fn provider_status_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "read",
                    )
                    .await?;
                    let t_polls = qualified(&tx.schema, "tf_provider_polls");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT integration_id, next_poll, last_success, error
                                 FROM {t_polls}
                                 WHERE workflow_id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    let resp = match row {
                        Some(r) => {
                            let next_poll: DateTime<Utc> = r.get("next_poll");
                            let last_success: Option<DateTime<Utc>> = r.get("last_success");
                            let error: Option<String> = r.get("error");
                            json!({
                                "configured": true,
                                "connectionId": r.get::<_, Uuid>("integration_id"),
                                "nextPoll": next_poll.to_rfc3339(),
                                "lastSuccess": last_success.map(|t| t.to_rfc3339()),
                                "error": error,
                            })
                        }
                        None => json!({ "configured": false }),
                    };
                    Ok::<_, WorkflowError>(resp)
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
struct ListWorkflowsQuery {
    #[serde(default)]
    archived: Option<String>,
}

async fn list_workflows_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<Uuid>,
    Query(query): Query<ListWorkflowsQuery>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let show_archived = query.archived.as_deref() == Some("true");
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                    let arch_clause = if show_archived {
                        "w.archived_at IS NOT NULL"
                    } else {
                        "w.archived_at IS NULL"
                    };
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id,
                                        r.definition, ar.definition AS active_definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 LEFT JOIN {t_rev} ar ON ar.workflow_id = w.id AND ar.id = w.active_revision
                                 WHERE {arch_clause}
                                   AND ({is_admin} OR EXISTS(
                                     SELECT 1 FROM {t_grants} g
                                     WHERE g.workflow_id = w.id
                                       AND (g.membership_id = $1 OR g.team_id = ANY($2))
                                   ))
                                 ORDER BY r.created_at DESC",
                                is_admin = if actor.is_admin { "TRUE" } else { "FALSE" },
                            ),
                            &[&actor.membership_id, &actor.team_ids],
                        )
                        .await?;
                    let wf_ids: Vec<Uuid> = rows.iter().map(|r| r.get::<_, Uuid>("id")).collect();
                    let trigger_states =
                        load_trigger_states_for_workflows(tx.tx.client(), &tx.schema, &wf_ids)
                            .await?;
                    let empty = std::collections::HashMap::new();
                    let items: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let wf_id: Uuid = r.get("id");
                            let active_def: Option<Value> = r.get("active_definition");
                            let st = trigger_states.get(&wf_id).unwrap_or(&empty);
                            workflow_summary_with_triggers(r, active_def.as_ref(), st)
                        })
                        .collect();
                    Ok::<_, WorkflowError>(items)
                })
            },
        )
        .await?;
    Ok(Json(Value::Array(items)))
}

#[derive(Debug, Deserialize)]
struct WorkflowDefinitionQuery {
    #[serde(default)]
    revision: Option<String>,
}

async fn get_workflow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Query(query): Query<WorkflowDefinitionQuery>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let requested_rev = match query.revision.as_deref() {
        None | Some("saved") => None,
        Some("active") => Some(Err(())),
        Some(s) => {
            let parsed =
                Uuid::parse_str(s).map_err(|_| WorkflowError::BadRequest("invalid-revision"))?;
            Some(Ok(parsed))
        }
    };

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "read")
                        .await?;
                    let can_manage = require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await
                    .is_ok();
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let row = match requested_rev {
                        Some(Err(())) => tx
                            .tx
                            .client()
                            .query_opt(
                                &format!(
                                    "SELECT w.id, w.revision, w.active_revision, w.archived_at,
                                            r.id AS loaded_revision, r.definition
                                     FROM {t_wf} w
                                     JOIN {t_rev} r
                                       ON r.workflow_id = w.id AND r.id = w.active_revision
                                     WHERE w.id = $1"
                                ),
                                &[&workflow_id],
                            )
                            .await?
                            .ok_or(WorkflowError::NotFound)?,
                        other => {
                            let explicit_rev = other.and_then(Result::ok);
                            tx.tx
                                .client()
                                .query_opt(
                                    &format!(
                                        "SELECT w.id, w.revision, w.active_revision, w.archived_at,
                                                r.id AS loaded_revision, r.definition
                                         FROM {t_wf} w
                                         JOIN {t_rev} r
                                           ON r.workflow_id = w.id AND r.id = COALESCE($2, w.revision)
                                         WHERE w.id = $1"
                                    ),
                                    &[&workflow_id, &explicit_rev],
                                )
                                .await?
                                .ok_or(WorkflowError::NotFound)?
                        }
                    };
                    let id: Uuid = row.get("id");
                    let saved_revision: Uuid = row.get("revision");
                    let active_revision: Option<Uuid> = row.get("active_revision");
                    let archived_at: Option<DateTime<Utc>> = row.get("archived_at");
                    let loaded_revision: Uuid = row.get("loaded_revision");
                    let definition: Value = row.get("definition");
                    Ok::<_, WorkflowError>(json!({
                        "workflowId": id,
                        "revision": loaded_revision,
                        "savedRevision": saved_revision,
                        "activeRevision": active_revision,
                        "definition": definition,
                        "actor": Value::Null,
                        "canManage": can_manage,
                        "archived": archived_at.is_some(),
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveWorkflowBody {
    #[serde(default)]
    revision: Option<Uuid>,
    definition: Value,
}

async fn save_workflow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<SaveWorkflowBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    if !body.definition.is_object() {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    validate_definition_triggers(&body.definition)?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let definition = body.definition.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                    let exists = tx
                        .tx
                        .client()
                        .query_opt(&format!("SELECT id FROM {t_wf} WHERE id = $1"), &[&workflow_id])
                        .await?
                        .is_some();
                    if exists {
                        require_workflow_access(
                            tx.tx.client(),
                            &tx.schema,
                            &actor,
                            workflow_id,
                            "manage",
                        )
                        .await?;
                    }
                    let rev_id = body.revision.unwrap_or_else(Uuid::new_v4);
                    if !exists {
                        tx.tx
                            .client()
                            .execute(
                                &format!("INSERT INTO {t_wf} (id, revision) VALUES ($1, $2)"),
                                &[&workflow_id, &rev_id],
                            )
                            .await?;
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_rev} (workflow_id, id, definition, author_membership_id)
                                     VALUES ($1, $2, $3, $4)"
                                ),
                                &[&workflow_id, &rev_id, &definition, &actor.membership_id],
                            )
                            .await?;
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_grants} (workflow_id, membership_id, permission)
                                     VALUES ($1, $2, 'manage') ON CONFLICT DO NOTHING"
                                ),
                                &[&workflow_id, &actor.membership_id],
                            )
                            .await?;
                    } else {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_rev} (workflow_id, id, definition, author_membership_id)
                                     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING"
                                ),
                                &[&workflow_id, &rev_id, &definition, &actor.membership_id],
                            )
                            .await?;
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_wf} SET revision = $2, generation = generation + 1 WHERE id = $1"
                                ),
                                &[&workflow_id, &rev_id],
                            )
                            .await?;
                    }
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(workflow_summary_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivateWorkflowBody {
    enabled: bool,
    #[serde(default)]
    revision: Option<Uuid>,
}

async fn sync_github_workflow_subscriptions(
    pool: Option<&deadpool_postgres::Pool>,
    workspace_id: Uuid,
    workflow_id: Uuid,
    revision: Option<Uuid>,
    generation: i32,
    enabled: bool,
    github_triggers: &[Value],
) {
    let Some(pool) = pool else {
        return;
    };
    let Ok(client) = pool.get().await else {
        return;
    };
    if enabled
        && let Some(rev) = revision
        && !github_triggers.is_empty()
    {
        let payload = Value::Array(github_triggers.to_vec());
        if let Err(err) = client
            .execute(
                "SELECT app.replace_github_workflow_subscriptions($1, $2, $3, $4, $5::jsonb)",
                &[&workspace_id, &workflow_id, &rev, &generation, &payload],
            )
            .await
        {
            tracing::warn!(
                workspace_id = %workspace_id,
                workflow_id = %workflow_id,
                error = %err,
                "failed to replace github workflow subscriptions"
            );
        }
    } else if let Err(err) = client
        .execute(
            "SELECT app.remove_github_workflow_subscriptions($1, $2, $3)",
            &[&workspace_id, &workflow_id, &generation],
        )
        .await
    {
        tracing::warn!(
            workspace_id = %workspace_id,
            workflow_id = %workflow_id,
            error = %err,
            "failed to remove github workflow subscriptions"
        );
    }
}

fn collect_enabled_github_triggers(
    definition: &Value,
    enabled_ids: &std::collections::HashSet<String>,
) -> Vec<Value> {
    definition
        .get("triggers")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|t| {
                    t.get("kind").and_then(Value::as_str) == Some("github")
                        && t.get("id")
                            .and_then(Value::as_str)
                            .is_some_and(|id| enabled_ids.contains(id))
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

async fn activate_workflow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<ActivateWorkflowBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let (result, generation, active_revision, github_triggers) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_trig = qualified(&tx.schema, "tf_workflow_triggers");
                    let updated = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "UPDATE {t_wf}
                                 SET enabled = $2,
                                     active_revision = CASE WHEN $2 THEN COALESCE($3, revision) ELSE active_revision END,
                                     activated_at = CASE WHEN $2 THEN clock_timestamp() ELSE activated_at END,
                                     sponsorship_active_revision = CASE
                                       WHEN $2 AND sponsorship_id IS NOT NULL AND sponsorship_revision = COALESCE($3, revision)
                                       THEN COALESCE($3, revision)
                                       ELSE sponsorship_active_revision
                                     END,
                                     next_run_at = CASE WHEN $2 THEN next_run_at ELSE NULL END,
                                     generation = generation + 1
                                 WHERE id = $1 AND archived_at IS NULL
                                 RETURNING generation, active_revision"
                            ),
                            &[&workflow_id, &body.enabled, &body.revision],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    let generation: i32 = updated.get("generation");
                    let active_revision: Option<Uuid> = updated.get("active_revision");
                    let mut github_triggers: Vec<Value> = Vec::new();
                    if body.enabled {
                        let rev_row = tx
                            .tx
                            .client()
                            .query_one(
                                &format!(
                                    "SELECT r.definition
                                     FROM {t_wf} w
                                     JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.active_revision
                                     WHERE w.id = $1"
                                ),
                                &[&workflow_id],
                            )
                            .await?;
                        let active_def: Value = rev_row.get("definition");
                        let now = Utc::now();
                        let mut earliest: Option<DateTime<Utc>> = None;
                        let mut active_ids: Vec<String> = Vec::new();
                        if let Some(triggers) = active_def.get("triggers").and_then(Value::as_array)
                        {
                            for trig in triggers {
                                if let (Some(tid), Some(kind)) = (
                                    trig.get("id").and_then(Value::as_str),
                                    trig.get("kind").and_then(Value::as_str),
                                ) {
                                    active_ids.push(tid.to_string());
                                    let db_kind = trigger_db_kind(kind);
                                    tx.tx
                                        .client()
                                        .execute(
                                            &format!(
                                                "INSERT INTO {t_trig} (workflow_id, trigger_id, kind)
                                                 VALUES ($1, $2, $3)
                                                 ON CONFLICT DO NOTHING"
                                            ),
                                            &[&workflow_id, &tid, &db_kind],
                                        )
                                        .await?;
                                    let next_at = compute_next_run_at(trig, now);
                                    if let Some(nt) = next_at {
                                        earliest = Some(match earliest {
                                            Some(cur) if cur <= nt => cur,
                                            _ => nt,
                                        });
                                    }
                                    tx.tx
                                        .client()
                                        .execute(
                                            &format!(
                                                "UPDATE {t_trig}
                                                 SET next_run_at = CASE WHEN enabled THEN $3::timestamptz ELSE NULL END
                                                 WHERE workflow_id = $1 AND trigger_id = $2"
                                            ),
                                            &[&workflow_id, &tid, &next_at],
                                        )
                                        .await?;
                                }
                            }
                        }
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_trig}
                                     SET next_run_at = NULL,
                                         webhook_digest = NULL,
                                         webhook_secret = NULL,
                                         webhook_previous = NULL,
                                         webhook_previous_expires_at = NULL
                                     WHERE workflow_id = $1 AND trigger_id <> ALL($2::text[])"
                                ),
                                &[&workflow_id, &active_ids],
                            )
                            .await?;
                        tx.tx
                            .client()
                            .execute(
                                &format!("UPDATE {t_wf} SET next_run_at = $2 WHERE id = $1"),
                                &[&workflow_id, &earliest],
                            )
                            .await?;
                        let enabled_rows = tx
                            .tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT trigger_id FROM {t_trig} WHERE workflow_id = $1 AND enabled = true"
                                ),
                                &[&workflow_id],
                            )
                            .await?;
                        let enabled_ids: std::collections::HashSet<String> = enabled_rows
                            .into_iter()
                            .map(|r| r.get::<_, String>("trigger_id"))
                            .collect();
                        github_triggers = collect_enabled_github_triggers(&active_def, &enabled_ids);
                    } else {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_trig} SET next_run_at = NULL WHERE workflow_id = $1"
                                ),
                                &[&workflow_id],
                            )
                            .await?;
                    }
                    let summary =
                        load_workflow_summary(tx.tx.client(), &tx.schema, workflow_id).await?;
                    Ok::<_, WorkflowError>((summary, generation, active_revision, github_triggers))
                })
            },
        )
        .await?;
    sync_github_workflow_subscriptions(
        state.pool.as_ref(),
        workspace_id,
        workflow_id,
        active_revision,
        generation,
        body.enabled,
        &github_triggers,
    )
    .await;
    Ok(Json(result))
}

async fn archive_workflow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let generation = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "UPDATE {t_wf}
                                 SET enabled = false,
                                     archived_at = COALESCE(archived_at, clock_timestamp()),
                                     generation = generation + 1
                                 WHERE id = $1
                                 RETURNING generation"
                            ),
                            &[&workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    let generation: i32 = row.get("generation");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_runs} SET status = 'blocked', error = 'workflow-archived'
                                 WHERE workflow_id = $1 AND status IN ('queued', 'running', 'waiting')"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(generation)
                })
            },
        )
        .await?;
    sync_github_workflow_subscriptions(
        state.pool.as_ref(),
        workspace_id,
        workflow_id,
        None,
        generation,
        false,
        &[],
    )
    .await;
    Ok(Json(json!({ "archived": true })))
}

async fn restore_workflow_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_wf}
                                 SET archived_at = NULL, enabled = false, generation = generation + 1
                                 WHERE id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::NotFound);
                    }
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(workflow_summary_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn cancel_row_events_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let t_ev = qualified(&tx.schema, "tf_workflow_row_events");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "DELETE FROM {t_ev} WHERE workflow_id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT w.id, w.revision, w.active_revision, w.enabled, w.generation,
                                        w.next_run_at, w.archived_at, w.activated_at, w.sponsor_membership_id, r.definition
                                 FROM {t_wf} w
                                 JOIN {t_rev} r ON r.workflow_id = w.id AND r.id = w.revision
                                 WHERE w.id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    Ok::<_, WorkflowError>(workflow_summary_json(&row))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
struct SwitchTriggerBody {
    enabled: bool,
}

async fn switch_trigger_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, trigger_id)): Path<(Uuid, Uuid, String)>,
    Json(body): Json<SwitchTriggerBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    if !is_valid_trigger_id(&trigger_id) {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let trigger_id = trigger_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_trig = qualified(&tx.schema, "tf_workflow_triggers");
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_trig}
                                 SET enabled = $3,
                                     switched_on_at = CASE WHEN $3 THEN clock_timestamp() ELSE switched_on_at END
                                 WHERE workflow_id = $1 AND trigger_id = $2"
                            ),
                            &[&workflow_id, &trigger_id, &body.enabled],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::NotFound);
                    }
                    let row = tx
                        .tx
                        .client()
                        .query_one(
                            &format!(
                                "UPDATE {t_wf}
                                 SET generation = generation + 1
                                 WHERE id = $1
                                 RETURNING enabled, active_revision, generation"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    let wf_enabled: bool = row.get("enabled");
                    let generation: i32 = row.get("generation");
                    let active_rev: Option<Uuid> = row.get("active_revision");
                    let active_def = if let Some(ar) = active_rev {
                        tx.tx
                            .client()
                            .query_opt(
                                &format!(
                                    "SELECT definition FROM {t_rev} WHERE workflow_id = $1 AND id = $2"
                                ),
                                &[&workflow_id, &ar],
                            )
                            .await?
                            .map(|r| r.get::<_, Value>("definition"))
                    } else {
                        None
                    };
                    let enabled_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT trigger_id FROM {t_trig} WHERE workflow_id = $1 AND enabled = true"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    let enabled_ids: std::collections::HashSet<String> = enabled_rows
                        .into_iter()
                        .map(|r| r.get::<_, String>("trigger_id"))
                        .collect();
                    let github_triggers = active_def
                        .as_ref()
                        .map(|d| collect_enabled_github_triggers(d, &enabled_ids))
                        .unwrap_or_default();
                    let summary =
                        load_workflow_summary(tx.tx.client(), &tx.schema, workflow_id).await?;
                    Ok::<_, WorkflowError>((
                        summary,
                        wf_enabled,
                        active_rev,
                        generation,
                        github_triggers,
                    ))
                })
            },
        )
        .await?;
    let (summary, wf_enabled, active_rev, generation, github_triggers) = result;
    sync_github_workflow_subscriptions(
        state.pool.as_ref(),
        workspace_id,
        workflow_id,
        active_rev,
        generation,
        wf_enabled,
        &github_triggers,
    )
    .await;
    Ok(Json(summary))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartRunBody {
    request_id: Uuid,
    #[serde(default)]
    input: Value,
}

async fn start_run_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<StartRunBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let run_id = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let input = if body.input.is_null() {
                    json!({})
                } else {
                    body.input.clone()
                };
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "run")
                        .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let wf = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT active_revision, enabled, archived_at FROM {t_wf} WHERE id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    let enabled: bool = wf.get("enabled");
                    let active_rev: Option<Uuid> = wf.get("active_revision");
                    let archived_at: Option<DateTime<Utc>> = wf.get("archived_at");
                    if !enabled || archived_at.is_some() {
                        return Err(WorkflowError::Conflict("workflow-not-active"));
                    }
                    let rev = active_rev.ok_or(WorkflowError::Conflict("workflow-not-active"))?;
                    let request_key = format!("manual:{}", body.request_id);
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id FROM {t_runs} WHERE workflow_id = $1 AND request_key = $2"
                            ),
                            &[&workflow_id, &request_key],
                        )
                        .await?
                    {
                        return Ok(prev.get::<_, Uuid>("id"));
                    }
                    let run_id = Uuid::new_v4();
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_runs} (id, workflow_id, revision, request_key, membership_id, input, status)
                                 VALUES ($1, $2, $3, $4, $5, $6, 'queued')"
                            ),
                            &[
                                &run_id,
                                &workflow_id,
                                &rev,
                                &request_key,
                                &actor.membership_id,
                                &input,
                            ],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(run_id)
                })
            },
        )
        .await?;
    dispatch_business_workflow(&state, workspace_id, run_id).await;
    Ok(Json(json!({ "runId": run_id })))
}

async fn dispatch_business_workflow(state: &AppState, workspace_id: Uuid, run_id: Uuid) {
    let wf_id = format!("workflow:{workspace_id}:{run_id}");
    let task_queue = state.config.temporal_task_queue.clone();
    let payload = json!({
        "workspaceId": workspace_id.to_string(),
        "runId": run_id.to_string(),
    });
    if let Err(err) = state
        .temporal
        .signal_with_start_workflow(
            "businessWorkflowV1".to_string(),
            wf_id,
            task_queue,
            vec![payload],
            "wakeBusinessWorkflow".to_string(),
            Vec::new(),
        )
        .await
    {
        tracing::warn!(
            %workspace_id,
            %run_id,
            error = %err,
            "businessWorkflowV1 temporal dispatch deferred to sweep"
        );
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListRunsQuery {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    limit: Option<i64>,
    #[serde(default)]
    before: Option<String>,
    #[serde(default)]
    trigger_id: Option<String>,
}

fn parse_run_cursor(raw: &str) -> Option<(DateTime<Utc>, Uuid)> {
    let (ts, id) = raw.split_once('~')?;
    let dt = DateTime::parse_from_rfc3339(ts).ok()?.with_timezone(&Utc);
    let uuid = Uuid::parse_str(id).ok()?;
    Some((dt, uuid))
}

fn run_source_from_request_key(req_key: &str) -> &'static str {
    match req_key.split(':').next().unwrap_or("manual") {
        "webhook" => "webhook",
        "webhook-test" => "webhook",
        "schedule" => "schedule",
        "event" => "event",
        "provider" => "provider",
        "github" => "github",
        "gmail" => "gmail",
        "record" => "record",
        "row" | "table" => "row",
        _ => "manual",
    }
}

async fn list_runs_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Query(query): Query<ListRunsQuery>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let limit = query.limit.unwrap_or(50).clamp(1, 100);
    let before_cursor = match query.before.as_deref() {
        Some(raw) if !raw.is_empty() => {
            Some(parse_run_cursor(raw).ok_or(WorkflowError::BadRequest("invalid-request"))?)
        }
        _ => None,
    };
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let status = query.status.clone();
                let trigger_id = query.trigger_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "read",
                    )
                    .await?;
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let t_steps = qualified(&tx.schema, "tf_workflow_steps");
                    let before_at = before_cursor.map(|(dt, _)| dt);
                    let before_id = before_cursor.map(|(_, id)| id);
                    let fetch_limit = limit + 1;

                    let mut pinned: Vec<tokio_postgres::Row> = Vec::new();
                    let page_rows = if status.is_none() && before_cursor.is_none() {
                        pinned = tx
                            .tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT id, workflow_id, revision, request_key, status, input, error,
                                            trigger_id, fired_trigger_ids, created_at, scheduled_for, started_at, finished_at
                                     FROM {t_runs}
                                     WHERE workflow_id = $1
                                       AND status IN ('queued', 'running', 'waiting')
                                       AND ($2::text IS NULL OR trigger_id = $2 OR $2 = ANY(fired_trigger_ids))
                                     ORDER BY created_at DESC, id DESC"
                                ),
                                &[&workflow_id, &trigger_id],
                            )
                            .await?;
                        tx.tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT id, workflow_id, revision, request_key, status, input, error,
                                            trigger_id, fired_trigger_ids, created_at, scheduled_for, started_at, finished_at
                                     FROM {t_runs}
                                     WHERE workflow_id = $1
                                       AND status NOT IN ('queued', 'running', 'waiting')
                                       AND (status <> 'skipped' OR error = 'github-repository-not-connected')
                                       AND ($2::text IS NULL OR trigger_id = $2 OR $2 = ANY(fired_trigger_ids))
                                     ORDER BY created_at DESC, id DESC
                                     LIMIT $3"
                                ),
                                &[&workflow_id, &trigger_id, &fetch_limit],
                            )
                            .await?
                    } else if status.is_none() {
                        tx.tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT id, workflow_id, revision, request_key, status, input, error,
                                            trigger_id, fired_trigger_ids, created_at, scheduled_for, started_at, finished_at
                                     FROM {t_runs}
                                     WHERE workflow_id = $1
                                       AND status NOT IN ('queued', 'running', 'waiting')
                                       AND (status <> 'skipped' OR error = 'github-repository-not-connected')
                                       AND ($2::text IS NULL OR trigger_id = $2 OR $2 = ANY(fired_trigger_ids))
                                       AND ($3::timestamptz IS NULL OR (created_at, id) < ($3, $4))
                                     ORDER BY created_at DESC, id DESC
                                     LIMIT $5"
                                ),
                                &[&workflow_id, &trigger_id, &before_at, &before_id, &fetch_limit],
                            )
                            .await?
                    } else {
                        tx.tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT id, workflow_id, revision, request_key, status, input, error,
                                            trigger_id, fired_trigger_ids, created_at, scheduled_for, started_at, finished_at
                                     FROM {t_runs}
                                     WHERE workflow_id = $1
                                       AND status = $2
                                       AND ($3::text IS NULL OR trigger_id = $3 OR $3 = ANY(fired_trigger_ids))
                                       AND ($4::timestamptz IS NULL OR (created_at, id) < ($4, $5))
                                     ORDER BY created_at DESC, id DESC
                                     LIMIT $6"
                                ),
                                &[&workflow_id, &status, &trigger_id, &before_at, &before_id, &fetch_limit],
                            )
                            .await?
                    };

                    let has_more = (page_rows.len() as i64) > limit;
                    let page_slice = if has_more {
                        &page_rows[..(limit as usize)]
                    } else {
                        &page_rows[..]
                    };
                    let next_cursor = if has_more {
                        page_slice.last().map(|r| {
                            let ca: DateTime<Utc> = r.get("created_at");
                            let id: Uuid = r.get("id");
                            format!(
                                "{}~{}",
                                ca.to_rfc3339_opts(chrono::SecondsFormat::Micros, true),
                                id
                            )
                        })
                    } else {
                        None
                    };

                    let all_rows: Vec<&tokio_postgres::Row> =
                        pinned.iter().chain(page_slice.iter()).collect();
                    let run_ids: Vec<Uuid> = all_rows.iter().map(|r| r.get::<_, Uuid>("id")).collect();
                    let step_rows = if run_ids.is_empty() {
                        Vec::new()
                    } else {
                        tx.tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT run_id, step_id, ordinal, status, output, prompt, due_at
                                     FROM {t_steps}
                                     WHERE run_id = ANY($1)
                                     ORDER BY ordinal ASC"
                                ),
                                &[&run_ids],
                            )
                            .await?
                    };
                    let mut steps_by_run: std::collections::HashMap<Uuid, Vec<Value>> =
                        std::collections::HashMap::new();
                    for sr in step_rows {
                        let rid: Uuid = sr.get("run_id");
                        let due_at: Option<DateTime<Utc>> = sr.get("due_at");
                        steps_by_run.entry(rid).or_default().push(json!({
                            "stepId": sr.get::<_, String>("step_id"),
                            "ordinal": sr.get::<_, i32>("ordinal"),
                            "status": sr.get::<_, String>("status"),
                            "output": sr.get::<_, Option<Value>>("output"),
                            "prompt": sr.get::<_, Option<String>>("prompt"),
                            "dueAt": due_at.map(|t| t.to_rfc3339()),
                        }));
                    }
                    let runs: Vec<Value> = all_rows
                        .iter()
                        .map(|r| {
                            let id: Uuid = r.get("id");
                            let wf_id: Uuid = r.get("workflow_id");
                            let req_key: String = r.get("request_key");
                            let source = run_source_from_request_key(&req_key);
                            let created_at: DateTime<Utc> = r.get("created_at");
                            let scheduled_for: Option<DateTime<Utc>> = r.get("scheduled_for");
                            let started_at: Option<DateTime<Utc>> = r.get("started_at");
                            let finished_at: Option<DateTime<Utc>> = r.get("finished_at");
                            let steps = steps_by_run.remove(&id).unwrap_or_default();
                            json!({
                                "id": id,
                                "workflowId": wf_id,
                                "revision": r.get::<_, Uuid>("revision"),
                                "status": r.get::<_, String>("status"),
                                "source": source,
                                "triggerId": r.get::<_, Option<String>>("trigger_id"),
                                "firedTriggerIds": r.get::<_, Vec<String>>("fired_trigger_ids"),
                                "input": r.get::<_, Value>("input"),
                                "createdAt": iso_utc(created_at),
                                "scheduledFor": scheduled_for.map(iso_utc),
                                "startedAt": started_at.map(iso_utc),
                                "finishedAt": finished_at.map(iso_utc),
                                "error": r.get::<_, Option<String>>("error"),
                                "steps": steps,
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(json!({ "runs": runs, "nextCursor": next_cursor }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn get_run_detail_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, run_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "read")
                        .await?;
                    let can_manage = require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await
                    .is_ok();
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let t_steps = qualified(&tx.schema, "tf_workflow_steps");
                    let t_rev = qualified(&tx.schema, "tf_workflow_revisions");
                    let row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT r.id, r.workflow_id, r.revision, r.request_key, r.status, r.error,
                                        r.input, r.trigger_id, r.fired_trigger_ids, r.created_at,
                                        r.scheduled_for, r.started_at, r.finished_at, rev.definition
                                 FROM {t_runs} r
                                 JOIN {t_rev} rev ON rev.workflow_id = r.workflow_id AND rev.id = r.revision
                                 WHERE r.id = $1 AND r.workflow_id = $2"
                            ),
                            &[&run_id, &workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    let step_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT step_id, ordinal, status, output, prompt, due_at
                                 FROM {t_steps}
                                 WHERE run_id = $1
                                 ORDER BY ordinal ASC"
                            ),
                            &[&run_id],
                        )
                        .await?;
                    let steps: Vec<Value> = step_rows
                        .iter()
                        .map(|s| {
                            let due_at: Option<DateTime<Utc>> = s.get("due_at");
                            json!({
                                "stepId": s.get::<_, String>("step_id"),
                                "ordinal": s.get::<_, i32>("ordinal"),
                                "status": s.get::<_, String>("status"),
                                "output": s.get::<_, Option<Value>>("output"),
                                "prompt": s.get::<_, Option<String>>("prompt"),
                                "dueAt": due_at.map(|t| t.to_rfc3339()),
                            })
                        })
                        .collect();
                    let req_key: String = row.get("request_key");
                    let created_at: DateTime<Utc> = row.get("created_at");
                    let scheduled_for: Option<DateTime<Utc>> = row.get("scheduled_for");
                    let started_at: Option<DateTime<Utc>> = row.get("started_at");
                    let finished_at: Option<DateTime<Utc>> = row.get("finished_at");
                    Ok::<_, WorkflowError>(json!({
                        "run": {
                            "id": row.get::<_, Uuid>("id"),
                            "workflowId": row.get::<_, Uuid>("workflow_id"),
                            "revision": row.get::<_, Uuid>("revision"),
                            "status": row.get::<_, String>("status"),
                            "source": run_source_from_request_key(&req_key),
                            "triggerId": row.get::<_, Option<String>>("trigger_id"),
                            "firedTriggerIds": row.get::<_, Vec<String>>("fired_trigger_ids"),
                            "input": row.get::<_, Value>("input"),
                            "createdAt": iso_utc(created_at),
                            "scheduledFor": scheduled_for.map(iso_utc),
                            "startedAt": started_at.map(iso_utc),
                            "finishedAt": finished_at.map(iso_utc),
                            "error": row.get::<_, Option<String>>("error"),
                            "steps": steps,
                        },
                        "definition": row.get::<_, Value>("definition"),
                        "actor": Value::Null,
                        "canManage": can_manage,
                    }))
                })
            },
        )
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RespondRunInputBody {
    step_id: String,
    response_id: Uuid,
    output: Value,
}

async fn respond_run_input_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, run_id)): Path<(Uuid, Uuid, Uuid)>,
    Json(body): Json<RespondRunInputBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    if body.step_id.is_empty() || body.step_id.len() > 48 {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let step_id = body.step_id.clone();
                let output = body.output.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "run")
                        .await?;
                    let t_steps = qualified(&tx.schema, "tf_workflow_steps");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_steps}
                                 SET status = 'completed', output = $3, response_id = $4
                                 WHERE run_id = $1 AND step_id = $2 AND status = 'waiting'"
                            ),
                            &[&run_id, &step_id, &output, &body.response_id],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::Conflict("step-not-waiting"));
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_runs} SET status = 'queued', dispatched_at = NULL
                                 WHERE id = $1 AND workflow_id = $2 AND status = 'waiting'"
                            ),
                            &[&run_id, &workflow_id],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    dispatch_business_workflow(&state, workspace_id, run_id).await;
    Ok(Json(json!({ "saved": true })))
}

async fn cancel_run_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, run_id)): Path<(Uuid, Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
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
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "run")
                        .await?;
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let n = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_runs}
                                 SET status = 'cancelled'
                                 WHERE id = $1 AND workflow_id = $2 AND status IN ('queued', 'running', 'waiting')"
                            ),
                            &[&run_id, &workflow_id],
                        )
                        .await?;
                    if n == 0 {
                        return Err(WorkflowError::NotFound);
                    }
                    Ok::<_, WorkflowError>(())
                })
            },
        )
        .await?;
    Ok(Json(json!({ "saved": true })))
}

async fn rotate_webhook_key_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    rotate_webhook_key_impl(&state, &headers, workspace_id, workflow_id, None, body).await
}

async fn rotate_trigger_webhook_key_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, trigger_id)): Path<(Uuid, Uuid, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    if !is_valid_trigger_id(&trigger_id) {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    rotate_webhook_key_impl(
        &state,
        &headers,
        workspace_id,
        workflow_id,
        Some(trigger_id),
        body,
    )
    .await
}

fn hmac_sha256_hex(secret: &str, msg: &[u8]) -> Option<String> {
    let mut mac = <Hmac<Sha256>>::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(msg);
    Some(hex::encode(mac.finalize().into_bytes()))
}

fn ct_eq_hex(a: &str, b: &str) -> bool {
    a.len() == b.len() && bool::from(a.as_bytes().ct_eq(b.as_bytes()))
}

fn verify_webhook_key(
    mode: &str,
    digest: Option<&str>,
    secret: Option<&str>,
    headers: &HeaderMap,
    body: &[u8],
    now_secs: i64,
) -> bool {
    match mode {
        "bearer" => {
            let Some(expected) = digest else {
                return false;
            };
            let Some(token) = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| {
                    s.strip_prefix("Bearer ")
                        .or_else(|| s.strip_prefix("bearer "))
                })
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return false;
            };
            let provided = hex::encode(Sha256::digest(token.as_bytes()));
            ct_eq_hex(expected, &provided)
        }
        "signed" => {
            let Some(sec) = secret else {
                return false;
            };
            let Some(ts_str) = headers
                .get("x-tulipfarm-timestamp")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
            else {
                return false;
            };
            let Ok(ts) = ts_str.parse::<i64>() else {
                return false;
            };
            if (now_secs - ts).abs() > 300 {
                return false;
            }
            let Some(sig) = headers
                .get("x-tulipfarm-signature")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.strip_prefix("sha256="))
                .map(str::trim)
            else {
                return false;
            };
            let mut msg = Vec::with_capacity(ts_str.len() + 1 + body.len());
            msg.extend_from_slice(ts_str.as_bytes());
            msg.push(b'.');
            msg.extend_from_slice(body);
            hmac_sha256_hex(sec, &msg)
                .map(|expected| ct_eq_hex(&expected, sig))
                .unwrap_or(false)
        }
        "stripe" => {
            let Some(sec) = secret else {
                return false;
            };
            let Some(header) = headers
                .get("stripe-signature")
                .and_then(|v| v.to_str().ok())
            else {
                return false;
            };
            let mut ts_str: Option<&str> = None;
            let mut v1s: Vec<&str> = Vec::new();
            for part in header.split(',') {
                if let Some((k, v)) = part.trim().split_once('=') {
                    if k == "t" {
                        ts_str = Some(v);
                    } else if k == "v1" {
                        v1s.push(v);
                    }
                }
            }
            let Some(ts_str) = ts_str else {
                return false;
            };
            let Ok(ts) = ts_str.parse::<i64>() else {
                return false;
            };
            if (now_secs - ts).abs() > 300 {
                return false;
            }
            let mut msg = Vec::with_capacity(ts_str.len() + 1 + body.len());
            msg.extend_from_slice(ts_str.as_bytes());
            msg.push(b'.');
            msg.extend_from_slice(body);
            let Some(expected) = hmac_sha256_hex(sec, &msg) else {
                return false;
            };
            v1s.into_iter().any(|sig| ct_eq_hex(&expected, sig))
        }
        "github" => {
            let Some(sec) = secret else {
                return false;
            };
            let Some(sig) = headers
                .get("x-hub-signature-256")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.strip_prefix("sha256="))
                .map(str::trim)
            else {
                return false;
            };
            hmac_sha256_hex(sec, body)
                .map(|expected| ct_eq_hex(&expected, sig))
                .unwrap_or(false)
        }
        _ => false,
    }
}

async fn rotate_webhook_key_impl(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: Uuid,
    workflow_id: Uuid,
    trigger_id: Option<String>,
    body: Value,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(state, headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let mode = body
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("signed")
        .to_string();
    let grace_seconds = body
        .get("graceSeconds")
        .and_then(Value::as_i64)
        .unwrap_or(86400)
        .clamp(0, 7 * 86400);
    let supplied_secret = body
        .get("secret")
        .and_then(Value::as_str)
        .map(str::to_string);

    let (key_plain, digest, secret_val): (Option<String>, Option<String>, Option<Value>) =
        if mode == "bearer" {
            let mut raw_key = [0u8; 32];
            rand::rng().fill_bytes(&mut raw_key);
            let k = hex::encode(raw_key);
            let d = hex::encode(Sha256::digest(k.as_bytes()));
            (Some(k), Some(d), None)
        } else if mode == "stripe" {
            let sec = supplied_secret.ok_or(WorkflowError::BadRequest("invalid-request"))?;
            (None, None, Some(json!({ "mode": "stripe", "secret": sec })))
        } else {
            let mut raw_key = [0u8; 32];
            rand::rng().fill_bytes(&mut raw_key);
            let k = hex::encode(raw_key);
            (
                Some(k.clone()),
                None,
                Some(json!({ "mode": mode, "secret": k })),
            )
        };

    let workflow = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let digest = digest.clone();
                let secret_val = secret_val.clone();
                let trigger_id = trigger_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_trig = qualified(&tx.schema, "tf_workflow_triggers");
                    let tid = trigger_id.unwrap_or_else(|| "webhook".to_string());
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_trig} (workflow_id, trigger_id, kind)
                                 VALUES ($1, $2, 'webhook')
                                 ON CONFLICT DO NOTHING"
                            ),
                            &[&workflow_id, &tid],
                        )
                        .await?;
                    let prev_row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT webhook_digest, webhook_secret
                                 FROM {t_trig}
                                 WHERE workflow_id = $1 AND trigger_id = $2"
                            ),
                            &[&workflow_id, &tid],
                        )
                        .await?;
                    let previous: Option<Value> = if grace_seconds > 0 {
                        prev_row.and_then(|r| {
                            let d: Option<String> = r.get("webhook_digest");
                            let s: Option<Value> = r.get("webhook_secret");
                            if let Some(d) = d {
                                Some(json!({ "mode": "bearer", "digest": d }))
                            } else {
                                s
                            }
                        })
                    } else {
                        None
                    };
                    let prev_expires = if previous.is_some() {
                        Some(Utc::now() + Duration::seconds(grace_seconds))
                    } else {
                        None
                    };
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_trig}
                                 SET webhook_digest = $3,
                                     webhook_secret = $4,
                                     webhook_previous = $5,
                                     webhook_previous_expires_at = $6
                                 WHERE workflow_id = $1 AND trigger_id = $2"
                            ),
                            &[
                                &workflow_id,
                                &tid,
                                &digest,
                                &secret_val,
                                &previous,
                                &prev_expires,
                            ],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(
                            &format!("UPDATE {t_wf} SET generation = generation + 1 WHERE id = $1"),
                            &[&workflow_id],
                        )
                        .await?;
                    load_workflow_summary(tx.tx.client(), &tx.schema, workflow_id).await
                })
            },
        )
        .await?;
    Ok(Json(json!({ "workflow": workflow, "key": key_plain })))
}

async fn revoke_previous_webhook_key_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    revoke_previous_impl(&state, &headers, workspace_id, workflow_id, None).await
}

async fn revoke_previous_trigger_webhook_key_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, trigger_id)): Path<(Uuid, Uuid, String)>,
    Json(_body): Json<Value>,
) -> Result<Json<Value>, WorkflowError> {
    if !is_valid_trigger_id(&trigger_id) {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    revoke_previous_impl(
        &state,
        &headers,
        workspace_id,
        workflow_id,
        Some(trigger_id),
    )
    .await
}

async fn revoke_previous_impl(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: Uuid,
    workflow_id: Uuid,
    trigger_id: Option<String>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(state, headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let trigger_id = trigger_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let tid = trigger_id.unwrap_or_else(|| "webhook".to_string());
                    let t_trig = qualified(&tx.schema, "tf_workflow_triggers");
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_trig}
                                 SET webhook_previous = NULL, webhook_previous_expires_at = NULL
                                 WHERE workflow_id = $1 AND trigger_id = $2"
                            ),
                            &[&workflow_id, &tid],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(
                            &format!("UPDATE {t_wf} SET generation = generation + 1 WHERE id = $1"),
                            &[&workflow_id],
                        )
                        .await?;
                    load_workflow_summary(tx.tx.client(), &tx.schema, workflow_id).await
                })
            },
        )
        .await?;
    Ok(Json(result))
}

async fn list_webhook_deliveries_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
) -> Result<Json<Value>, WorkflowError> {
    list_deliveries_impl(&state, &headers, workspace_id, workflow_id, None).await
}

async fn list_trigger_webhook_deliveries_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, trigger_id)): Path<(Uuid, Uuid, String)>,
) -> Result<Json<Value>, WorkflowError> {
    if !is_valid_trigger_id(&trigger_id) {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    list_deliveries_impl(
        &state,
        &headers,
        workspace_id,
        workflow_id,
        Some(trigger_id),
    )
    .await
}

async fn list_deliveries_impl(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: Uuid,
    workflow_id: Uuid,
    trigger_id: Option<String>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(state, headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let deliveries = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let trigger_id = trigger_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "read",
                    )
                    .await?;
                    let t_del = qualified(&tx.schema, "tf_workflow_webhook_deliveries");
                    let tid = trigger_id.unwrap_or_else(|| "webhook".to_string());
                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT id, received_at, status, outcome, request_id, body_bytes, run_id, test
                                 FROM {t_del}
                                 WHERE workflow_id = $1 AND trigger_id = $2
                                 ORDER BY received_at DESC, id DESC
                                 LIMIT 50"
                            ),
                            &[&workflow_id, &tid],
                        )
                        .await?;
                    let items: Vec<Value> = rows
                        .iter()
                        .map(|r| {
                            let received_at: DateTime<Utc> = r.get("received_at");
                            let status: i16 = r.get("status");
                            let run_id: Option<Uuid> = r.get("run_id");
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "receivedAt": received_at.to_rfc3339(),
                                "status": status as i32,
                                "outcome": r.get::<_, String>("outcome"),
                                "requestId": r.get::<_, Option<String>>("request_id"),
                                "bodyBytes": r.get::<_, Option<i32>>("body_bytes"),
                                "runStarted": run_id.is_some(),
                                "runId": run_id,
                                "test": r.get::<_, bool>("test"),
                            })
                        })
                        .collect();
                    Ok::<_, WorkflowError>(items)
                })
            },
        )
        .await?;
    Ok(Json(json!({ "available": true, "deliveries": deliveries })))
}

async fn receive_webhook_handler(
    State(state): State<AppState>,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, WorkflowError> {
    receive_webhook_impl(&state, workspace_id, workflow_id, None, &headers, &body).await
}

async fn receive_trigger_webhook_handler(
    State(state): State<AppState>,
    Path((workspace_id, workflow_id, trigger_id)): Path<(Uuid, Uuid, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, WorkflowError> {
    if !is_valid_trigger_id(&trigger_id) {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    receive_webhook_impl(
        &state,
        workspace_id,
        workflow_id,
        Some(trigger_id),
        &headers,
        &body,
    )
    .await
}

async fn receive_webhook_impl(
    state: &AppState,
    workspace_id: Uuid,
    workflow_id: Uuid,
    trigger_id: Option<String>,
    headers: &HeaderMap,
    body: &Bytes,
) -> Result<Json<Value>, WorkflowError> {
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let headers_owned = headers.clone();
    let body_vec = body.to_vec();
    let tid = trigger_id.unwrap_or_else(|| "webhook".to_string());

    let outcome = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let headers = headers_owned.clone();
                let body_vec = body_vec.clone();
                let tid = tid.clone();
                Box::pin(async move {
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_trig = qualified(&tx.schema, "tf_workflow_triggers");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let t_del = qualified(&tx.schema, "tf_workflow_webhook_deliveries");
                    let body_bytes = body_vec.len() as i32;
                    let parsed_body: Value =
                        serde_json::from_slice(&body_vec).unwrap_or_else(|_| json!({}));
                    let req_id_hdr = headers
                        .get("x-github-delivery")
                        .or_else(|| headers.get("x-request-id"))
                        .and_then(|v| v.to_str().ok())
                        .or_else(|| parsed_body.get("requestId").and_then(Value::as_str))
                        .map(|s| s.chars().take(200).collect::<String>());

                    let wf = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT active_revision, enabled, archived_at FROM {t_wf} WHERE id = $1"
                            ),
                            &[&workflow_id],
                        )
                        .await?;
                    let Some(wf) = wf else {
                        return Ok::<_, WorkflowError>(Err(WorkflowError::NotFound));
                    };
                    let enabled: bool = wf.get("enabled");
                    let active_rev: Option<Uuid> = wf.get("active_revision");
                    let archived_at: Option<DateTime<Utc>> = wf.get("archived_at");

                    let trig_row = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT enabled, webhook_digest, webhook_secret,
                                        CASE WHEN webhook_previous_expires_at > clock_timestamp() THEN webhook_previous END AS webhook_previous
                                 FROM {t_trig}
                                 WHERE workflow_id = $1 AND trigger_id = $2"
                            ),
                            &[&workflow_id, &tid],
                        )
                        .await?;
                    let Some(trig_row) = trig_row else {
                        return Ok(Err(WorkflowError::NotFound));
                    };
                    let trig_enabled: bool = trig_row.get("enabled");
                    if !enabled || archived_at.is_some() || !trig_enabled || active_rev.is_none() {
                        let del_id = Uuid::new_v4();
                        let status_code: i16 = 404;
                        let _ = tx
                            .tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_del} (id, workflow_id, trigger_id, status, outcome, request_id, body_bytes, run_id, test)
                                     VALUES ($1, $2, $3, $4, 'inactive', $5, $6, NULL, false)"
                                ),
                                &[&del_id, &workflow_id, &tid, &status_code, &req_id_hdr, &body_bytes],
                            )
                            .await;
                        return Ok(Err(WorkflowError::NotFound));
                    }

                    let now_secs = Utc::now().timestamp();
                    let cur_digest: Option<String> = trig_row.get("webhook_digest");
                    let cur_secret: Option<Value> = trig_row.get("webhook_secret");
                    let prev_key: Option<Value> = trig_row.get("webhook_previous");

                    let mut authed = false;
                    if let Some(ref d) = cur_digest {
                        authed = verify_webhook_key("bearer", Some(d.as_str()), None, &headers, &body_vec, now_secs);
                    } else if let Some(ref sv) = cur_secret {
                        let mode = sv.get("mode").and_then(Value::as_str).unwrap_or("signed");
                        let sec = sv.get("secret").and_then(Value::as_str);
                        authed = verify_webhook_key(mode, None, sec, &headers, &body_vec, now_secs);
                    }
                    if !authed && let Some(ref pv) = prev_key {
                        let mode = pv.get("mode").and_then(Value::as_str).unwrap_or("bearer");
                        let d = pv.get("digest").and_then(Value::as_str);
                        let sec = pv.get("secret").and_then(Value::as_str);
                        authed = verify_webhook_key(mode, d, sec, &headers, &body_vec, now_secs);
                    }

                    if !authed {
                        let del_id = Uuid::new_v4();
                        let status_code: i16 = 404;
                        let _ = tx
                            .tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_del} (id, workflow_id, trigger_id, status, outcome, request_id, body_bytes, run_id, test)
                                     VALUES ($1, $2, $3, $4, 'key-rejected', $5, $6, NULL, false)"
                                ),
                                &[&del_id, &workflow_id, &tid, &status_code, &req_id_hdr, &body_bytes],
                            )
                            .await;
                        return Ok(Err(WorkflowError::NotFound));
                    }

                    let rev = active_rev.unwrap();
                    let payload: Value =
                        serde_json::from_slice(&body_vec).unwrap_or_else(|_| json!({}));
                    let run_id = Uuid::new_v4();
                    let req_key = if let Some(ref rid) = req_id_hdr {
                        format!("webhook:{tid}:{rid}")
                    } else {
                        format!("webhook:{tid}:{run_id}")
                    };
                    let fired = vec![tid.clone()];
                    let actual_run_id = if let Some(existing) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id FROM {t_runs} WHERE workflow_id = $1 AND request_key = $2"
                            ),
                            &[&workflow_id, &req_key],
                        )
                        .await?
                    {
                        existing.get::<_, Uuid>("id")
                    } else {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_runs} (id, workflow_id, revision, request_key, trigger_id, fired_trigger_ids, input, status)
                                     VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued')"
                                ),
                                &[&run_id, &workflow_id, &rev, &req_key, &tid, &fired, &payload],
                            )
                            .await?;
                        let t_aud = qualified(&tx.schema, "tf_workflow_run_audience");
                        let t_mem = qualified(&tx.schema, "tf_memberships");
                        let t_grants = qualified(&tx.schema, "tf_workflow_grants");
                        let _ = tx
                            .tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {t_aud} (run_id, membership_id)
                                     SELECT $1, m.id FROM {t_mem} m
                                     WHERE m.role = 'admin' OR EXISTS(
                                       SELECT 1 FROM {t_grants} g
                                       WHERE g.workflow_id = $2 AND g.membership_id = m.id
                                     )
                                     ON CONFLICT DO NOTHING"
                                ),
                                &[&run_id, &workflow_id],
                            )
                            .await;
                        run_id
                    };
                    let del_id = Uuid::new_v4();
                    let status_code: i16 = 200;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_del} (id, workflow_id, trigger_id, status, outcome, request_id, body_bytes, run_id, test)
                                 VALUES ($1, $2, $3, $4, 'accepted', $5, $6, $7, false)"
                            ),
                            &[
                                &del_id,
                                &workflow_id,
                                &tid,
                                &status_code,
                                &req_id_hdr,
                                &body_bytes,
                                &actual_run_id,
                            ],
                        )
                        .await?;
                    Ok(Ok(actual_run_id))
                })
            },
        )
        .await?;
    let run_id = outcome?;
    dispatch_business_workflow(state, workspace_id, run_id).await;
    Ok(Json(json!({ "runId": run_id })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebhookTestBody {
    request_id: Uuid,
}

async fn test_webhook_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<WebhookTestBody>,
) -> Result<Json<Value>, WorkflowError> {
    test_webhook_impl(&state, &headers, workspace_id, workflow_id, None, body).await
}

async fn test_trigger_webhook_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id, trigger_id)): Path<(Uuid, Uuid, String)>,
    Json(body): Json<WebhookTestBody>,
) -> Result<Json<Value>, WorkflowError> {
    if !is_valid_trigger_id(&trigger_id) {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    test_webhook_impl(
        &state,
        &headers,
        workspace_id,
        workflow_id,
        Some(trigger_id),
        body,
    )
    .await
}

async fn test_webhook_impl(
    state: &AppState,
    headers: &HeaderMap,
    workspace_id: Uuid,
    workflow_id: Uuid,
    trigger_id: Option<String>,
    body: WebhookTestBody,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(state, headers).await?;
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let (run_id, reused) = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let trigger_id = trigger_id.clone();
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        workflow_id,
                        "manage",
                    )
                    .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let t_del = qualified(&tx.schema, "tf_workflow_webhook_deliveries");
                    let t_trig = qualified(&tx.schema, "tf_workflow_triggers");
                    let wf = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT active_revision, enabled FROM {t_wf} WHERE id = $1"),
                            &[&workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    let enabled: bool = wf.get("enabled");
                    let active_rev: Option<Uuid> = wf.get("active_revision");
                    if !enabled {
                        return Err(WorkflowError::Conflict("workflow-not-active"));
                    }
                    let rev = active_rev.ok_or(WorkflowError::Conflict("workflow-not-active"))?;
                    let tid = trigger_id.unwrap_or_else(|| "webhook".to_string());
                    let req_key = format!("webhook:test:{}", body.request_id);
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id FROM {t_runs} WHERE workflow_id = $1 AND request_key = $2"
                            ),
                            &[&workflow_id, &req_key],
                        )
                        .await?
                    {
                        return Ok((prev.get::<_, Uuid>("id"), true));
                    }
                    let run_id = Uuid::new_v4();
                    let fired = vec![tid.clone()];
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_runs} (id, workflow_id, revision, request_key, membership_id, trigger_id, fired_trigger_ids, input, status)
                                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'queued')"
                            ),
                            &[
                                &run_id,
                                &workflow_id,
                                &rev,
                                &req_key,
                                &actor.membership_id,
                                &tid,
                                &fired,
                                &json!({ "test": true }),
                            ],
                        )
                        .await?;
                    let t_aud = qualified(&tx.schema, "tf_workflow_run_audience");
                    let _ = tx
                        .tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_aud} (run_id, membership_id)
                                 VALUES ($1, $2)
                                 ON CONFLICT DO NOTHING"
                            ),
                            &[&run_id, &actor.membership_id],
                        )
                        .await;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_trig} (workflow_id, trigger_id, kind)
                                 VALUES ($1, $2, 'webhook')
                                 ON CONFLICT DO NOTHING"
                            ),
                            &[&workflow_id, &tid],
                        )
                        .await?;
                    let del_id = Uuid::new_v4();
                    let status_code: i16 = 200;
                    let req_id_str = body.request_id.to_string();
                    let body_bytes: i32 = 13;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_del} (id, workflow_id, trigger_id, status, outcome, request_id, body_bytes, run_id, test)
                                 VALUES ($1, $2, $3, $4, 'accepted', $5, $6, $7, true)"
                            ),
                            &[
                                &del_id,
                                &workflow_id,
                                &tid,
                                &status_code,
                                &req_id_str,
                                &body_bytes,
                                &run_id,
                            ],
                        )
                        .await?;
                    Ok::<_, WorkflowError>((run_id, false))
                })
            },
        )
        .await?;
    dispatch_business_workflow(state, workspace_id, run_id).await;
    Ok(Json(json!({ "runId": run_id, "reused": reused })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EmitEventBody {
    name: String,
    request_id: Uuid,
    #[serde(default)]
    input: Value,
}

async fn emit_workflow_event_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id, workflow_id)): Path<(Uuid, Uuid)>,
    Json(body): Json<EmitEventBody>,
) -> Result<Json<Value>, WorkflowError> {
    let user = extract_user(&state, &headers).await?;
    if body.name.is_empty() || body.name.len() > 48 {
        return Err(WorkflowError::BadRequest("invalid-request"));
    }
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(WorkflowError::Unavailable)?;
    let user_id = user.id.clone();

    let run_id = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let name = body.name.clone();
                let input = if body.input.is_null() {
                    json!({})
                } else {
                    body.input.clone()
                };
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id, LockMode::Read)
                            .await?;
                    require_workflow_access(tx.tx.client(), &tx.schema, &actor, workflow_id, "run")
                        .await?;
                    let t_wf = qualified(&tx.schema, "tf_workflows");
                    let t_runs = qualified(&tx.schema, "tf_workflow_runs");
                    let wf = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!("SELECT active_revision, enabled FROM {t_wf} WHERE id = $1"),
                            &[&workflow_id],
                        )
                        .await?
                        .ok_or(WorkflowError::NotFound)?;
                    let enabled: bool = wf.get("enabled");
                    let active_rev: Option<Uuid> = wf.get("active_revision");
                    if !enabled {
                        return Err(WorkflowError::Conflict("workflow-not-active"));
                    }
                    let rev = active_rev.ok_or(WorkflowError::Conflict("workflow-not-active"))?;
                    let req_key = format!("event:{name}:{}", body.request_id);
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT id FROM {t_runs} WHERE workflow_id = $1 AND request_key = $2"
                            ),
                            &[&workflow_id, &req_key],
                        )
                        .await?
                    {
                        return Ok(prev.get::<_, Uuid>("id"));
                    }
                    let run_id = Uuid::new_v4();
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_runs} (id, workflow_id, revision, request_key, membership_id, input, status)
                                 VALUES ($1, $2, $3, $4, $5, $6, 'queued')"
                            ),
                            &[
                                &run_id,
                                &workflow_id,
                                &rev,
                                &req_key,
                                &actor.membership_id,
                                &json!({ "event": name, "payload": input }),
                            ],
                        )
                        .await?;
                    Ok::<_, WorkflowError>(run_id)
                })
            },
        )
        .await?;
    dispatch_business_workflow(&state, workspace_id, run_id).await;
    Ok(Json(json!({ "runId": run_id })))
}
