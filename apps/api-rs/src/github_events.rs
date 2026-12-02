use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use deadpool_postgres::Pool;
use hmac::{Hmac, Mac};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::sync::Arc;
use subtle::ConstantTimeEq;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

use crate::app::AppState;

const GITHUB_WEBHOOK_BODY_LIMIT: usize = 25 * 1024 * 1024;
const MAXIMUM_PENDING: i32 = 10_000;
const PENDING_HOURS: i32 = 1;
const REPOSITORY_LIMIT: usize = 1000;
const FAN_OUT_LIMIT: i64 = 100;
const WORKSPACE_PENDING_LIMIT: i64 = 1000;

const GITHUB_KNOWLEDGE_EVENTS: &[&str] = &[
    "push",
    "issues",
    "issue_comment",
    "pull_request",
    "pull_request_review",
    "pull_request_review_comment",
    "discussion",
    "discussion_comment",
    "repository",
    "installation",
    "installation_repositories",
];

const REPOSITORY_ACTIONS: &[&str] = &[
    "renamed",
    "deleted",
    "transferred",
    "privatized",
    "publicized",
    "edited",
    "archived",
];

const GITHUB_WORKFLOW_EVENTS: &[&str] = &[
    "star",
    "watch",
    "issues",
    "issue_comment",
    "pull_request",
    "push",
    "release",
];

type HmacSha256 = Hmac<Sha256>;

struct GitHubWebhookConfig {
    app_id: String,
    signing_secret: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum GitHubKnowledgeTrigger {
    Changed {
        repositories: Vec<String>,
        all: bool,
    },
    Ignored(&'static str),
    Rejected(&'static str),
}

struct VerifiedDelivery {
    delivery_id: Uuid,
    event: String,
    body_digest: String,
    body: Value,
}

struct DeliveryReceipt {
    delivery_id: Uuid,
    status: String,
    reason: Option<String>,
    duplicate: bool,
}

struct SubscriptionRow {
    workspace_id: Uuid,
    workflow_id: Uuid,
    revision: Uuid,
    generation: i32,
}

enum EventError {
    Status(StatusCode, &'static str),
    Internal(String),
}

impl IntoResponse for EventError {
    fn into_response(self) -> Response {
        match self {
            EventError::Status(status, code) => {
                (status, Json(json!({ "error": code }))).into_response()
            }
            EventError::Internal(msg) => {
                tracing::error!(error = %msg, "github webhook handling failed");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "internal-error" })),
                )
                    .into_response()
            }
        }
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/github/events",
            post(handle_github_events).layer(DefaultBodyLimit::max(GITHUB_WEBHOOK_BODY_LIMIT)),
        )
        .route(
            "/v1/github/knowledge/events",
            post(handle_github_knowledge_events)
                .layer(DefaultBodyLimit::max(GITHUB_WEBHOOK_BODY_LIMIT)),
        )
}

fn load_webhook_config() -> Option<GitHubWebhookConfig> {
    let app_id = std::env::var("GITHUB_WEBHOOK_APP_ID").ok()?;
    let app_id = app_id.trim().to_string();
    let signing_secret = std::env::var("GITHUB_WEBHOOK_SECRET").ok()?;
    if !is_valid_numeric_id(&app_id, 16) {
        return None;
    }
    if !(32..=4096).contains(&signing_secret.len()) {
        return None;
    }
    Some(GitHubWebhookConfig {
        app_id,
        signing_secret,
    })
}

fn is_valid_numeric_id(value: &str, max_len: usize) -> bool {
    if value.is_empty() || value.len() > max_len {
        return false;
    }
    let bytes = value.as_bytes();
    bytes[0] >= b'1' && bytes[0] <= b'9' && bytes.iter().all(|b| b.is_ascii_digit())
}

fn is_valid_event_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let first = values.next()?;
    if values.next().is_some() {
        return None;
    }
    first.to_str().ok().map(str::trim)
}

pub fn verify_github_signature(secret: &str, raw: &[u8], signature_header: &str) -> bool {
    let Some(hex_part) = signature_header.strip_prefix("sha256=") else {
        return false;
    };
    if hex_part.len() != 64
        || !hex_part
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return false;
    }
    let Ok(provided) = hex::decode(hex_part) else {
        return false;
    };
    let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(raw);
    let expected = mac.finalize().into_bytes();
    expected.as_slice().ct_eq(provided.as_slice()).into()
}

