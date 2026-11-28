//! SQLite-backed HTTP broker for isolated skill-runtime jobs
//! (idiomatic Rust port of `packages/workflow-snippets/src/broker.ts`).

#![forbid(unsafe_code)]

use crate::canonical::canonical;
use crate::protocol::{
    FailureCode, MAX_SKILL_JOB_BYTES, SKILL_RUNTIME_PROFILE, SkillJob, SkillResult, is_valid_hex64,
    validate_skill_job, validate_skill_result,
};
use crate::runner::{SkillRunner, SnippetError};
use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use subtle::ConstantTimeEq;

const MAX_GLOBAL_ACTIVE: usize = 4;
const MAX_WORKSPACE_ACTIVE: usize = 2;
const MAX_TOTAL_JOBS: i64 = 10_000;
const MAX_WORKSPACE_JOBS: i64 = 1_000;
const MAX_INFLIGHT_TOTAL: i64 = 32;
const MAX_INFLIGHT_WORKSPACE: i64 = 4;

pub struct BrokerConfig {
    pub database: String,
    pub token: String,
    pub enable_skill_jobs: bool,
}

struct BrokerInner {
    db: Mutex<Connection>,
    token: Vec<u8>,
    enable_skill_jobs: bool,
    closed: AtomicBool,
    runner: Arc<dyn SkillRunner>,
    active: Mutex<ActiveState>,
}

struct ActiveState {
    jobs: HashSet<String>,
    workspaces: HashMap<String, usize>,
}

#[derive(Clone)]
pub struct SnippetBroker {
    inner: Arc<BrokerInner>,
}

