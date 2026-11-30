use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tracing::{info, warn};
use tulipfarm_object_storage::ObjectStore;
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, WorkspaceAccess, WorkspaceRuntime, qualified,
};
use uuid::Uuid;

use crate::activities::llm::truncate_str;

const DEFAULT_SPAWNBOX_ISOLATION: &str = "any";
const DEFAULT_SPAWNBOX_TIMEOUT_MS: u64 = 600_000;
const CODING_RUN_MARKER: &str = "TULIPFARM_CODING_RUN ";
const CODE_STAGE_MARKER: &str = "TULIPFARM_CODE_STAGE ";

#[derive(Debug, Error)]
pub enum CodingAppActivityError {
    #[error("invalid identifier for {field}: {value}")]
    InvalidUuid { field: &'static str, value: String },
    #[error("workspace runtime not configured")]
    RuntimeUnavailable,
    #[error("workspace storage error: {0}")]
    Storage(String),
    #[error("spawnbox error: {0}")]
    Spawnbox(String),
    #[error("app edge error: {0}")]
    Edge(String),
}

fn parse_uuid(field: &'static str, value: &str) -> Result<Uuid, CodingAppActivityError> {
    Uuid::parse_str(value).map_err(|_| CodingAppActivityError::InvalidUuid {
        field,
        value: value.to_string(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodingRunInput {
    pub workspace_id: String,
    pub run_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSessionInput {
    pub workspace_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSessionSignal {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeSessionStepResult {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowCodingStepInput {
    pub workspace_id: String,
    pub workflow_run_id: String,
    pub step_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppOperationInput {
    pub workspace_id: String,
    pub app_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deployment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_size: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnboxConfig {
    pub url: String,
    pub token: Option<String>,
    pub isolation: String,
    pub timeout_ms: u64,
}

impl SpawnboxConfig {
    pub fn from_env() -> Result<Self, CodingAppActivityError> {
        let url = std::env::var("SPAWNBOX_URL")
            .ok()
            .map(|v| v.trim().trim_end_matches('/').to_string())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| {
                CodingAppActivityError::Spawnbox("SPAWNBOX_URL is not configured".to_string())
            })?;
        let token = std::env::var("SPAWNBOX_TOKEN")
            .or_else(|_| std::env::var("SPAWNBOX_API_KEY"))
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        let isolation = std::env::var("SPAWNBOX_ISOLATION")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| DEFAULT_SPAWNBOX_ISOLATION.to_string());
        let timeout_ms = std::env::var("SPAWNBOX_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|v| *v >= 5_000)
            .unwrap_or(DEFAULT_SPAWNBOX_TIMEOUT_MS);
        Ok(Self {
            url,
            token,
            isolation,
            timeout_ms,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnboxRunRequest {
    pub command: Vec<String>,
    pub env: HashMap<String, String>,
    pub workdir: Option<String>,
    pub timeout_ms: u64,
    pub isolation: String,
    pub metadata: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnboxRunResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
    #[serde(default)]
    pub host_ref: Option<String>,
}

pub fn build_spawnbox_payload(req: &SpawnboxRunRequest) -> Value {
    let mut body = json!({
        "command": req.command,
        "env": req.env,
        "isolation": req.isolation,
        "timeoutMs": req.timeout_ms,
        "metadata": req.metadata,
    });
    if let Some(dir) = &req.workdir {
        body["workdir"] = Value::String(dir.clone());
    }
    body
}

pub async fn run_in_spawnbox(
    http: &reqwest::Client,
    cfg: &SpawnboxConfig,
    req: &SpawnboxRunRequest,
) -> Result<SpawnboxRunResult, CodingAppActivityError> {
    let endpoint = format!("{}/v1/runs", cfg.url.trim_end_matches('/'));
    let payload = build_spawnbox_payload(req);
    let started = Instant::now();

    let mut builder = http
        .post(&endpoint)
        .timeout(Duration::from_millis(req.timeout_ms.saturating_add(15_000)))
        .json(&payload);
    if let Some(token) = &cfg.token {
        builder = builder.bearer_auth(token);
    }

    let resp = builder
        .send()
        .await
        .map_err(|e| CodingAppActivityError::Spawnbox(format!("request failed: {e}")))?;
    let status = resp.status();
    let raw = resp
        .text()
        .await
        .map_err(|e| CodingAppActivityError::Spawnbox(format!("read body failed: {e}")))?;
    if !status.is_success() {
        return Err(CodingAppActivityError::Spawnbox(format!(
            "HTTP {}: {}",
            status.as_u16(),
            truncate_str(&raw, 500)
        )));
    }
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|e| CodingAppActivityError::Spawnbox(format!("invalid JSON response: {e}")))?;

    Ok(SpawnboxRunResult {
        exit_code: parsed
            .get("exitCode")
            .or_else(|| parsed.get("exit_code"))
            .and_then(Value::as_i64)
            .unwrap_or(0) as i32,
        stdout: parsed
            .get("stdout")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        stderr: parsed
            .get("stderr")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        duration_ms: parsed
            .get("durationMs")
            .or_else(|| parsed.get("duration_ms"))
            .and_then(Value::as_u64)
            .unwrap_or_else(|| started.elapsed().as_millis() as u64),
        host_ref: parsed
            .get("hostRef")
            .or_else(|| parsed.get("host_ref"))
            .and_then(Value::as_str)
            .map(ToString::to_string),
    })
}

pub fn parse_marker_json(stdout: &str, prefix: &str) -> Option<Value> {
    for line in stdout.lines().rev() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix(prefix)
            && let Ok(val) = serde_json::from_str::<Value>(rest.trim())
        {
            return Some(val);
        }
    }
    None
}

pub fn parse_coding_run_marker(stdout: &str) -> Option<Value> {
    parse_marker_json(stdout, CODING_RUN_MARKER)
}

pub fn parse_code_stage_marker(stdout: &str) -> Option<Value> {
    parse_marker_json(stdout, CODE_STAGE_MARKER)
}

fn agent_cli_command(agent: &str, repository: &str, branch: &str, task: &str) -> Vec<String> {
    let resolved_agent = match agent {
        "claude-code" => "claude-code",
        "codex" => "codex",
        _ => "copilot",
    };
    vec![
        "tulipfarm-coding-runner".to_string(),
        "--agent".to_string(),
        resolved_agent.to_string(),
        "--repo".to_string(),
        repository.to_string(),
        "--branch".to_string(),
        branch.to_string(),
        "--task".to_string(),
        task.to_string(),
    ]
}

pub async fn run_coding_turn(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    input: &CodingRunInput,
    kind: &'static str,
) -> Result<(), CodingAppActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let run_id = parse_uuid("runId", &input.run_id)?;
    let Some(rt) = runtime else {
        return Err(CodingAppActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let loaded = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_coding_runs");
                    let sel = format!(
                        "SELECT agent, repository, branch, task, decision, status FROM {tbl} WHERE id = $1 FOR UPDATE"
                    );
                    let Some(row) = tx.tx.query_opt(&sel, &[&run_id]).await? else {
                        return Ok(None);
                    };
                    let agent: String = row.get(0);
                    let repository: String = row.get(1);
                    let branch: String = row.get(2);
                    let task: String = row.get(3);
                    let decision: String = row.get(4);
                    let status: String = row.get(5);

                    if matches!(status.as_str(), "finished" | "expired" | "interrupted")
                        || decision == "denied"
                    {
                        return Ok(None);
                    }
                    let upd = format!(
                        "UPDATE {tbl} SET status = 'running', started_at = COALESCE(started_at, clock_timestamp()) WHERE id = $1"
                    );
                    tx.tx.execute(&upd, &[&run_id]).await?;
                    Ok(Some((agent, repository, branch, task)))
                })
            },
        )
        .await
        .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;

    let Some((agent, repository, branch, task)) = loaded else {
        return Ok(());
    };

    let cfg = match SpawnboxConfig::from_env() {
        Ok(c) => c,
        Err(err) => {
            finish_coding_run(
                rt,
                &ws_str,
                run_id,
                "interrupted",
                json!({ "ok": false, "error": err.to_string() }),
            )
            .await?;
            return Err(err);
        }
    };

    let mut env = HashMap::new();
    env.insert("TULIPFARM_WORKSPACE_ID".to_string(), ws_str.clone());
    env.insert("TULIPFARM_CODING_RUN_ID".to_string(), run_id.to_string());
    env.insert("TULIPFARM_CODING_KIND".to_string(), kind.to_string());

    let req = SpawnboxRunRequest {
        command: agent_cli_command(&agent, &repository, &branch, &task),
        env,
        workdir: None,
        timeout_ms: cfg.timeout_ms,
        isolation: cfg.isolation.clone(),
        metadata: json!({
            "kind": kind,
            "workspaceId": ws_str,
            "runId": run_id.to_string(),
            "agent": agent,
            "repository": repository,
            "branch": branch,
        }),
    };

    match run_in_spawnbox(http, &cfg, &req).await {
        Ok(res) => {
            let marker = parse_coding_run_marker(&res.stdout);
            let final_status = if res.exit_code == 0 {
                "finished"
            } else {
                "interrupted"
            };
            let result_json = marker.unwrap_or_else(|| {
                json!({
                    "ok": res.exit_code == 0,
                    "exitCode": res.exit_code,
                    "durationMs": res.duration_ms,
                    "stdout": truncate_str(&res.stdout, 16_384),
                    "stderr": truncate_str(&res.stderr, 8_192),
                })
            });
            finish_coding_run(rt, &ws_str, run_id, final_status, result_json).await?;
            info!(
                workspace_id = %ws,
                run_id = %run_id,
                kind,
                exit_code = res.exit_code,
                "coding turn completed"
            );
            Ok(())
        }
        Err(err) => {
            warn!(error = %err, workspace_id = %ws, run_id = %run_id, kind, "coding turn failed");
            finish_coding_run(
                rt,
                &ws_str,
                run_id,
                "interrupted",
                json!({ "ok": false, "error": err.to_string() }),
            )
            .await?;
            Err(err)
        }
    }
}

async fn finish_coding_run(
    rt: &WorkspaceRuntime,
    ws_str: &str,
    run_id: Uuid,
    status: &str,
    result: Value,
) -> Result<(), CodingAppActivityError> {
    let status = status.to_string();
    rt.transaction(
        ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_coding_runs");
                let sql = format!(
                    "UPDATE {tbl} SET status = $1, finished_at = clock_timestamp(), result = $2 WHERE id = $3"
                );
                tx.tx.execute(&sql, &[&status, &result, &run_id]).await?;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| CodingAppActivityError::Storage(e.to_string()))
}

pub fn next_code_session_stage(
    current_stage: &str,
    signal: Option<&CodeSessionSignal>,
    fix_attempts: i32,
    review_rounds: i32,
    review_passed: bool,
) -> (&'static str, &'static str) {
    if let Some(sig) = signal {
        match sig.kind.as_str() {
            "cancel" | "stop" => return ("cancelled", "done"),
            "approvePlan" | "approve" if current_stage == "awaiting-approval" => {
                return ("implementing", "continue");
            }
            "requestChanges" | "revise" => return ("planning", "continue"),
            _ => {}
        }
    }
    match current_stage {
        "queued" => ("planning", "continue"),
        "planning" => ("awaiting-approval", "wait"),
        "awaiting-approval" => ("awaiting-approval", "wait"),
        "implementing" => ("reviewing", "continue"),
        "reviewing" => {
            if review_passed || review_rounds >= 3 {
                ("completed", "done")
            } else {
                ("fixing", "continue")
            }
        }
        "fixing" => {
            if fix_attempts >= 3 {
                ("failed", "done")
            } else {
                ("reviewing", "continue")
            }
        }
        "completed" => ("completed", "done"),
        "failed" => ("failed", "done"),
        "cancelled" => ("cancelled", "done"),
        _ => ("failed", "done"),
    }
}

pub async fn advance_code_session(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    input: &CodeSessionInput,
    signal: Option<&CodeSessionSignal>,
) -> Result<CodeSessionStepResult, CodingAppActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let session_id = parse_uuid("sessionId", &input.session_id)?;
    let Some(rt) = runtime else {
        return Err(CodingAppActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();

    let loaded = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_code_sessions");
                    let sel = format!(
                        "SELECT stage, request, agent, repository, base_branch, session_branch, budget_ms, active_ms, fix_attempts, review_rounds \
                         FROM {tbl} WHERE id = $1 FOR UPDATE"
                    );
                    let Some(row) = tx.tx.query_opt(&sel, &[&session_id]).await? else {
                        return Ok(None);
                    };
                    Ok(Some((
                        row.get::<_, String>(0),
                        row.get::<_, String>(1),
                        row.get::<_, String>(2),
                        row.get::<_, String>(3),
                        row.get::<_, String>(4),
                        row.get::<_, Option<String>>(5),
                        row.get::<_, i64>(6),
                        row.get::<_, i64>(7),
                        row.get::<_, i32>(8),
                        row.get::<_, i32>(9),
                    )))
                })
            },
        )
        .await
        .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;

    let Some((
        stage,
        request,
        agent,
        repository,
        base_branch,
        session_branch,
        budget_ms,
        active_ms,
        fix_attempts,
        review_rounds,
    )) = loaded
    else {
        return Ok(CodeSessionStepResult {
            status: "done".to_string(),
            next_stage: None,
            wait_ms: None,
        });
    };

    if matches!(stage.as_str(), "completed" | "failed" | "cancelled") {
        return Ok(CodeSessionStepResult {
            status: "done".to_string(),
            next_stage: Some(stage),
            wait_ms: None,
        });
    }

    if active_ms >= budget_ms {
        update_code_session_stage(
            rt,
            &ws_str,
            session_id,
            "failed",
            0,
            fix_attempts,
            review_rounds,
            None,
            None,
            None,
            None,
            Some("Execution budget exhausted".to_string()),
        )
        .await?;
        return Ok(CodeSessionStepResult {
            status: "done".to_string(),
            next_stage: Some("failed".to_string()),
            wait_ms: None,
        });
    }

    if let Some(sig) = signal {
        if matches!(sig.kind.as_str(), "cancel" | "stop") {
            update_code_session_stage(
                rt,
                &ws_str,
                session_id,
                "cancelled",
                0,
                fix_attempts,
                review_rounds,
                None,
                None,
                None,
                None,
                None,
            )
            .await?;
            return Ok(CodeSessionStepResult {
                status: "done".to_string(),
                next_stage: Some("cancelled".to_string()),
                wait_ms: None,
            });
        }
        if matches!(sig.kind.as_str(), "approvePlan" | "approve") && stage == "awaiting-approval" {
            rt.transaction(
                &ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let tbl = qualified(&tx.schema, "tf_code_sessions");
                        let sql = format!(
                            "UPDATE {tbl} SET stage = 'implementing', plan_approved_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = $1"
                        );
                        tx.tx.execute(&sql, &[&session_id]).await?;
                        Ok(())
                    })
                },
            )
            .await
            .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;
            return Ok(CodeSessionStepResult {
                status: "continue".to_string(),
                next_stage: Some("implementing".to_string()),
                wait_ms: None,
            });
        }
    }

    if stage == "awaiting-approval" {
        return Ok(CodeSessionStepResult {
            status: "wait".to_string(),
            next_stage: Some("awaiting-approval".to_string()),
            wait_ms: Some(30_000),
        });
    }

    let active_stage = input
        .stage
        .as_deref()
        .filter(|s| !s.is_empty() && stage == "queued")
        .unwrap_or(if stage == "queued" {
            "planning"
        } else {
            stage.as_str()
        });

    let cfg = SpawnboxConfig::from_env()?;
    let branch = session_branch.unwrap_or_else(|| base_branch.clone());
    let mut env = HashMap::new();
    env.insert("TULIPFARM_WORKSPACE_ID".to_string(), ws_str.clone());
    env.insert(
        "TULIPFARM_CODE_SESSION_ID".to_string(),
        session_id.to_string(),
    );
    env.insert("TULIPFARM_CODE_STAGE".to_string(), active_stage.to_string());

    let sb_req = SpawnboxRunRequest {
        command: vec![
            "tulipfarm-code-session".to_string(),
            "--stage".to_string(),
            active_stage.to_string(),
            "--agent".to_string(),
            agent,
            "--repo".to_string(),
            repository,
            "--branch".to_string(),
            branch,
            "--request".to_string(),
            request,
        ],
        env,
        workdir: None,
        timeout_ms: cfg.timeout_ms,
        isolation: cfg.isolation.clone(),
        metadata: json!({
            "kind": "code-session",
            "workspaceId": ws_str,
            "sessionId": session_id.to_string(),
            "stage": active_stage,
        }),
    };

    let run_res = run_in_spawnbox(http, &cfg, &sb_req).await?;
    let marker = parse_code_stage_marker(&run_res.stdout).unwrap_or_else(|| json!({}));
    let review_passed = marker
        .get("passed")
        .and_then(Value::as_bool)
        .unwrap_or(run_res.exit_code == 0);
    let next_fix = if active_stage == "fixing" {
        fix_attempts + 1
    } else {
        fix_attempts
    };
    let next_rev = if active_stage == "reviewing" {
        review_rounds + 1
    } else {
        review_rounds
    };
    let (next_stage, step_status) = if run_res.exit_code != 0 && active_stage != "reviewing" {
        ("failed", "done")
    } else {
        next_code_session_stage(active_stage, None, next_fix, next_rev, review_passed)
    };

    let summary = marker
        .get("summary")
        .and_then(Value::as_str)
        .map(|s| truncate_str(s, 4_000));
    let plan_md = marker
        .get("planMarkdown")
        .and_then(Value::as_str)
        .map(|s| truncate_str(s, 32_000));
    let pr_number = marker
        .get("pullRequestNumber")
        .and_then(Value::as_i64)
        .map(|n| n as i32);
    let pr_url = marker
        .get("pullRequestUrl")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let err_msg = if next_stage == "failed" {
        Some(truncate_str(
            marker
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or(&run_res.stderr),
            2_000,
        ))
    } else {
        None
    };

    record_code_session_step(
        rt,
        &ws_str,
        session_id,
        active_stage,
        if run_res.exit_code == 0 {
            "completed"
        } else {
            "failed"
        },
        run_res.duration_ms as i64,
        marker,
    )
    .await;

    update_code_session_stage(
        rt,
        &ws_str,
        session_id,
        next_stage,
        run_res.duration_ms as i64,
        next_fix,
        next_rev,
        summary,
        plan_md,
        pr_number,
        pr_url,
        err_msg,
    )
    .await?;

    Ok(CodeSessionStepResult {
        status: step_status.to_string(),
        next_stage: Some(next_stage.to_string()),
        wait_ms: if step_status == "wait" {
            Some(30_000)
        } else {
            None
        },
    })
}

#[allow(clippy::too_many_arguments)]
async fn update_code_session_stage(
    rt: &WorkspaceRuntime,
    ws_str: &str,
    session_id: Uuid,
    next_stage: &str,
    added_active_ms: i64,
    fix_attempts: i32,
    review_rounds: i32,
    summary: Option<String>,
    plan_markdown: Option<String>,
    pr_number: Option<i32>,
    pr_url: Option<String>,
    error_message: Option<String>,
) -> Result<(), CodingAppActivityError> {
    let next_stage = next_stage.to_string();
    rt.transaction(
        ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_code_sessions");
                let sql = format!(
                    "UPDATE {tbl} SET stage = $1, active_ms = active_ms + $2, fix_attempts = $3, review_rounds = $4, \
                     summary = COALESCE($5, summary), plan_markdown = COALESCE($6, plan_markdown), \
                     pull_request_number = COALESCE($7, pull_request_number), pull_request_url = COALESCE($8, pull_request_url), \
                     error_message = $9, updated_at = clock_timestamp() WHERE id = $10"
                );
                tx.tx
                    .execute(
                        &sql,
                        &[
                            &next_stage,
                            &added_active_ms,
                            &fix_attempts,
                            &review_rounds,
                            &summary,
                            &plan_markdown,
                            &pr_number,
                            &pr_url,
                            &error_message,
                            &session_id,
                        ],
                    )
                    .await?;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| CodingAppActivityError::Storage(e.to_string()))
}

async fn record_code_session_step(
    rt: &WorkspaceRuntime,
    ws_str: &str,
    session_id: Uuid,
    stage: &str,
    status: &str,
    duration_ms: i64,
    output: Value,
) {
    let stage = stage.to_string();
    let status = status.to_string();
    let _ = rt
        .transaction(
            ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = qualified(&tx.schema, "tf_code_session_steps");
                    let id = Uuid::new_v4();
                    let sql = format!(
                        "INSERT INTO {tbl} (id, session_id, stage, status, duration_ms, output) VALUES ($1, $2, $3, $4, $5, $6)"
                    );
                    let _ = tx
                        .tx
                        .execute(&sql, &[&id, &session_id, &stage, &status, &duration_ms, &output])
                        .await;
                    Ok(())
                })
            },
        )
        .await;
}