fn read_github_delivery(
    secret: &str,
    expected_app_id: &str,
    headers: &HeaderMap,
    raw: &[u8],
) -> Result<VerifiedDelivery, EventError> {
    let signature = header_str(headers, "x-hub-signature-256").ok_or(EventError::Status(
        StatusCode::UNAUTHORIZED,
        "github-signature-invalid",
    ))?;
    if !verify_github_signature(secret, raw, signature) {
        return Err(EventError::Status(
            StatusCode::UNAUTHORIZED,
            "github-signature-invalid",
        ));
    }

    let target_type = header_str(headers, "x-github-hook-installation-target-type").ok_or(
        EventError::Status(StatusCode::UNAUTHORIZED, "github-app-mismatch"),
    )?;
    let target_id = header_str(headers, "x-github-hook-installation-target-id").ok_or(
        EventError::Status(StatusCode::UNAUTHORIZED, "github-app-mismatch"),
    )?;
    if target_type != "integration" || target_id != expected_app_id {
        return Err(EventError::Status(
            StatusCode::UNAUTHORIZED,
            "github-app-mismatch",
        ));
    }

    let delivery_raw = header_str(headers, "x-github-delivery").ok_or(EventError::Status(
        StatusCode::BAD_REQUEST,
        "github-delivery-invalid",
    ))?;
    let delivery_id = Uuid::parse_str(delivery_raw)
        .map_err(|_| EventError::Status(StatusCode::BAD_REQUEST, "github-delivery-invalid"))?;

    let event = header_str(headers, "x-github-event")
        .filter(|v| is_valid_event_name(v))
        .ok_or(EventError::Status(
            StatusCode::BAD_REQUEST,
            "github-event-invalid",
        ))?
        .to_string();

    let body: Value = serde_json::from_slice(raw)
        .map_err(|_| EventError::Status(StatusCode::BAD_REQUEST, "github-payload-invalid"))?;
    if !body.is_object() {
        return Err(EventError::Status(
            StatusCode::BAD_REQUEST,
            "github-payload-invalid",
        ));
    }

    let body_digest = hex::encode(Sha256::digest(raw));
    Ok(VerifiedDelivery {
        delivery_id,
        event,
        body_digest,
        body,
    })
}

fn extract_repo_id(obj: &Value) -> Option<String> {
    let id_val = obj.get("id")?;
    if let Some(n) = id_val.as_u64() {
        if n > 0 {
            return Some(n.to_string());
        }
    } else if let Some(s) = id_val.as_str()
        && is_valid_numeric_id(s, 20)
    {
        return Some(s.to_string());
    }
    None
}

fn changed_repositories(ids: Vec<String>) -> GitHubKnowledgeTrigger {
    let mut seen = HashSet::new();
    let mut unique = Vec::new();
    for id in ids {
        if is_valid_numeric_id(&id, 20) && seen.insert(id.clone()) {
            unique.push(id);
        }
    }
    if unique.is_empty() {
        return GitHubKnowledgeTrigger::Ignored("no-repository");
    }
    if unique.len() > REPOSITORY_LIMIT {
        GitHubKnowledgeTrigger::Changed {
            repositories: Vec::new(),
            all: true,
        }
    } else {
        GitHubKnowledgeTrigger::Changed {
            repositories: unique,
            all: false,
        }
    }
}

