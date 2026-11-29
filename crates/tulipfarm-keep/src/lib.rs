//! HTTP client for the open-source Keep memory & knowledge service.
//!
//! Mirrors `packages/memory-keep/src/index.ts` and `packages/config/src/keep.ts`.

pub mod scope;

use std::collections::HashMap;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

pub use scope::{
    KEEP_LESSONS_PATH, KEEP_PROFILE_PATH, KeepScope, encode_uuid_base36, keep_agent_scope,
    keep_conversation_scope, keep_member_scope, keep_workspace_knowledge_scope,
    keep_workspace_user,
};

pub const KEEP_DEFAULT_TIMEOUT_MS: u64 = 2000;
pub const KEEP_WRITE_TIMEOUT_MS: u64 = 5000;
pub const KEEP_FORGET_SOURCES_LIMIT: usize = 1000;
pub const KEEP_KNOWLEDGE_ALLOWLIST_LIMIT: usize = 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeepUnavailableReason {
    Timeout,
    Unreachable,
    NotReady,
    Rejected,
    InvalidResponse,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeepErrorCode {
    Invalid,
    Unauthorized,
    PermissionDenied,
    NotFound,
    Conflict,
    PayloadTooLarge,
    LimitExceeded,
    BudgetExceeded,
    Unavailable,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeepUnavailable {
    pub reason: KeepUnavailableReason,
    pub code: Option<KeepErrorCode>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeepDependencyState {
    Disabled,
    NotConfigured,
    Unavailable(KeepUnavailable),
    Available { version: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeepResult<T> {
    Ok(T),
    Unavailable(KeepUnavailable),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepHead {
    pub revision_id: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeepMemoryResult<T> {
    Ok(T),
    Conflict {
        reason: Option<String>,
        current: Option<KeepHead>,
    },
    NotFound,
    Rejected {
        code: KeepErrorCode,
        reason: Option<String>,
    },
    Unavailable(KeepUnavailable),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepMemoryFile {
    pub memory_id: String,
    pub path: String,
    pub revision_id: String,
    pub version: String,
    pub is_head: bool,
    pub head: KeepHead,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepWriteOutcome {
    pub memory_id: String,
    pub head: KeepHead,
    pub seq: i64,
    pub changed: bool,
    pub replayed: bool,
    pub revision_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepMetadataOutcome {
    pub memory_id: String,
    pub head: KeepHead,
    pub seq: i64,
    pub changed: bool,
    pub replayed: bool,
    pub revision_id: String,
    pub path: String,
    pub display_name: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepRevision {
    pub revision_id: String,
    pub seq: i64,
    pub change: String,
    pub created_at: String,
    pub version: String,
    pub path: String,
    pub is_head: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepHistory {
    pub memory_id: String,
    pub revisions: Vec<KeepRevision>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepForgetReceipt {
    pub erasure_seq: i64,
    pub files_affected: Vec<String>,
    pub files_purged: Vec<String>,
    pub revisions_purged: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepListedFile {
    pub memory_id: String,
    pub path: String,
    pub revision_id: String,
    pub version: String,
    pub trashed: bool,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub size_bytes: Option<u64>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeepList {
    pub files: Vec<KeepListedFile>,
    pub next_after: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeepTarget<'a> {
    Path(&'a str),
    MemoryId(&'a str),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeepMemoryContext {
    pub text: String,
    pub tokens: u64,
    pub scope: String,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeepKnowledgeEpisode {
    pub id: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speaker: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurred_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeepKnowledgeIngest {
    pub source_id: String,
    pub replaced: bool,
    pub episodes_added: i64,
    pub episodes_unchanged: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeepKnowledgeCitation {
    pub source_id: String,
    pub source_title: Option<String>,
    pub episode_id: Option<String>,
    pub char_start: Option<i64>,
    pub char_end: Option<i64>,
    pub quote: String,
    pub source_metadata: HashMap<String, String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct KeepKnowledgeHit {
    pub id: String,
    pub score: f64,
    pub source_id: Option<String>,
    pub text: String,
    pub citation: Option<KeepKnowledgeCitation>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct KeepKnowledgeSearch {
    pub hits: Vec<KeepKnowledgeHit>,
    pub omitted: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeepForgetSourceReceipt {
    pub episodes: i64,
    pub chunks: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepForgottenSource {
    pub source_id: String,
    pub receipt: KeepForgetSourceReceipt,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeepForgetSources {
    pub forgotten: Vec<KeepForgottenSource>,
    pub missing: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct KeepConfig {
    pub endpoint: Url,
    pub token: Option<String>,
    pub timeout_ms: u64,
}

#[derive(Debug, thiserror::Error)]
pub enum KeepConfigError {
    #[error("KEEP_ENDPOINT must be an HTTP(S) origin without credentials or a path")]
    InvalidEndpoint,
}

impl KeepConfig {
    /// Reads `KEEP_ENDPOINT` and `KEEP_TOKEN` (or `KEEP_TOKEN_FILE`) from the environment.
    /// Returns `Ok(None)` when `KEEP_ENDPOINT` is unset or blank.
    pub fn from_env() -> Result<Option<Self>, KeepConfigError> {
        let raw = match std::env::var("KEEP_ENDPOINT") {
            Ok(v) if !v.trim().is_empty() => v.trim().to_string(),
            _ => return Ok(None),
        };
        let endpoint = Url::parse(&raw).map_err(|_| KeepConfigError::InvalidEndpoint)?;
        if !matches!(endpoint.scheme(), "http" | "https")
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
            || endpoint.path() != "/"
        {
            return Err(KeepConfigError::InvalidEndpoint);
        }
        let token = std::env::var("KEEP_TOKEN")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| {
                std::env::var("KEEP_TOKEN_FILE")
                    .ok()
                    .and_then(|path| std::fs::read_to_string(path).ok())
            })
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());

        Ok(Some(Self {
            endpoint,
            token,
            timeout_ms: KEEP_WRITE_TIMEOUT_MS,
        }))
    }
}

/// HTTP client for Keep.
#[derive(Debug, Clone)]
pub struct KeepClient {
    http: reqwest::Client,
    endpoint: Url,
    token: Option<String>,
}

impl KeepClient {
    pub fn new(config: KeepConfig) -> Result<Self, reqwest::Error> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_millis(config.timeout_ms))
            .build()?;
        Ok(Self {
            http,
            endpoint: config.endpoint,
            token: config.token,
        })
    }

    pub fn from_env() -> Result<Option<Self>, String> {
        let Some(cfg) = KeepConfig::from_env().map_err(|e| e.to_string())? else {
            return Ok(None);
        };
        let client = Self::new(cfg).map_err(|e| e.to_string())?;
        Ok(Some(client))
    }

    async fn send_json(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<(reqwest::StatusCode, Option<Value>), KeepUnavailable> {
        let Ok(url) = self.endpoint.join(path) else {
            return Err(KeepUnavailable {
                reason: KeepUnavailableReason::Unreachable,
                code: None,
            });
        };
        let mut req = self
            .http
            .request(method.clone(), url)
            .header(reqwest::header::ACCEPT, "application/json");
        if method == reqwest::Method::POST {
            req = req.header(reqwest::header::CONTENT_TYPE, "application/json");
            if let Some(ref token) = self.token {
                req = req.bearer_auth(token);
            }
            if let Some(b) = body {
                req = req.body(b.to_string());
            }
        }
        let resp = match req.send().await {
            Ok(r) => r,
            Err(err) => {
                let reason = if err.is_timeout() {
                    KeepUnavailableReason::Timeout
                } else {
                    KeepUnavailableReason::Unreachable
                };
                return Err(KeepUnavailable { reason, code: None });
            }
        };
        let status = resp.status();
        match resp.bytes().await {
            Ok(bytes) => {
                let parsed = serde_json::from_slice::<Value>(&bytes).ok();
                Ok((status, parsed))
            }
            Err(err) if err.is_timeout() => Err(KeepUnavailable {
                reason: KeepUnavailableReason::Timeout,
                code: None,
            }),
            Err(_) => Ok((status, None)),
        }
    }

    async fn post_memory<T: DeserializeOwned>(
        &self,
        path: &str,
        body: Value,
    ) -> KeepMemoryResult<T> {
        let (status, payload) = match self
            .send_json(reqwest::Method::POST, path, Some(&body))
            .await
        {
            Ok(v) => v,
            Err(u) => return KeepMemoryResult::Unavailable(u),
        };
        if status.is_success() {
            return match payload.and_then(|v| serde_json::from_value::<T>(v).ok()) {
                Some(parsed) => KeepMemoryResult::Ok(parsed),
                None => KeepMemoryResult::Unavailable(KeepUnavailable {
                    reason: KeepUnavailableReason::InvalidResponse,
                    code: None,
                }),
            };
        }
        #[derive(Deserialize)]
        struct RefusalDetails {
            current: Option<KeepHead>,
        }
        #[derive(Deserialize)]
        struct RefusalError {
            code: KeepErrorCode,
            reason: Option<String>,
            details: Option<RefusalDetails>,
        }
        #[derive(Deserialize)]
        struct RefusalBody {
            error: RefusalError,
        }
        let Some(refusal) = payload.and_then(|v| serde_json::from_value::<RefusalBody>(v).ok())
        else {
            return KeepMemoryResult::Unavailable(KeepUnavailable {
                reason: KeepUnavailableReason::InvalidResponse,
                code: None,
            });
        };
        let err = refusal.error;
        match err.code {
            KeepErrorCode::Conflict => KeepMemoryResult::Conflict {
                reason: err.reason,
                current: err.details.and_then(|d| d.current),
            },
            KeepErrorCode::NotFound => KeepMemoryResult::NotFound,
            KeepErrorCode::Unavailable => KeepMemoryResult::Unavailable(KeepUnavailable {
                reason: KeepUnavailableReason::NotReady,
                code: Some(err.code),
            }),
            KeepErrorCode::Unauthorized | KeepErrorCode::Internal => {
                KeepMemoryResult::Unavailable(KeepUnavailable {
                    reason: KeepUnavailableReason::Rejected,
                    code: Some(err.code),
                })
            }
            other => KeepMemoryResult::Rejected {
                code: other,
                reason: err.reason,
            },
        }
    }

    /// `GET /v1/health/ready`
    pub async fn health(&self) -> KeepDependencyState {
        let (status, payload) = match self
            .send_json(reqwest::Method::GET, "/v1/health/ready", None)
            .await
        {
            Ok(v) => v,
            Err(u) => return KeepDependencyState::Unavailable(u),
        };
        #[derive(Deserialize)]
        struct Ready {
            status: String,
            version: String,
        }
        if status.is_success()
            && let Some(r) = payload.and_then(|v| serde_json::from_value::<Ready>(v).ok())
            && r.status == "ready"
        {
            return KeepDependencyState::Available { version: r.version };
        }
        if status == reqwest::StatusCode::SERVICE_UNAVAILABLE {
            return KeepDependencyState::Unavailable(KeepUnavailable {
                reason: KeepUnavailableReason::NotReady,
                code: None,
            });
        }
        KeepDependencyState::Unavailable(KeepUnavailable {
            reason: KeepUnavailableReason::InvalidResponse,
            code: None,
        })
    }

    /// `POST /v1/memory/context`
    pub async fn memory_context(
        &self,
        scope: &KeepScope,
        query: Option<&str>,
        budget_tokens: Option<u64>,
        include_knowledge: Option<bool>,
        include_personal: Option<bool>,
    ) -> KeepResult<KeepMemoryContext> {
        let mut body = serde_json::Map::new();
        body.insert("scope".into(), serde_json::to_value(scope).unwrap());
        if let Some(q) = query {
            body.insert("query".into(), json!(q));
        }
        if let Some(b) = budget_tokens {
            body.insert("budget_tokens".into(), json!(b));
        }
        if let Some(k) = include_knowledge {
            body.insert("include_knowledge".into(), json!(k));
        }
        if let Some(p) = include_personal {
            body.insert("include_personal".into(), json!(p));
        }
        let (status, payload) = match self
            .send_json(
                reqwest::Method::POST,
                "/v1/memory/context",
                Some(&Value::Object(body)),
            )
            .await
        {
            Ok(v) => v,
            Err(u) => return KeepResult::Unavailable(u),
        };
        if !status.is_success() {
            #[derive(Deserialize)]
            struct ErrInner {
                code: KeepErrorCode,
            }
            #[derive(Deserialize)]
            struct ErrBody {
                error: ErrInner,
            }
            if let Some(err) = payload.and_then(|v| serde_json::from_value::<ErrBody>(v).ok()) {
                let reason = if err.error.code == KeepErrorCode::Unavailable {
                    KeepUnavailableReason::NotReady
                } else {
                    KeepUnavailableReason::Rejected
                };
                return KeepResult::Unavailable(KeepUnavailable {
                    reason,
                    code: Some(err.error.code),
                });
            }
            return KeepResult::Unavailable(KeepUnavailable {
                reason: KeepUnavailableReason::InvalidResponse,
                code: None,
            });
        }
        match payload.and_then(|v| serde_json::from_value::<KeepMemoryContext>(v).ok()) {
            Some(ctx) => KeepResult::Ok(ctx),
            None => KeepResult::Unavailable(KeepUnavailable {
                reason: KeepUnavailableReason::InvalidResponse,
                code: None,
            }),
        }
    }

    /// `POST /v1/memory/read`
    pub async fn read(
        &self,
        scope: &KeepScope,
        target: KeepTarget<'_>,
        revision_id: Option<&str>,
    ) -> KeepMemoryResult<KeepMemoryFile> {
        let mut body = target_body(scope, target);
        if let Some(rev) = revision_id {
            body.insert("revision_id".into(), json!(rev));
        }
        self.post_memory("/v1/memory/read", Value::Object(body))
            .await
    }

    /// `POST /v1/memory/write`
    pub async fn write(
        &self,
        scope: &KeepScope,
        path: &str,
        text: &str,
        expected_revision_id: Option<&str>,
        description: Option<&str>,
        idempotency_key: Option<&str>,
    ) -> KeepMemoryResult<KeepWriteOutcome> {
        let mut body = serde_json::Map::new();
        body.insert("scope".into(), serde_json::to_value(scope).unwrap());
        body.insert("path".into(), json!(path));
        body.insert("text".into(), json!(text));
        if let Some(rev) = expected_revision_id {
            body.insert("expected_revision_id".into(), json!(rev));
        }
        if let Some(desc) = description {
            body.insert("description".into(), json!(desc));
        }
        if let Some(key) = idempotency_key {
            body.insert("idempotency_key".into(), json!(key));
        }
        self.post_memory("/v1/memory/write", Value::Object(body))
            .await
    }

    /// `POST /v1/memory/update_metadata`
    pub async fn update_metadata(
        &self,
        scope: &KeepScope,
        target: KeepTarget<'_>,
        expected_revision_id: &str,
        display_name: Option<&str>,
        description: Option<&str>,
    ) -> KeepMemoryResult<KeepMetadataOutcome> {
        let mut body = target_body(scope, target);
        body.insert("expected_revision_id".into(), json!(expected_revision_id));
        if let Some(name) = display_name {
            body.insert("display_name".into(), json!(name));
        }
        if let Some(desc) = description {
            body.insert("description".into(), json!(desc));
        }
        self.post_memory("/v1/memory/update_metadata", Value::Object(body))
            .await
    }

    /// `POST /v1/memory/history`
    pub async fn history(
        &self,
        scope: &KeepScope,
        target: KeepTarget<'_>,
    ) -> KeepMemoryResult<KeepHistory> {
        let body = target_body(scope, target);
        self.post_memory("/v1/memory/history", Value::Object(body))
            .await
    }

    /// `POST /v1/memory/undo`
    pub async fn undo(
        &self,
        scope: &KeepScope,
        target: KeepTarget<'_>,
        expected_revision_id: &str,
        target_revision_id: Option<&str>,
    ) -> KeepMemoryResult<KeepWriteOutcome> {
        let mut body = target_body(scope, target);
        body.insert("expected_revision_id".into(), json!(expected_revision_id));
        if let Some(rev) = target_revision_id {
            body.insert("target_revision_id".into(), json!(rev));
        }
        self.post_memory("/v1/memory/undo", Value::Object(body))
            .await
    }

    /// `POST /v1/memory/delete`
    pub async fn delete(
        &self,
        scope: &KeepScope,
        target: KeepTarget<'_>,
        expected_revision_id: &str,
    ) -> KeepMemoryResult<KeepWriteOutcome> {
        let mut body = target_body(scope, target);
        body.insert("expected_revision_id".into(), json!(expected_revision_id));
        self.post_memory("/v1/memory/delete", Value::Object(body))
            .await
    }

    /// `POST /v1/memory/restore`
    pub async fn restore(
        &self,
        scope: &KeepScope,
        target: KeepTarget<'_>,
    ) -> KeepMemoryResult<KeepWriteOutcome> {
        let body = target_body(scope, target);
        self.post_memory("/v1/memory/restore", Value::Object(body))
            .await
    }

    /// `POST /v1/memory/forget`
    pub async fn forget(
        &self,
        scope: &KeepScope,
        path: Option<&str>,
        memory_id: Option<&str>,
        text: Option<&str>,
    ) -> KeepMemoryResult<KeepForgetReceipt> {
        let mut body = serde_json::Map::new();
        body.insert("scope".into(), serde_json::to_value(scope).unwrap());
        if let Some(p) = path {
            body.insert("path".into(), json!(p));
        }
        if let Some(m) = memory_id {
            body.insert("memory_id".into(), json!(m));
        }
        if let Some(t) = text {
            body.insert("text".into(), json!(t));
        }
        #[derive(Deserialize)]
        struct ForgetResp {
            receipt: KeepForgetReceipt,
        }
        match self
            .post_memory::<ForgetResp>("/v1/memory/forget", Value::Object(body))
            .await
        {
            KeepMemoryResult::Ok(r) => KeepMemoryResult::Ok(r.receipt),
            KeepMemoryResult::Conflict { reason, current } => {
                KeepMemoryResult::Conflict { reason, current }
            }
            KeepMemoryResult::NotFound => KeepMemoryResult::NotFound,
            KeepMemoryResult::Rejected { code, reason } => {
                KeepMemoryResult::Rejected { code, reason }
            }
            KeepMemoryResult::Unavailable(u) => KeepMemoryResult::Unavailable(u),
        }
    }

    /// `POST /v1/memory/list`
    pub async fn list(
        &self,
        scope: &KeepScope,
        include_trashed: Option<bool>,
        after: Option<&str>,
        limit: Option<u64>,
    ) -> KeepMemoryResult<KeepList> {
        let mut body = serde_json::Map::new();
        body.insert("scope".into(), serde_json::to_value(scope).unwrap());
        if let Some(t) = include_trashed {
            body.insert("include_trashed".into(), json!(t));
        }
        if let Some(a) = after {
            body.insert("after".into(), json!(a));
        }
        if let Some(l) = limit {
            body.insert("limit".into(), json!(l));
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct ListResp {
            files: Vec<KeepListedFile>,
            #[serde(default)]
            next_after: Option<String>,
        }
        match self
            .post_memory::<ListResp>("/v1/memory/list", Value::Object(body))
            .await
        {
            KeepMemoryResult::Ok(r) => KeepMemoryResult::Ok(KeepList {
                files: r.files,
                next_after: r.next_after,
            }),
            KeepMemoryResult::Conflict { reason, current } => {
                KeepMemoryResult::Conflict { reason, current }
            }
            KeepMemoryResult::NotFound => KeepMemoryResult::NotFound,
            KeepMemoryResult::Rejected { code, reason } => {
                KeepMemoryResult::Rejected { code, reason }
            }
            KeepMemoryResult::Unavailable(u) => KeepMemoryResult::Unavailable(u),
        }
    }

    /// `POST /v1/knowledge/ingest`
    #[allow(clippy::too_many_arguments)]
    pub async fn ingest_knowledge(
        &self,
        scope: &KeepScope,
        source_id: &str,
        title: &str,
        collection: &str,
        kind: &str,
        episodes: &[KeepKnowledgeEpisode],
        metadata: Option<&HashMap<String, String>>,
        replace: bool,
    ) -> KeepMemoryResult<KeepKnowledgeIngest> {
        let mut body = serde_json::Map::new();
        body.insert("scope".into(), serde_json::to_value(scope).unwrap());
        body.insert("source_id".into(), json!(source_id));
        body.insert("title".into(), json!(title));
        body.insert("collection".into(), json!(collection));
        body.insert("kind".into(), json!(kind));
        body.insert("episodes".into(), serde_json::to_value(episodes).unwrap());
        if let Some(meta) = metadata {
            body.insert("metadata".into(), serde_json::to_value(meta).unwrap());
        }
        if replace {
            body.insert("replace".into(), json!(true));
        }
        #[derive(Deserialize)]
        struct Report {
            episodes_added: i64,
            episodes_unchanged: i64,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct IngestResp {
            source_id: String,
            replaced: bool,
            report: Report,
        }
        match self
            .post_memory::<IngestResp>("/v1/knowledge/ingest", Value::Object(body))
            .await
        {
            KeepMemoryResult::Ok(r) => KeepMemoryResult::Ok(KeepKnowledgeIngest {
                source_id: r.source_id,
                replaced: r.replaced,
                episodes_added: r.report.episodes_added,
                episodes_unchanged: r.report.episodes_unchanged,
            }),
            KeepMemoryResult::Conflict { reason, current } => {
                KeepMemoryResult::Conflict { reason, current }
            }
            KeepMemoryResult::NotFound => KeepMemoryResult::NotFound,
            KeepMemoryResult::Rejected { code, reason } => {
                KeepMemoryResult::Rejected { code, reason }
            }
            KeepMemoryResult::Unavailable(u) => KeepMemoryResult::Unavailable(u),
        }
    }

    /// `POST /v1/knowledge/search`
    pub async fn search_knowledge(
        &self,
        scope: &KeepScope,
        query: &str,
        source_ids: Option<&[String]>,
        collections: Option<&[String]>,
        limit: Option<u64>,
        budget_tokens: Option<u64>,
    ) -> KeepMemoryResult<KeepKnowledgeSearch> {
        let mut body = serde_json::Map::new();
        body.insert("scope".into(), serde_json::to_value(scope).unwrap());
        body.insert("query".into(), json!(query));
        if let Some(ids) = source_ids {
            body.insert("source_ids".into(), json!(ids));
        }
        if let Some(cols) = collections {
            body.insert("collections".into(), json!(cols));
        }
        if let Some(l) = limit {
            body.insert("limit".into(), json!(l));
        }
        if let Some(b) = budget_tokens {
            body.insert("budget_tokens".into(), json!(b));
        }
        #[derive(Deserialize)]
        struct Item {
            id: String,
        }
        #[derive(Deserialize)]
        struct CitationRaw {
            source_id: String,
            source_title: Option<String>,
            episode_id: Option<String>,
            char_start: Option<i64>,
            char_end: Option<i64>,
            quote: String,
            source_metadata: Option<HashMap<String, String>>,
        }
        #[derive(Deserialize)]
        struct HitRaw {
            item: Item,
            score: f64,
            source_id: Option<String>,
            text: String,
            citation: Option<CitationRaw>,
        }
        #[derive(Deserialize)]
        struct SearchResp {
            hits: Vec<HitRaw>,
            #[serde(default)]
            omitted: i64,
        }
        match self
            .post_memory::<SearchResp>("/v1/knowledge/search", Value::Object(body))
            .await
        {
            KeepMemoryResult::Ok(r) => KeepMemoryResult::Ok(KeepKnowledgeSearch {
                omitted: r.omitted,
                hits: r
                    .hits
                    .into_iter()
                    .map(|h| {
                        let source_id = h
                            .source_id
                            .or_else(|| h.citation.as_ref().map(|c| c.source_id.clone()));
                        KeepKnowledgeHit {
                            id: h.item.id,
                            score: h.score,
                            source_id,
                            text: h.text,
                            citation: h.citation.map(|c| KeepKnowledgeCitation {
                                source_id: c.source_id,
                                source_title: c.source_title,
                                episode_id: c.episode_id,
                                char_start: c.char_start,
                                char_end: c.char_end,
                                quote: c.quote,
                                source_metadata: c.source_metadata.unwrap_or_default(),
                            }),
                        }
                    })
                    .collect(),
            }),
            KeepMemoryResult::Conflict { reason, current } => {
                KeepMemoryResult::Conflict { reason, current }
            }
            KeepMemoryResult::NotFound => KeepMemoryResult::NotFound,
            KeepMemoryResult::Rejected { code, reason } => {
                KeepMemoryResult::Rejected { code, reason }
            }
            KeepMemoryResult::Unavailable(u) => KeepMemoryResult::Unavailable(u),
        }
    }

    /// `POST /v1/knowledge/forget_source`
    pub async fn forget_knowledge_source(
        &self,
        scope: &KeepScope,
        source_id: &str,
    ) -> KeepMemoryResult<KeepForgetSourceReceipt> {
        let body = json!({ "scope": scope, "source_id": source_id });
        #[derive(Deserialize)]
        struct Resp {
            receipt: KeepForgetSourceReceipt,
        }
        match self
            .post_memory::<Resp>("/v1/knowledge/forget_source", body)
            .await
        {
            KeepMemoryResult::Ok(r) => KeepMemoryResult::Ok(r.receipt),
            KeepMemoryResult::Conflict { reason, current } => {
                KeepMemoryResult::Conflict { reason, current }
            }
            KeepMemoryResult::NotFound => KeepMemoryResult::NotFound,
            KeepMemoryResult::Rejected { code, reason } => {
                KeepMemoryResult::Rejected { code, reason }
            }
            KeepMemoryResult::Unavailable(u) => KeepMemoryResult::Unavailable(u),
        }
    }

    /// `POST /v1/knowledge/forget_sources`
    pub async fn forget_knowledge_sources(
        &self,
        scope: &KeepScope,
        source_ids: &[String],
    ) -> KeepMemoryResult<KeepForgetSources> {
        let body = json!({ "scope": scope, "source_ids": source_ids });
        self.post_memory("/v1/knowledge/forget_sources", body).await
    }
}

fn target_body(scope: &KeepScope, target: KeepTarget<'_>) -> serde_json::Map<String, Value> {
    let mut body = serde_json::Map::new();
    body.insert("scope".into(), serde_json::to_value(scope).unwrap());
    match target {
        KeepTarget::Path(p) => {
            body.insert("path".into(), json!(p));
        }
        KeepTarget::MemoryId(id) => {
            body.insert("memory_id".into(), json!(id));
        }
    }
    body
}