pub async fn execute_workflow_coding_step(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    input: &WorkflowCodingStepInput,
) -> Result<(), CodingAppActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let run_id = parse_uuid("workflowRunId", &input.workflow_run_id)?;
    let Some(rt) = runtime else {
        return Err(CodingAppActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let step_id = input.step_id.clone();

    let step_spec = rt
        .transaction(
            &ws_str,
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let runs = qualified(&tx.schema, "tf_workflow_runs");
                    let revs = qualified(&tx.schema, "tf_workflow_revisions");
                    let sel = format!(
                        "SELECT v.definition FROM {runs} r JOIN {revs} v ON v.workflow_id = r.workflow_id AND v.id = r.revision WHERE r.id = $1"
                    );
                    let Some(row) = tx.tx.query_opt(&sel, &[&run_id]).await? else {
                        return Ok(json!({}));
                    };
                    let def: Value = row.get(0);
                    let found = def
                        .get("steps")
                        .and_then(Value::as_array)
                        .and_then(|arr| {
                            arr.iter()
                                .find(|s| s.get("id").and_then(Value::as_str) == Some(step_id.as_str()))
                                .cloned()
                        })
                        .unwrap_or_else(|| json!({}));
                    Ok(found)
                })
            },
        )
        .await
        .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;

    let cfg = SpawnboxConfig::from_env()?;
    let agent = step_spec
        .get("agent")
        .and_then(Value::as_str)
        .unwrap_or("copilot");
    let repository = step_spec
        .get("repository")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let branch = step_spec
        .get("branch")
        .and_then(Value::as_str)
        .unwrap_or("main");
    let task = step_spec
        .get("task")
        .or_else(|| step_spec.get("prompt"))
        .and_then(Value::as_str)
        .unwrap_or_default();

    let mut env = HashMap::new();
    env.insert("TULIPFARM_WORKSPACE_ID".to_string(), ws_str.clone());
    env.insert(
        "TULIPFARM_WORKFLOW_RUN_ID".to_string(),
        input.workflow_run_id.clone(),
    );
    env.insert(
        "TULIPFARM_WORKFLOW_STEP_ID".to_string(),
        input.step_id.clone(),
    );

    let req = SpawnboxRunRequest {
        command: agent_cli_command(agent, repository, branch, task),
        env,
        workdir: None,
        timeout_ms: cfg.timeout_ms,
        isolation: cfg.isolation.clone(),
        metadata: json!({
            "kind": "workflow-coding-step",
            "workspaceId": ws_str,
            "workflowRunId": input.workflow_run_id,
            "stepId": input.step_id,
        }),
    };

    let res = run_in_spawnbox(http, &cfg, &req).await?;
    let output = parse_coding_run_marker(&res.stdout).unwrap_or_else(|| {
        json!({
            "ok": res.exit_code == 0,
            "exitCode": res.exit_code,
            "durationMs": res.duration_ms,
            "stdout": truncate_str(&res.stdout, 16_384),
            "stderr": truncate_str(&res.stderr, 4_096),
        })
    });
    let step_id = input.step_id.clone();
    rt.transaction(
        &ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let steps_tbl = qualified(&tx.schema, "tf_workflow_steps");
                let sql = format!(
                    "UPDATE {steps_tbl} SET status = 'completed', output = $1, due_at = NULL WHERE run_id = $2 AND step_id = $3"
                );
                let _ = tx.tx.execute(&sql, &[&output, &run_id, &step_id]).await;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;

    info!(
        workspace_id = %ws,
        workflow_run_id = %input.workflow_run_id,
        step_id = %input.step_id,
        exit_code = res.exit_code,
        "workflow coding step completed"
    );
    Ok(())
}