pub fn github_knowledge_trigger(event: &str, body: &Value) -> GitHubKnowledgeTrigger {
    if event == "ping" {
        return GitHubKnowledgeTrigger::Ignored("ping");
    }
    if !GITHUB_KNOWLEDGE_EVENTS.contains(&event) {
        return GitHubKnowledgeTrigger::Ignored("unsupported-event");
    }
    if event == "push" {
        let Some(ref_str) = body.get("ref").and_then(|v| v.as_str()) else {
            return GitHubKnowledgeTrigger::Rejected("payload-invalid");
        };
        let Some(repo) = body.get("repository") else {
            return GitHubKnowledgeTrigger::Rejected("payload-invalid");
        };
        let Some(repo_id) = extract_repo_id(repo) else {
            return GitHubKnowledgeTrigger::Rejected("payload-invalid");
        };
        let default_branch = repo.get("default_branch").and_then(|v| v.as_str());
        if default_branch.is_none_or(|branch| ref_str != format!("refs/heads/{branch}")) {
            return GitHubKnowledgeTrigger::Ignored("non-default-branch");
        }
        return changed_repositories(vec![repo_id]);
    }
    if event == "installation" {
        let mut ids = Vec::new();
        if let Some(repos) = body.get("repositories") {
            let Some(arr) = repos.as_array() else {
                return GitHubKnowledgeTrigger::Rejected("payload-invalid");
            };
            for r in arr {
                let Some(id) = extract_repo_id(r) else {
                    return GitHubKnowledgeTrigger::Rejected("payload-invalid");
                };
                ids.push(id);
            }
        }
        return changed_repositories(ids);
    }
    if event == "installation_repositories" {
        let mut ids = Vec::new();
        for key in ["repositories_added", "repositories_removed"] {
            if let Some(repos) = body.get(key) {
                let Some(arr) = repos.as_array() else {
                    return GitHubKnowledgeTrigger::Rejected("payload-invalid");
                };
                for r in arr {
                    let Some(id) = extract_repo_id(r) else {
                        return GitHubKnowledgeTrigger::Rejected("payload-invalid");
                    };
                    ids.push(id);
                }
            }
        }
        return changed_repositories(ids);
    }
    if event == "repository" {
        let action = body.get("action").and_then(|v| v.as_str()).unwrap_or("");
        if !REPOSITORY_ACTIONS.contains(&action) {
            return GitHubKnowledgeTrigger::Ignored("unsupported-action");
        }
    }
    let Some(repo) = body.get("repository") else {
        return GitHubKnowledgeTrigger::Rejected("payload-invalid");
    };
    let Some(repo_id) = extract_repo_id(repo) else {
        return GitHubKnowledgeTrigger::Rejected("payload-invalid");
    };
    changed_repositories(vec![repo_id])
}

async fn handle_github_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    raw: Bytes,
) -> Result<Response, EventError> {
    accept_github_webhook(state, headers, raw, true).await
}

async fn handle_github_knowledge_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    raw: Bytes,
) -> Result<Response, EventError> {
    accept_github_webhook(state, headers, raw, false).await
}

async fn accept_github_webhook(
    state: AppState,
    headers: HeaderMap,
    raw: Bytes,
    keep_body_and_fan_out: bool,
) -> Result<Response, EventError> {
    let cfg = load_webhook_config().ok_or(EventError::Status(
        StatusCode::SERVICE_UNAVAILABLE,
        "github-events-unavailable",
    ))?;
    let pool = state.pool.clone().ok_or(EventError::Status(
        StatusCode::SERVICE_UNAVAILABLE,
        "github-events-unavailable",
    ))?;

    let delivery = read_github_delivery(&cfg.signing_secret, &cfg.app_id, &headers, &raw)?;
    let trigger = github_knowledge_trigger(&delivery.event, &delivery.body);

    let receipt = record_delivery(
        &pool,
        &cfg.app_id,
        &delivery,
        &trigger,
        keep_body_and_fan_out,
    )
    .await?;

    if keep_body_and_fan_out
        && receipt.status != "rejected"
        && let Some(runtime) = state.workspace_runtime.clone()
    {
        let fan_pool = pool.clone();
        let event_name = delivery.event.clone();
        let delivery_id = receipt.delivery_id;
        let body = delivery.body.clone();
        tokio::spawn(async move {
            if let Err(err) =
                fan_out_github_workflow_event(&fan_pool, &runtime, &event_name, delivery_id, &body)
                    .await
            {
                tracing::warn!(
                    event = %event_name,
                    delivery_id = %delivery_id,
                    error = %err,
                    "github workflow fan-out failed"
                );
            }
        });
    }

    Ok((
        StatusCode::ACCEPTED,
        Json(json!({
            "deliveryId": receipt.delivery_id.to_string(),
            "status": receipt.status,
            "reason": receipt.reason,
            "duplicate": receipt.duplicate,
        })),
    )
        .into_response())
}