impl SnippetBroker {
    pub async fn start(
        config: BrokerConfig,
        runner_factory: impl FnOnce(String) -> Result<Arc<dyn SkillRunner>, SnippetError>,
    ) -> Result<Self, String> {
        if !is_valid_hex64(&config.token) {
            return Err("invalid broker token: expected 64 lowercase hex characters".into());
        }
        let conn = Connection::open(&config.database).map_err(|e| format!("sqlite open: {e}"))?;
        conn.execute_batch(
            "PRAGMA journal_mode=DELETE;
             PRAGMA synchronous=FULL;
             PRAGMA locking_mode=EXCLUSIVE;
             BEGIN EXCLUSIVE;
             CREATE TABLE IF NOT EXISTS identity (id TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS jobs (
               id TEXT PRIMARY KEY,
               workspace TEXT NOT NULL,
               request TEXT NOT NULL,
               digest TEXT NOT NULL,
               state TEXT NOT NULL,
               attempts INTEGER NOT NULL DEFAULT 0,
               result TEXT
             );
             COMMIT;",
        )
        .map_err(|e| format!("sqlite init: {e}"))?;

        let existing_owner: Option<String> = conn
            .query_row("SELECT id FROM identity", [], |row| row.get(0))
            .optional()
            .map_err(|e| format!("sqlite read identity: {e}"))?;
        let owner = match existing_owner {
            Some(id) => id,
            None => {
                let id = uuid::Uuid::new_v4().to_string();
                conn.execute("INSERT INTO identity VALUES (?1)", params![id])
                    .map_err(|e| format!("sqlite insert identity: {e}"))?;
                id
            }
        };
        if uuid::Uuid::parse_str(&owner).is_err() {
            return Err("invalid broker owner uuid".into());
        }

        let runner = runner_factory(owner).map_err(|e| format!("runner init: {e}"))?;
        runner
            .reconcile()
            .await
            .map_err(|e| format!("runner reconcile: {e}"))?;

        let interrupted = serde_json::to_string(&SkillResult::Failed {
            error: FailureCode::Interrupted,
        })
        .expect("serialize interrupted");
        conn.execute(
            "UPDATE jobs SET state='failed', result=?1, request='' \
             WHERE state='running' OR (state='queued' AND json_extract(request,'$.kind') IS NOT 'skill')",
            params![interrupted],
        )
        .map_err(|e| format!("sqlite interrupt cleanup: {e}"))?;

        let broker = Self {
            inner: Arc::new(BrokerInner {
                db: Mutex::new(conn),
                token: config.token.into_bytes(),
                enable_skill_jobs: config.enable_skill_jobs,
                closed: AtomicBool::new(false),
                runner,
                active: Mutex::new(ActiveState {
                    jobs: HashSet::new(),
                    workspaces: HashMap::new(),
                }),
            }),
        };
        broker.pump();
        Ok(broker)
    }

    pub fn router(&self) -> Router {
        Router::new()
            .fallback(any(handle_request))
            .with_state(self.clone())
    }

    pub fn close(&self) {
        self.inner.closed.store(true, Ordering::SeqCst);
    }

    pub fn is_closed(&self) -> bool {
        self.inner.closed.load(Ordering::SeqCst)
    }

    fn pump(&self) {
        if self.is_closed() {
            return;
        }
        let candidates: Vec<(String, String)> = {
            let db = self.inner.db.lock().expect("db lock");
            let mut stmt = match db.prepare(
                "SELECT id, request FROM jobs WHERE state='queued' ORDER BY rowid LIMIT 100",
            ) {
                Ok(s) => s,
                Err(_) => return,
            };
            let Ok(rows) = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?))) else {
                return;
            };
            rows.filter_map(Result::ok).collect()
        };

        for (job_id, request_json) in candidates {
            let Ok(job) = serde_json::from_str::<SkillJob>(&request_json) else {
                continue;
            };
            let acquired = {
                let mut active = self.inner.active.lock().expect("active lock");
                if active.jobs.len() >= MAX_GLOBAL_ACTIVE {
                    break;
                }
                let ws_count = active
                    .workspaces
                    .get(&job.workspace_id)
                    .copied()
                    .unwrap_or(0);
                if ws_count >= MAX_WORKSPACE_ACTIVE {
                    continue;
                }
                active.jobs.insert(job_id.clone());
                active
                    .workspaces
                    .insert(job.workspace_id.clone(), ws_count + 1);
                true
            };
            if !acquired {
                continue;
            }

            {
                let db = self.inner.db.lock().expect("db lock");
                let _ = db.execute(
                    "UPDATE jobs SET state='running', attempts=attempts+1 WHERE id=?1",
                    params![job_id],
                );
            }

            let broker = self.clone();
            let workspace_id = job.workspace_id.clone();
            tokio::spawn(async move {
                let outcome = if !broker.inner.enable_skill_jobs {
                    Err(SnippetError::new(FailureCode::Unavailable))
                } else {
                    broker.inner.runner.execute_skill(&job).await
                };

                let mut fatal_cleanup = false;
                let result = match outcome {
                    Ok(res) => match validate_skill_result(&res) {
                        Ok(()) => res,
                        Err(_) => SkillResult::Failed {
                            error: FailureCode::OutputLimit,
                        },
                    },
                    Err(err) if err.code == FailureCode::CleanupFailed => {
                        fatal_cleanup = true;
                        SkillResult::Failed {
                            error: FailureCode::CleanupFailed,
                        }
                    }
                    Err(err) => SkillResult::Failed { error: err.code },
                };

                if fatal_cleanup {
                    broker.close();
                } else {
                    let state_str = match result {
                        SkillResult::Completed { .. } => "completed",
                        SkillResult::Failed { .. } => "failed",
                        SkillResult::Pending => "pending",
                    };
                    let result_json =
                        serde_json::to_string(&result).expect("serialize skill result");
                    let db = broker.inner.db.lock().expect("db lock");
                    let _ = db.execute(
                        "UPDATE jobs SET state=?1, result=?2, request='' WHERE id=?3",
                        params![state_str, result_json, job_id],
                    );
                }

                {
                    let mut active = broker.inner.active.lock().expect("active lock");
                    active.jobs.remove(&job_id);
                    if let Some(count) = active.workspaces.get_mut(&workspace_id) {
                        *count = count.saturating_sub(1);
                    }
                }
                broker.pump();
            });
        }
    }
}

fn json_response(status: StatusCode, value: Value) -> Response {
    let body = serde_json::to_string(&value).expect("serialize response json");
    (
        status,
        [
            ("content-type", "application/json"),
            ("cache-control", "no-store"),
        ],
        body,
    )
        .into_response()
}

fn check_bearer_auth(headers: &HeaderMap, expected: &[u8]) -> bool {
    let Some(raw) = headers.get("authorization").and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let Some(supplied) = raw.strip_prefix("Bearer ") else {
        return false;
    };
    let supplied_bytes = supplied.as_bytes();
    supplied_bytes.len() == expected.len() && bool::from(supplied_bytes.ct_eq(expected))
}