pub fn parse_server_size(size: Option<&str>) -> (i32, i32) {
    match size.unwrap_or("small").to_ascii_lowercase().as_str() {
        "micro" | "xs" => (1, 256),
        "small" | "s" => (1, 512),
        "medium" | "m" => (2, 1024),
        "large" | "l" => (4, 2048),
        "xlarge" | "xl" => (8, 4096),
        _ => (1, 512),
    }
}

pub fn app_operation_target_status(op: &str, succeeded: bool) -> &'static str {
    if !succeeded {
        return "failed";
    }
    match op {
        "build" => "succeeded",
        "publish" | "rollback" | "project-edge" | "server-publish" | "server-rollback"
        | "server-resize" => "switched",
        "draft-host" => "ready",
        _ => "switched",
    }
}

async fn notify_app_edge(
    http: &reqwest::Client,
    workspace_id: &str,
    app_id: &str,
    payload: &Value,
) -> Result<(), CodingAppActivityError> {
    let Ok(edge_url) = std::env::var("APP_EDGE_URL") else {
        return Ok(());
    };
    let edge_url = edge_url.trim().trim_end_matches('/');
    if edge_url.is_empty() {
        return Ok(());
    }
    let endpoint = format!("{edge_url}/v1/workspaces/{workspace_id}/apps/{app_id}/project");
    let mut req = http
        .post(&endpoint)
        .timeout(Duration::from_secs(30))
        .json(payload);
    if let Ok(token) = std::env::var("APP_EDGE_TOKEN")
        && !token.trim().is_empty()
    {
        req = req.bearer_auth(token.trim());
    }
    let resp = req
        .send()
        .await
        .map_err(|e| CodingAppActivityError::Edge(format!("edge request failed: {e}")))?;
    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let body = resp.text().await.unwrap_or_default();
        return Err(CodingAppActivityError::Edge(format!(
            "edge HTTP {code}: {}",
            truncate_str(&body, 300)
        )));
    }
    Ok(())
}