async fn record_delivery(
    pool: &Pool,
    app_id: &str,
    delivery: &VerifiedDelivery,
    trigger: &GitHubKnowledgeTrigger,
    keep_body: bool,
) -> Result<DeliveryReceipt, EventError> {
    let mut client = pool
        .get()
        .await
        .map_err(|e| EventError::Internal(e.to_string()))?;
    let tx = client
        .transaction()
        .await
        .map_err(|e| EventError::Internal(e.to_string()))?;

    tx.execute("SET LOCAL statement_timeout = 5000", &[])
        .await
        .map_err(|e| EventError::Internal(e.to_string()))?;
    tx.execute("SET LOCAL lock_timeout = 1000", &[])
        .await
        .map_err(|e| EventError::Internal(e.to_string()))?;

    if matches!(trigger, GitHubKnowledgeTrigger::Changed { .. }) {
        let lock_key = format!("github-event-inbox:{app_id}");
        tx.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
            &[&lock_key],
        )
        .await
        .map_err(|e| EventError::Internal(e.to_string()))?;
    }

    tx.execute(
        "INSERT INTO app.github_event_policy(app_id, maximum_pending) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        &[&app_id, &MAXIMUM_PENDING],
    )
    .await
    .map_err(|e| EventError::Internal(e.to_string()))?;

    if let Some(existing) = tx
        .query_opt(
            "SELECT delivery_id, body_digest, event_name, status, reason
             FROM app.github_event_deliveries
             WHERE app_id = $1 AND delivery_id = $2",
            &[&app_id, &delivery.delivery_id],
        )
        .await
        .map_err(|e| EventError::Internal(e.to_string()))?
    {
        let existing_digest: String = existing.get("body_digest");
        let existing_event: String = existing.get("event_name");
        if existing_digest != delivery.body_digest || existing_event != delivery.event {
            return Err(EventError::Status(
                StatusCode::CONFLICT,
                "delivery-conflict",
            ));
        }
        tx.commit()
            .await
            .map_err(|e| EventError::Internal(e.to_string()))?;
        return Ok(DeliveryReceipt {
            delivery_id: existing.get("delivery_id"),
            status: existing.get("status"),
            reason: existing.get("reason"),
            duplicate: true,
        });
    }

    let (mut status, mut reason): (&str, Option<&str>) = match trigger {
        GitHubKnowledgeTrigger::Changed { .. } => ("pending", None),
        GitHubKnowledgeTrigger::Ignored(r) => ("ignored", Some(*r)),
        GitHubKnowledgeTrigger::Rejected(r) => ("rejected", Some(*r)),
    };

    if status == "pending" {
        let policy_row = tx
            .query_one(
                "SELECT p.maximum_pending,
                        (SELECT count(*)::int
                         FROM app.github_event_deliveries d
                         WHERE d.app_id = p.app_id
                           AND d.status = 'pending'
                           AND d.expires_at > clock_timestamp()) AS pending
                 FROM app.github_event_policy p
                 WHERE p.app_id = $1",
                &[&app_id],
            )
            .await
            .map_err(|e| EventError::Internal(e.to_string()))?;
        let max_pending: i32 = policy_row.get("maximum_pending");
        let pending: i32 = policy_row.get("pending");
        if pending >= max_pending {
            status = "rejected";
            reason = Some("capacity-exceeded");
        }
    }

    let inserted = tx
        .query_opt(
            "INSERT INTO app.github_event_deliveries
                (app_id, delivery_id, body_digest, event_name, status, reason, received_at, expires_at)
             SELECT $1, $2, $3, $4, $5, $6, at, at + $7::integer * interval '1 hour'
             FROM (SELECT clock_timestamp() AS at) time
             ON CONFLICT (app_id, delivery_id) DO NOTHING
             RETURNING delivery_id, body_digest, event_name, status, reason",
            &[
                &app_id,
                &delivery.delivery_id,
                &delivery.body_digest,
                &delivery.event,
                &status,
                &reason,
                &PENDING_HOURS,
            ],
        )
        .await
        .map_err(|e| EventError::Internal(e.to_string()))?;

    let Some(saved) = inserted else {
        let winner = tx
            .query_one(
                "SELECT delivery_id, body_digest, event_name, status, reason
                 FROM app.github_event_deliveries
                 WHERE app_id = $1 AND delivery_id = $2",
                &[&app_id, &delivery.delivery_id],
            )
            .await
            .map_err(|e| EventError::Internal(e.to_string()))?;
        let winner_digest: String = winner.get("body_digest");
        let winner_event: String = winner.get("event_name");
        if winner_digest != delivery.body_digest || winner_event != delivery.event {
            return Err(EventError::Status(
                StatusCode::CONFLICT,
                "delivery-conflict",
            ));
        }
        tx.commit()
            .await
            .map_err(|e| EventError::Internal(e.to_string()))?;
        return Ok(DeliveryReceipt {
            delivery_id: winner.get("delivery_id"),
            status: winner.get("status"),
            reason: winner.get("reason"),
            duplicate: true,
        });
    };

    if status == "pending"
        && let GitHubKnowledgeTrigger::Changed { repositories, all } = trigger
    {
        let envelope = json!({
            "repositories": repositories,
            "all": all,
        });
        tx.execute(
            "INSERT INTO app.github_event_payloads(app_id, delivery_id, envelope) VALUES ($1, $2, $3)",
            &[&app_id, &delivery.delivery_id, &envelope],
        )
        .await
        .map_err(|e| EventError::Internal(e.to_string()))?;
    }

    if keep_body && status != "rejected" {
        tx.execute(
            "INSERT INTO app.github_event_bodies(app_id, delivery_id, body) VALUES ($1, $2, $3)",
            &[&app_id, &delivery.delivery_id, &delivery.body],
        )
        .await
        .map_err(|e| EventError::Internal(e.to_string()))?;
    }

    tx.commit()
        .await
        .map_err(|e| EventError::Internal(e.to_string()))?;

    Ok(DeliveryReceipt {
        delivery_id: saved.get("delivery_id"),
        status: saved.get("status"),
        reason: saved.get("reason"),
        duplicate: false,
    })
}