async fn handle_request(
    State(broker): State<SnippetBroker>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let path = uri.path();
    let closed = broker.is_closed();

    if method == Method::GET && path == "/health/skill-runtime" {
        return json_response(
            if closed {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::OK
            },
            json!({
                "available": !closed && broker.inner.enable_skill_jobs,
                "profile": SKILL_RUNTIME_PROFILE,
            }),
        );
    }

    if !check_bearer_auth(&headers, &broker.inner.token) {
        return json_response(StatusCode::UNAUTHORIZED, json!({ "error": "unauthorized" }));
    }

    if closed {
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "error": "unavailable" }),
        );
    }

    if method == Method::POST && path == "/v1/skill-runtime" {
        return json_response(
            StatusCode::OK,
            json!({
                "available": broker.inner.enable_skill_jobs,
                "profile": SKILL_RUNTIME_PROFILE,
            }),
        );
    }

    if method != Method::POST || path != "/v1/skill-jobs" {
        return json_response(StatusCode::NOT_FOUND, json!({ "error": "not-found" }));
    }

    if !broker.inner.enable_skill_jobs {
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "error": "skill-runtime-unavailable" }),
        );
    }

    if headers.get("content-type").and_then(|v| v.to_str().ok()) != Some("application/json") {
        return json_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            json!({ "error": "invalid-content-type" }),
        );
    }

    let bytes = match axum::body::to_bytes(body, MAX_SKILL_JOB_BYTES).await {
        Ok(b) => b,
        Err(_) => {
            return json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({ "error": "request-too-large" }),
            );
        }
    };

    let job: SkillJob = match serde_json::from_slice(&bytes) {
        Ok(j) => j,
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "invalid-request" }),
            );
        }
    };
    if validate_skill_job(&job).is_err() {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "invalid-request" }),
        );
    }

    let job_value = serde_json::to_value(&job).expect("job to value");
    let canonical_body = canonical(&job_value);
    let digest = hex::encode(Sha256::digest(canonical_body.as_bytes()));
    let id = format!("{}/skill/{}", job.workspace_id, job.invocation_id);

    let db_outcome = {
        let db = broker.inner.db.lock().expect("db lock");
        let existing: Option<(String, Option<String>)> = match db
            .query_row(
                "SELECT digest, result FROM jobs WHERE id=?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
        {
            Ok(row) => row,
            Err(_) => {
                return json_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    json!({ "error": "unavailable" }),
                );
            }
        };

        if let Some((existing_digest, existing_result)) = existing {
            if existing_digest != digest {
                return json_response(StatusCode::CONFLICT, json!({ "error": "request-conflict" }));
            }
            if let Some(res_json) = existing_result {
                let parsed: SkillResult = match serde_json::from_str(&res_json) {
                    Ok(r) => r,
                    Err(_) => {
                        return json_response(
                            StatusCode::SERVICE_UNAVAILABLE,
                            json!({ "error": "unavailable" }),
                        );
                    }
                };
                return json_response(
                    StatusCode::OK,
                    serde_json::to_value(parsed).expect("result to value"),
                );
            }
            return json_response(StatusCode::ACCEPTED, json!({ "kind": "pending" }));
        }

        let count_query = |sql: &str, ws: Option<&str>| -> Result<i64, rusqlite::Error> {
            match ws {
                Some(w) => db.query_row(sql, params![w], |row| row.get(0)),
                None => db.query_row(sql, [], |row| row.get(0)),
            }
        };

        let total = count_query("SELECT count(*) FROM jobs", None);
        let ws_total = count_query(
            "SELECT count(*) FROM jobs WHERE workspace=?1",
            Some(&job.workspace_id),
        );
        let inflight = count_query(
            "SELECT count(*) FROM jobs WHERE state IN ('queued','running')",
            None,
        );
        let ws_inflight = count_query(
            "SELECT count(*) FROM jobs WHERE workspace=?1 AND state IN ('queued','running')",
            Some(&job.workspace_id),
        );

        let Ok(total) = total else {
            return json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "error": "unavailable" }),
            );
        };
        let Ok(ws_total) = ws_total else {
            return json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "error": "unavailable" }),
            );
        };
        let Ok(inflight) = inflight else {
            return json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "error": "unavailable" }),
            );
        };
        let Ok(ws_inflight) = ws_inflight else {
            return json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "error": "unavailable" }),
            );
        };

        if total >= MAX_TOTAL_JOBS
            || ws_total >= MAX_WORKSPACE_JOBS
            || inflight >= MAX_INFLIGHT_TOTAL
            || ws_inflight >= MAX_INFLIGHT_WORKSPACE
        {
            return json_response(
                StatusCode::TOO_MANY_REQUESTS,
                json!({ "error": "capacity" }),
            );
        }

        db.execute(
            "INSERT INTO jobs (id, workspace, request, digest, state) VALUES (?1, ?2, ?3, ?4, 'queued')",
            params![id, job.workspace_id, canonical_body, digest],
        )
    };

    if db_outcome.is_err() {
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "error": "unavailable" }),
        );
    }

    broker.pump();
    json_response(StatusCode::ACCEPTED, json!({ "kind": "pending" }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{EncodedFile, SkillInputFile, SkillLanguage};
    use async_trait::async_trait;
    use base64::Engine;
    use tokio::net::TcpListener;

    struct FakeRunner {
        fail_cleanup: AtomicBool,
    }

    #[async_trait]
    impl SkillRunner for FakeRunner {
        async fn reconcile(&self) -> Result<(), SnippetError> {
            Ok(())
        }

        async fn execute_skill(&self, job: &SkillJob) -> Result<SkillResult, SnippetError> {
            if self.fail_cleanup.load(Ordering::SeqCst) {
                return Err(SnippetError::new(FailureCode::CleanupFailed));
            }
            Ok(SkillResult::Completed {
                exit_code: 0,
                stdout: format!("ran {}", job.entrypoint),
                stderr: String::new(),
                files: vec![EncodedFile {
                    path: "out.txt".into(),
                    content: base64::engine::general_purpose::STANDARD.encode(b"ok"),
                }],
            })
        }
    }

    fn sample_job(invocation_id: &str) -> Value {
        let content = base64::engine::general_purpose::STANDARD.encode(b"echo hi");
        let digest = hex::encode(Sha256::digest(b"echo hi"));
        serde_json::to_value(SkillJob {
            kind: "skill".into(),
            version: 1,
            workspace_id: "11111111-1111-4111-8111-111111111111".into(),
            invocation_id: invocation_id.into(),
            package_digest: digest.clone(),
            language: SkillLanguage::Bash,
            entrypoint: "run.sh".into(),
            args: vec![],
            input: json!({ "x": 1 }),
            files: vec![SkillInputFile {
                path: "run.sh".into(),
                content,
                digest,
            }],
        })
        .unwrap()
    }

    #[tokio::test]
    async fn broker_handles_auth_validation_dedup_conflict_and_execution_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("jobs.sqlite").to_string_lossy().to_string();
        let token = "a".repeat(64);
        let runner = Arc::new(FakeRunner {
            fail_cleanup: AtomicBool::new(false),
        });
        let runner_clone = Arc::clone(&runner);

        let broker = SnippetBroker::start(
            BrokerConfig {
                database: db_path,
                token: token.clone(),
                enable_skill_jobs: true,
            },
            move |_owner| Ok(runner_clone),
        )
        .await
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, broker.router()).await.unwrap();
        });

        let client = reqwest::Client::new();
        let base = format!("http://{addr}");

        // 1. Health endpoint is unauthenticated
        let r = client
            .get(format!("{base}/health/skill-runtime"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        let body: Value = r.json().await.unwrap();
        assert_eq!(
            body,
            json!({ "available": true, "profile": "skill-runtime-v1" })
        );

        // 2. Unauthorized without bearer token
        let r = client
            .post(format!("{base}/v1/skill-runtime"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 401);

        // 3. Authenticated runtime probe
        let r = client
            .post(format!("{base}/v1/skill-runtime"))
            .header("authorization", format!("Bearer {token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);

        // 4. Wrong content-type -> 415
        let r = client
            .post(format!("{base}/v1/skill-jobs"))
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "text/plain")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 415);

        // 5. Submit valid job -> 202 pending, then poll -> 200 completed
        let inv = "22222222-2222-4222-8222-222222222222";
        let job = sample_job(inv);
        let r = client
            .post(format!("{base}/v1/skill-jobs"))
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(serde_json::to_string(&job).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 202);

        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        let r = client
            .post(format!("{base}/v1/skill-jobs"))
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(serde_json::to_string(&job).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        let res: Value = r.json().await.unwrap();
        assert_eq!(res["kind"], "completed");
        assert_eq!(res["stdout"], "ran run.sh");

        // 6. Same invocationId with different payload -> 409 request-conflict
        let mut conflicting = job.clone();
        conflicting["input"] = json!({ "x": 2 });
        let r = client
            .post(format!("{base}/v1/skill-jobs"))
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(serde_json::to_string(&conflicting).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 409);

        // 7. Cleanup failure closes broker -> /health/skill-runtime returns 503
        runner.fail_cleanup.store(true, Ordering::SeqCst);
        let job2 = sample_job("33333333-3333-4333-8333-333333333333");
        let r = client
            .post(format!("{base}/v1/skill-jobs"))
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(serde_json::to_string(&job2).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 202);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;

        let r = client
            .get(format!("{base}/health/skill-runtime"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 503);
    }
}