async fn set_app_operation_status(
    rt: &WorkspaceRuntime,
    ws_str: &str,
    operation_id: Option<Uuid>,
    status: &str,
    failure: Option<String>,
) -> Result<(), CodingAppActivityError> {
    let Some(op_id) = operation_id else {
        return Ok(());
    };
    let status = status.to_string();
    rt.transaction(
        ws_str,
        COMMON_COMPATIBILITY,
        WorkspaceAccess::Shared,
        move |tx| {
            Box::pin(async move {
                let tbl = qualified(&tx.schema, "tf_app_operations");
                let sql = format!(
                    "UPDATE {tbl} SET status = $1, failure = $2, finished_at = CASE WHEN $1 IN ('switched', 'superseded', 'failed') THEN clock_timestamp() ELSE finished_at END WHERE id = $3"
                );
                let _ = tx.tx.execute(&sql, &[&status, &failure, &op_id]).await;
                Ok(())
            })
        },
    )
    .await
    .map_err(|e| CodingAppActivityError::Storage(e.to_string()))
}

pub async fn run_app_operation(
    runtime: Option<&WorkspaceRuntime>,
    http: &reqwest::Client,
    object_store: Option<&ObjectStore>,
    input: &AppOperationInput,
    op: &'static str,
) -> Result<(), CodingAppActivityError> {
    let ws = parse_uuid("workspaceId", &input.workspace_id)?;
    let app_id = parse_uuid("appId", &input.app_id)?;
    let Some(rt) = runtime else {
        return Err(CodingAppActivityError::RuntimeUnavailable);
    };
    let ws_str = ws.to_string();
    let op_id = input
        .deployment_id
        .as_deref()
        .and_then(|s| Uuid::parse_str(s).ok());

    match op {
        "build" => {
            let build_id = input.deployment_id.clone();
            if let Some(ref bid) = build_id {
                let bid_clone = bid.clone();
                rt.transaction(
                    &ws_str,
                    COMMON_COMPATIBILITY,
                    WorkspaceAccess::Shared,
                    move |tx| {
                        Box::pin(async move {
                            let tbl = qualified(&tx.schema, "tf_app_builds");
                            let sql = format!(
                                "UPDATE {tbl} SET status = 'running' WHERE id = $1 AND app_id = $2"
                            );
                            let _ = tx.tx.execute(&sql, &[&bid_clone, &app_id]).await;
                            Ok(())
                        })
                    },
                )
                .await
                .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;
            }

            let cfg = SpawnboxConfig::from_env()?;
            let mut env = HashMap::new();
            env.insert("TULIPFARM_WORKSPACE_ID".to_string(), ws_str.clone());
            env.insert("TULIPFARM_APP_ID".to_string(), app_id.to_string());
            if let Some(ref bid) = build_id {
                env.insert("TULIPFARM_APP_BUILD_ID".to_string(), bid.clone());
            }
            let sb_req = SpawnboxRunRequest {
                command: vec![
                    "tulipfarm-app-builder".to_string(),
                    "--app-id".to_string(),
                    app_id.to_string(),
                ],
                env,
                workdir: None,
                timeout_ms: cfg.timeout_ms,
                isolation: cfg.isolation.clone(),
                metadata: json!({
                    "kind": "app-build",
                    "workspaceId": ws_str,
                    "appId": app_id.to_string(),
                    "buildId": build_id,
                }),
            };
            match run_in_spawnbox(http, &cfg, &sb_req).await {
                Ok(sb) if sb.exit_code == 0 => {
                    let manifest_bytes = sb.stdout.as_bytes();
                    let digest = hex::encode(Sha256::digest(manifest_bytes));
                    let manifest_key = format!("app-builds/{ws_str}/{app_id}/{digest}.json");
                    if let Some(store) = object_store {
                        let _ = store
                            .put_if_absent(
                                &manifest_key,
                                bytes::Bytes::from(manifest_bytes.to_vec()),
                            )
                            .await;
                    }
                    if let Some(bid) = build_id {
                        let total_bytes = manifest_bytes.len() as i64;
                        rt.transaction(
                            &ws_str,
                            COMMON_COMPATIBILITY,
                            WorkspaceAccess::Shared,
                            move |tx| {
                                Box::pin(async move {
                                    let tbl = qualified(&tx.schema, "tf_app_builds");
                                    let sql = format!(
                                        "UPDATE {tbl} SET status = 'succeeded', manifest_key = $1, manifest_digest = $2, bytes = $3, finished_at = clock_timestamp() WHERE id = $4 AND app_id = $5"
                                    );
                                    let _ = tx
                                        .tx
                                        .execute(&sql, &[&manifest_key, &digest, &total_bytes, &bid, &app_id])
                                        .await;
                                    Ok(())
                                })
                            },
                        )
                        .await
                        .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;
                    }
                }
                Ok(sb) => {
                    let failure = format!(
                        "build exited {}: {}",
                        sb.exit_code,
                        truncate_str(&sb.stderr, 500)
                    );
                    if let Some(bid) = build_id {
                        let fail_clone = failure.clone();
                        let _ = rt
                            .transaction(
                                &ws_str,
                                COMMON_COMPATIBILITY,
                                WorkspaceAccess::Shared,
                                move |tx| {
                                    Box::pin(async move {
                                        let tbl = qualified(&tx.schema, "tf_app_builds");
                                        let sql = format!(
                                            "UPDATE {tbl} SET status = 'failed', failure = $1, finished_at = clock_timestamp() WHERE id = $2 AND app_id = $3"
                                        );
                                        let _ = tx.tx.execute(&sql, &[&fail_clone, &bid, &app_id]).await;
                                        Ok(())
                                    })
                                },
                            )
                            .await;
                    }
                    return Err(CodingAppActivityError::Spawnbox(failure));
                }
                Err(err) => {
                    if let Some(bid) = build_id {
                        let fail_str = err.to_string();
                        let _ = rt
                            .transaction(
                                &ws_str,
                                COMMON_COMPATIBILITY,
                                WorkspaceAccess::Shared,
                                move |tx| {
                                    Box::pin(async move {
                                        let tbl = qualified(&tx.schema, "tf_app_builds");
                                        let sql = format!(
                                            "UPDATE {tbl} SET status = 'failed', failure = $1, finished_at = clock_timestamp() WHERE id = $2 AND app_id = $3"
                                        );
                                        let _ = tx.tx.execute(&sql, &[&fail_str, &bid, &app_id]).await;
                                        Ok(())
                                    })
                                },
                            )
                            .await;
                    }
                    return Err(err);
                }
            }
        }
        "publish" | "rollback" => {
            set_app_operation_status(rt, &ws_str, op_id, "staging", None).await?;
            let payload = json!({
                "operation": op,
                "deploymentId": input.deployment_id,
            });
            if let Err(err) = notify_app_edge(http, &ws_str, &app_id.to_string(), &payload).await {
                set_app_operation_status(rt, &ws_str, op_id, "failed", Some(err.to_string()))
                    .await?;
                return Err(err);
            }
            set_app_operation_status(
                rt,
                &ws_str,
                op_id,
                app_operation_target_status(op, true),
                None,
            )
            .await?;
        }
        "project-edge" => {
            let payload = json!({
                "operation": op,
                "deploymentId": input.deployment_id,
            });
            notify_app_edge(http, &ws_str, &app_id.to_string(), &payload).await?;
            set_app_operation_status(rt, &ws_str, op_id, "switched", None).await?;
        }
        "server-publish" | "server-rollback" => {
            set_app_operation_status(rt, &ws_str, op_id, "staging", None).await?;
            let cfg = SpawnboxConfig::from_env()?;
            let sb_req = SpawnboxRunRequest {
                command: vec![
                    "tulipfarm-app-server".to_string(),
                    "--operation".to_string(),
                    op.to_string(),
                    "--app-id".to_string(),
                    app_id.to_string(),
                ],
                env: HashMap::new(),
                workdir: None,
                timeout_ms: cfg.timeout_ms,
                isolation: cfg.isolation.clone(),
                metadata: json!({
                    "kind": op,
                    "workspaceId": ws_str,
                    "appId": app_id.to_string(),
                    "deploymentId": input.deployment_id,
                }),
            };
            match run_in_spawnbox(http, &cfg, &sb_req).await {
                Ok(sb) if sb.exit_code == 0 => {
                    let host_ref = sb.host_ref.unwrap_or_else(|| format!("app-{app_id}"));
                    rt.transaction(
                        &ws_str,
                        COMMON_COMPATIBILITY,
                        WorkspaceAccess::Shared,
                        move |tx| {
                            Box::pin(async move {
                                let tbl = qualified(&tx.schema, "tf_app_runtimes");
                                let sql = format!(
                                    "UPDATE {tbl} SET state = 'serving', host_ref = $1, updated_at = clock_timestamp() WHERE app_id = $2"
                                );
                                let _ = tx.tx.execute(&sql, &[&host_ref, &app_id]).await;
                                Ok(())
                            })
                        },
                    )
                    .await
                    .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;
                    set_app_operation_status(rt, &ws_str, op_id, "switched", None).await?;
                }
                Ok(sb) => {
                    let msg = format!(
                        "server operation exited {}: {}",
                        sb.exit_code,
                        truncate_str(&sb.stderr, 400)
                    );
                    set_app_operation_status(rt, &ws_str, op_id, "failed", Some(msg.clone()))
                        .await?;
                    return Err(CodingAppActivityError::Spawnbox(msg));
                }
                Err(err) => {
                    set_app_operation_status(rt, &ws_str, op_id, "failed", Some(err.to_string()))
                        .await?;
                    return Err(err);
                }
            }
        }
        "server-resize" => {
            set_app_operation_status(rt, &ws_str, op_id, "staging", None).await?;
            let (vcpu, mem_mib) = parse_server_size(input.target_size.as_deref());
            rt.transaction(
                &ws_str,
                COMMON_COMPATIBILITY,
                WorkspaceAccess::Shared,
                move |tx| {
                    Box::pin(async move {
                        let tbl = qualified(&tx.schema, "tf_app_runtimes");
                        let sql = format!(
                            "UPDATE {tbl} SET size_vcpu = $1, size_mem_mib = $2, updated_at = clock_timestamp() WHERE app_id = $3"
                        );
                        let _ = tx.tx.execute(&sql, &[&vcpu, &mem_mib, &app_id]).await;
                        Ok(())
                    })
                },
            )
            .await
            .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;
            set_app_operation_status(rt, &ws_str, op_id, "switched", None).await?;
        }
        "draft-host" => {
            let cfg = SpawnboxConfig::from_env()?;
            let sb_req = SpawnboxRunRequest {
                command: vec![
                    "tulipfarm-app-draft-host".to_string(),
                    "--app-id".to_string(),
                    app_id.to_string(),
                ],
                env: HashMap::new(),
                workdir: None,
                timeout_ms: cfg.timeout_ms,
                isolation: cfg.isolation.clone(),
                metadata: json!({
                    "kind": "app-draft-host",
                    "workspaceId": ws_str,
                    "appId": app_id.to_string(),
                    "deploymentId": input.deployment_id,
                }),
            };
            match run_in_spawnbox(http, &cfg, &sb_req).await {
                Ok(sb) if sb.exit_code == 0 => {
                    let host_ref = sb.host_ref.unwrap_or_else(|| format!("draft-{app_id}"));
                    rt.transaction(
                        &ws_str,
                        COMMON_COMPATIBILITY,
                        WorkspaceAccess::Shared,
                        move |tx| {
                            Box::pin(async move {
                                let tbl = qualified(&tx.schema, "tf_app_draft_hosts");
                                let sql = format!(
                                    "UPDATE {tbl} SET state = 'ready', host_ref = $1, failure = NULL, updated_at = clock_timestamp() WHERE app_id = $2"
                                );
                                let _ = tx.tx.execute(&sql, &[&host_ref, &app_id]).await;
                                Ok(())
                            })
                        },
                    )
                    .await
                    .map_err(|e| CodingAppActivityError::Storage(e.to_string()))?;
                }
                Ok(sb) => {
                    let err_msg = format!("draft host exited {}", sb.exit_code);
                    let err_clone = err_msg.clone();
                    let _ = rt
                        .transaction(
                            &ws_str,
                            COMMON_COMPATIBILITY,
                            WorkspaceAccess::Shared,
                            move |tx| {
                                Box::pin(async move {
                                    let tbl = qualified(&tx.schema, "tf_app_draft_hosts");
                                    let sql = format!(
                                        "UPDATE {tbl} SET state = 'failed', failure = $1, updated_at = clock_timestamp() WHERE app_id = $2"
                                    );
                                    let _ = tx.tx.execute(&sql, &[&err_clone, &app_id]).await;
                                    Ok(())
                                })
                            },
                        )
                        .await;
                    return Err(CodingAppActivityError::Spawnbox(err_msg));
                }
                Err(err) => {
                    let err_clone = err.to_string();
                    let _ = rt
                        .transaction(
                            &ws_str,
                            COMMON_COMPATIBILITY,
                            WorkspaceAccess::Shared,
                            move |tx| {
                                Box::pin(async move {
                                    let tbl = qualified(&tx.schema, "tf_app_draft_hosts");
                                    let sql = format!(
                                        "UPDATE {tbl} SET state = 'failed', failure = $1, updated_at = clock_timestamp() WHERE app_id = $2"
                                    );
                                    let _ = tx.tx.execute(&sql, &[&err_clone, &app_id]).await;
                                    Ok(())
                                })
                            },
                        )
                        .await;
                    return Err(err);
                }
            }
        }
        other => {
            set_app_operation_status(
                rt,
                &ws_str,
                op_id,
                "failed",
                Some(format!("unsupported app operation '{other}'")),
            )
            .await?;
        }
    }

    info!(workspace_id = %ws, app_id = %app_id, op, "app operation completed");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coding_and_app_inputs_serialize_camel_case() {
        let session = CodeSessionInput {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            session_id: "00000000-0000-0000-0000-000000000002".to_string(),
            stage: Some("brainstorm".to_string()),
        };
        let s = serde_json::to_string(&session).unwrap();
        assert!(s.contains("\"sessionId\""));
        assert!(s.contains("\"stage\":\"brainstorm\""));

        let app = AppOperationInput {
            workspace_id: "00000000-0000-0000-0000-000000000001".to_string(),
            app_id: "00000000-0000-0000-0000-000000000003".to_string(),
            deployment_id: Some("dep-1".to_string()),
            target_size: Some("small".to_string()),
        };
        let a = serde_json::to_string(&app).unwrap();
        assert!(a.contains("\"appId\""));
        assert!(a.contains("\"deploymentId\":\"dep-1\""));
        assert!(a.contains("\"targetSize\":\"small\""));
    }

    #[test]
    fn builds_spawnbox_payload_with_any_isolation() {
        let mut env = HashMap::new();
        env.insert("FOO".to_string(), "bar".to_string());
        let req = SpawnboxRunRequest {
            command: vec!["echo".to_string(), "hi".to_string()],
            env,
            workdir: Some("/workspace".to_string()),
            timeout_ms: 120_000,
            isolation: DEFAULT_SPAWNBOX_ISOLATION.to_string(),
            metadata: json!({ "kind": "coding-run" }),
        };
        let payload = build_spawnbox_payload(&req);
        assert_eq!(payload["isolation"], "any");
        assert_eq!(payload["timeoutMs"], 120_000);
        assert_eq!(payload["workdir"], "/workspace");
        assert_eq!(payload["env"]["FOO"], "bar");
    }

    #[test]
    fn parses_coding_run_and_code_stage_markers() {
        let stdout = "booting...\nTULIPFARM_CODING_RUN {\"ok\":true,\"commits\":2}\ndone\n";
        let parsed = parse_coding_run_marker(stdout).unwrap();
        assert_eq!(parsed["ok"], true);
        assert_eq!(parsed["commits"], 2);

        let stage_out = "log\nTULIPFARM_CODE_STAGE {\"passed\":true,\"pullRequestNumber\":42}\n";
        let stage = parse_code_stage_marker(stage_out).unwrap();
        assert_eq!(stage["passed"], true);
        assert_eq!(stage["pullRequestNumber"], 42);
    }

    #[test]
    fn transitions_code_session_stages_accurately() {
        assert_eq!(
            next_code_session_stage("queued", None, 0, 0, true),
            ("planning", "continue")
        );
        assert_eq!(
            next_code_session_stage("planning", None, 0, 0, true),
            ("awaiting-approval", "wait")
        );
        let approve = CodeSessionSignal {
            kind: "approvePlan".to_string(),
            payload: None,
        };
        assert_eq!(
            next_code_session_stage("awaiting-approval", Some(&approve), 0, 0, true),
            ("implementing", "continue")
        );
        assert_eq!(
            next_code_session_stage("reviewing", None, 0, 1, false),
            ("fixing", "continue")
        );
        assert_eq!(
            next_code_session_stage("reviewing", None, 0, 1, true),
            ("completed", "done")
        );
        assert_eq!(
            next_code_session_stage("fixing", None, 3, 2, false),
            ("failed", "done")
        );
    }

    #[test]
    fn parses_server_sizes_and_app_operation_target_statuses() {
        assert_eq!(parse_server_size(Some("micro")), (1, 256));
        assert_eq!(parse_server_size(Some("medium")), (2, 1024));
        assert_eq!(parse_server_size(Some("xlarge")), (8, 4096));
        assert_eq!(app_operation_target_status("build", true), "succeeded");
        assert_eq!(app_operation_target_status("publish", true), "switched");
        assert_eq!(app_operation_target_status("draft-host", true), "ready");
        assert_eq!(app_operation_target_status("publish", false), "failed");
    }
}