async fn fan_out_github_workflow_event(
    pool: &Pool,
    runtime: &Arc<WorkspaceRuntime>,
    event: &str,
    delivery_id: Uuid,
    body: &Value,
) -> Result<(), String> {
    if !GITHUB_WORKFLOW_EVENTS.contains(&event) {
        return Ok(());
    }
    let Some(repo) = body.get("repository").and_then(|v| v.as_object()) else {
        return Ok(());
    };
    let Some(repo_num) = repo.get("id").and_then(|v| v.as_u64()).filter(|n| *n > 0) else {
        return Ok(());
    };
    let repository_id = repo_num.to_string();
    let owner_id = repo
        .get("owner")
        .and_then(|v| v.as_object())
        .and_then(|o| o.get("id"))
        .and_then(|v| v.as_u64())
        .filter(|n| *n > 0)
        .map(|n| n.to_string())
        .unwrap_or_default();
    let action = body
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let client = pool.get().await.map_err(|e| e.to_string())?;
    let rows = client
        .query(
            "WITH matched AS (
                SELECT workspace_id, workflow_id, trigger_id
                FROM app.github_workflow_subscription_repositories
                WHERE repository_id = $1
                UNION
                SELECT workspace_id, workflow_id, trigger_id
                FROM app.github_workflow_subscriptions
                WHERE include_future AND organization_id = $2
            )
            SELECT DISTINCT s.workspace_id, s.workflow_id, s.revision, s.generation
            FROM matched m
            JOIN app.github_workflow_subscriptions s USING (workspace_id, workflow_id, trigger_id)
            WHERE EXISTS (
                SELECT 1
                FROM jsonb_array_elements(s.events) e
                WHERE e->>'event' = $3
                  AND (NOT e ? 'actions' OR e->'actions' ? $4::text)
            )
            ORDER BY s.workspace_id, s.workflow_id
            LIMIT $5",
            &[&repository_id, &owner_id, &event, &action, &FAN_OUT_LIMIT],
        )
        .await
        .map_err(|e| e.to_string())?;

    if rows.is_empty() {
        return Ok(());
    }

    let subscriptions: Vec<SubscriptionRow> = rows
        .into_iter()
        .map(|r| SubscriptionRow {
            workspace_id: r.get("workspace_id"),
            workflow_id: r.get("workflow_id"),
            revision: r.get("revision"),
            generation: r.get("generation"),
        })
        .collect();

    let payload = github_workflow_payload(event, body);
    let delivery_key = delivery_id.to_string();
    let mut failures = Vec::new();

    for sub in subscriptions {
        let ws_str = sub.workspace_id.to_string();
        let workflow_id = sub.workflow_id;
        let revision = sub.revision;
        let generation = sub.generation;
        let delivery_key_c = delivery_key.clone();
        let payload_c = payload.clone();
        let repo_id_c = repository_id.clone();
        let owner_id_c = owner_id.clone();
        let event_c = event.to_string();
        let action_c = action.clone();

        let tx_result = runtime
            .transaction(
                &ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let workflows = qualified(&tx.schema, "tf_workflows");
                        let revisions = qualified(&tx.schema, "tf_workflow_revisions");
                        let triggers = qualified(&tx.schema, "tf_workflow_triggers");
                        let events = qualified(&tx.schema, "tf_provider_events");
                        let repositories = qualified(&tx.schema, "tf_knowledge_github_repositories");

                        if !owner_id_c.is_empty() {
                            tx.tx
                                .execute(
                                    &format!(
                                        "UPDATE {repositories} r
                                         SET owner_id = $2
                                         FROM (
                                             SELECT source_id
                                             FROM {repositories}
                                             WHERE repository_id = $1 AND owner_id IS NULL
                                             ORDER BY source_id
                                             FOR UPDATE SKIP LOCKED
                                         ) c
                                         WHERE r.source_id = c.source_id AND r.repository_id = $1"
                                    ),
                                    &[&repo_id_c, &owner_id_c],
                                )
                                .await?;
                        }

                        tx.tx
                            .execute(
                                &format!(
                                    "INSERT INTO {events}
                                        (workflow_id, revision, trigger_id, fired_trigger_ids, event_key, payload, github_repository_id)
                                     SELECT w.id, w.active_revision, m.ids[1], m.ids, $3, $4, $6
                                     FROM {workflows} w
                                     JOIN {revisions} d ON d.workflow_id = w.id AND d.id = w.active_revision
                                     CROSS JOIN LATERAL (
                                         SELECT array_agg(t.value->>'id' ORDER BY t.ordinality) AS ids
                                         FROM jsonb_array_elements(d.definition->'triggers') WITH ORDINALITY t
                                         JOIN {triggers} s
                                           ON s.workflow_id = w.id
                                          AND s.trigger_id = t.value->>'id'
                                          AND s.enabled
                                         WHERE t.value->>'kind' = 'github'
                                           AND (
                                               CASE
                                                   WHEN jsonb_typeof(t.value->'repositories') = 'array'
                                                   THEN t.value->'repositories' ? $6
                                                   ELSE t.value->'repositories'->>'organizationId' = $7
                                               END
                                           )
                                           AND EXISTS (
                                               SELECT 1
                                               FROM jsonb_array_elements(t.value->'events') e
                                               WHERE e->>'event' = $8
                                                 AND (NOT e ? 'actions' OR e->'actions' ? $9::text)
                                           )
                                     ) m
                                     WHERE w.id = $1
                                       AND w.enabled
                                       AND w.active_revision = $2
                                       AND m.ids IS NOT NULL
                                       AND NOT EXISTS (
                                           SELECT 1
                                           FROM {events} e
                                           WHERE e.workflow_id = $1
                                             AND e.revision = $2
                                             AND e.event_key = $3
                                       )
                                       AND (
                                           SELECT count(*)
                                           FROM {events} e
                                           WHERE e.workflow_id = $1
                                             AND e.revision = $2
                                             AND NOT e.admitted
                                       ) < $5
                                     ON CONFLICT DO NOTHING"
                                ),
                                &[
                                    &workflow_id,
                                    &revision,
                                    &delivery_key_c,
                                    &payload_c,
                                    &WORKSPACE_PENDING_LIMIT,
                                    &repo_id_c,
                                    &owner_id_c,
                                    &event_c,
                                    &action_c,
                                ],
                            )
                            .await?;

                        let wf_row = tx
                            .tx
                            .query_opt(
                                &format!(
                                    "SELECT (enabled AND active_revision = $2) AS live, generation
                                     FROM {workflows}
                                     WHERE id = $1"
                                ),
                                &[&workflow_id, &revision],
                            )
                            .await?;

                        let stopped = match wf_row {
                            None => true,
                            Some(row) => {
                                let live: bool = row.get("live");
                                let current_gen: i32 = row.get("generation");
                                !live && current_gen >= generation
                            }
                        };
                        Ok(stopped)
                    })
                },
            )
            .await;

        match tx_result {
            Ok(stopped) => {
                if stopped {
                    let _ = client
                        .execute(
                            "DELETE FROM app.github_workflow_subscriptions
                             WHERE workspace_id = $1 AND workflow_id = $2 AND generation = $3",
                            &[&sub.workspace_id, &sub.workflow_id, &sub.generation],
                        )
                        .await;
                }
            }
            Err(err) => {
                failures.push(format!("{}/{}: {err}", sub.workspace_id, sub.workflow_id));
            }
        }
    }

    if !failures.is_empty() {
        return Err(failures.join("; "));
    }
    Ok(())
}

fn clean_text(value: Option<&Value>, max_chars: usize) -> Value {
    let Some(s) = value.and_then(|v| v.as_str()) else {
        return Value::Null;
    };
    let cleaned: String = s.chars().filter(|c| *c != '\0').take(max_chars).collect();
    Value::String(cleaned)
}

fn json_number(value: Option<&Value>) -> Value {
    match value {
        Some(Value::Number(n)) => Value::Number(n.clone()),
        _ => Value::Null,
    }
}

fn json_bool(value: Option<&Value>) -> Value {
    match value {
        Some(Value::Bool(b)) => Value::Bool(*b),
        _ => Value::Null,
    }
}

pub fn github_workflow_payload(event: &str, body: &Value) -> Value {
    let repo = body.get("repository");
    let sender = body.get("sender");
    let mut map = Map::new();
    map.insert("event".into(), Value::String(event.to_string()));
    map.insert("action".into(), clean_text(body.get("action"), 64));
    map.insert(
        "repository".into(),
        clean_text(repo.and_then(|r| r.get("full_name")), 140),
    );
    map.insert(
        "repositoryPrivate".into(),
        json_bool(repo.and_then(|r| r.get("private"))),
    );
    map.insert(
        "sender".into(),
        clean_text(sender.and_then(|s| s.get("login")), 64),
    );
    map.insert(
        "senderUrl".into(),
        clean_text(sender.and_then(|s| s.get("html_url")), 512),
    );

    match event {
        "star" => {
            map.insert("starredAt".into(), clean_text(body.get("starred_at"), 64));
            map.insert(
                "stars".into(),
                json_number(repo.and_then(|r| r.get("stargazers_count"))),
            );
        }
        "watch" => {
            map.insert(
                "stars".into(),
                json_number(repo.and_then(|r| r.get("stargazers_count"))),
            );
        }
        "issues" => {
            let issue = body.get("issue");
            map.insert(
                "issue".into(),
                json!({
                    "number": json_number(issue.and_then(|i| i.get("number"))),
                    "title": clean_text(issue.and_then(|i| i.get("title")), 512),
                    "url": clean_text(issue.and_then(|i| i.get("html_url")), 512),
                    "state": clean_text(issue.and_then(|i| i.get("state")), 32),
                    "body": clean_text(issue.and_then(|i| i.get("body")), 4000),
                }),
            );
        }
        "issue_comment" => {
            let issue = body.get("issue");
            let comment = body.get("comment");
            map.insert(
                "issue".into(),
                json!({
                    "number": json_number(issue.and_then(|i| i.get("number"))),
                    "title": clean_text(issue.and_then(|i| i.get("title")), 512),
                    "url": clean_text(issue.and_then(|i| i.get("html_url")), 512),
                    "pullRequest": issue.and_then(|i| i.get("pull_request")).is_some(),
                }),
            );
            map.insert(
                "comment".into(),
                json!({
                    "url": clean_text(comment.and_then(|c| c.get("html_url")), 512),
                    "body": clean_text(comment.and_then(|c| c.get("body")), 4000),
                }),
            );
        }
        "pull_request" => {
            let pull = body.get("pull_request");
            map.insert(
                "pullRequest".into(),
                json!({
                    "number": json_number(pull.and_then(|p| p.get("number"))),
                    "title": clean_text(pull.and_then(|p| p.get("title")), 512),
                    "url": clean_text(pull.and_then(|p| p.get("html_url")), 512),
                    "state": clean_text(pull.and_then(|p| p.get("state")), 32),
                    "draft": json_bool(pull.and_then(|p| p.get("draft"))),
                    "merged": json_bool(pull.and_then(|p| p.get("merged"))),
                    "body": clean_text(pull.and_then(|p| p.get("body")), 4000),
                    "base": clean_text(pull.and_then(|p| p.get("base")).and_then(|b| b.get("ref")), 256),
                    "head": clean_text(pull.and_then(|p| p.get("head")).and_then(|h| h.get("ref")), 256),
                }),
            );
        }
        "push" => {
            map.insert("ref".into(), clean_text(body.get("ref"), 256));
            map.insert("before".into(), clean_text(body.get("before"), 64));
            map.insert("after".into(), clean_text(body.get("after"), 64));
            map.insert("compare".into(), clean_text(body.get("compare"), 512));
            let commits_len = body
                .get("commits")
                .and_then(|c| c.as_array())
                .map(|a| Value::from(a.len()))
                .unwrap_or(Value::Null);
            map.insert("commits".into(), commits_len);
            let head_commit = match body.get("head_commit") {
                None | Some(Value::Null) => Value::Null,
                Some(head) => json!({
                    "id": clean_text(head.get("id"), 64),
                    "message": clean_text(head.get("message"), 4000),
                    "url": clean_text(head.get("url"), 512),
                }),
            };
            map.insert("headCommit".into(), head_commit);
        }
        "release" => {
            let release = body.get("release");
            map.insert(
                "release".into(),
                json!({
                    "tagName": clean_text(release.and_then(|r| r.get("tag_name")), 256),
                    "name": clean_text(release.and_then(|r| r.get("name")), 512),
                    "url": clean_text(release.and_then(|r| r.get("html_url")), 512),
                    "prerelease": json_bool(release.and_then(|r| r.get("prerelease"))),
                    "draft": json_bool(release.and_then(|r| r.get("draft"))),
                    "body": clean_text(release.and_then(|r| r.get("body")), 4000),
                }),
            );
        }
        _ => {}
    }

    Value::Object(map)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sign(secret: &str, body: &[u8]) -> String {
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(body);
        format!("sha256={}", hex::encode(mac.finalize().into_bytes()))
    }

    #[test]
    fn verifies_valid_and_invalid_github_signatures() {
        let secret = "0123456789abcdef0123456789abcdef";
        let body = br#"{"action":"opened"}"#;
        let sig = sign(secret, body);
        assert!(verify_github_signature(secret, body, &sig));
        assert!(!verify_github_signature(
            secret,
            br#"{"action":"closed"}"#,
            &sig
        ));
        assert!(!verify_github_signature(secret, body, &sig.to_uppercase()));
        assert!(!verify_github_signature(secret, body, "sha1=deadbeef"));
    }

    #[test]
    fn classifies_github_knowledge_triggers() {
        assert_eq!(
            github_knowledge_trigger("ping", &json!({})),
            GitHubKnowledgeTrigger::Ignored("ping")
        );
        assert_eq!(
            github_knowledge_trigger("star", &json!({"repository": {"id": 42}})),
            GitHubKnowledgeTrigger::Ignored("unsupported-event")
        );
        assert_eq!(
            github_knowledge_trigger(
                "push",
                &json!({"ref": "refs/heads/main", "repository": {"id": 42, "default_branch": "main"}})
            ),
            GitHubKnowledgeTrigger::Changed {
                repositories: vec!["42".to_string()],
                all: false
            }
        );
        assert_eq!(
            github_knowledge_trigger(
                "push",
                &json!({"ref": "refs/heads/feat", "repository": {"id": 42, "default_branch": "main"}})
            ),
            GitHubKnowledgeTrigger::Ignored("non-default-branch")
        );
        assert_eq!(
            github_knowledge_trigger("pull_request", &json!({"repository": {"id": 99}})),
            GitHubKnowledgeTrigger::Changed {
                repositories: vec!["99".to_string()],
                all: false
            }
        );
    }

    #[test]
    fn normalizes_pull_request_and_issue_workflow_payloads() {
        let pr = github_workflow_payload(
            "pull_request",
            &json!({
                "action": "opened",
                "repository": {"full_name": "TulipFarm/tulipfarm", "private": false},
                "sender": {"login": "dhruvjainin", "html_url": "https://github.com/dhruvjainin"},
                "pull_request": {
                    "number": 880,
                    "title": "fix: github\0 webhook",
                    "html_url": "https://github.com/TulipFarm/tulipfarm/pull/880",
                    "state": "open",
                    "draft": false,
                    "merged": false,
                    "body": "Body text",
                    "base": {"ref": "main"},
                    "head": {"ref": "fix/github-webhook"}
                }
            }),
        );
        assert_eq!(pr["event"], "pull_request");
        assert_eq!(pr["action"], "opened");
        assert_eq!(pr["repository"], "TulipFarm/tulipfarm");
        assert_eq!(pr["pullRequest"]["number"], 880);
        assert_eq!(pr["pullRequest"]["title"], "fix: github webhook");
        assert_eq!(pr["pullRequest"]["base"], "main");
        assert_eq!(pr["pullRequest"]["head"], "fix/github-webhook");

        let issue = github_workflow_payload(
            "issues",
            &json!({
                "action": "opened",
                "repository": {"full_name": "TulipFarm/meta", "private": true},
                "sender": {"login": "dhruvjainin", "html_url": "https://github.com/dhruvjainin"},
                "issue": {
                    "number": 12,
                    "title": "Bug report",
                    "html_url": "https://github.com/TulipFarm/meta/issues/12",
                    "state": "open",
                    "body": "Details"
                }
            }),
        );
        assert_eq!(issue["event"], "issues");
        assert_eq!(issue["repositoryPrivate"], true);
        assert_eq!(issue["issue"]["number"], 12);
        assert_eq!(issue["issue"]["title"], "Bug report");
    }
}
