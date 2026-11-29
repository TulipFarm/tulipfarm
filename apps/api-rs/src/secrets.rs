//! Wave 2d-1: Workspace Secrets & Secret Request routes (18 routes).
//!
//! Mirrors `apps/api/src/secrets.ts`, `packages/secrets/src/service.ts`,
//! `packages/secrets/src/requests.ts`, and `packages/secrets/src/cipher.ts`.
//!
//! Every route sets `Cache-Control: no-store` and `Referrer-Policy: no-referrer`,
//! enforces same-origin on mutating methods, and returns uniform `{"error":"invalid-secret"}`
//! for input validation failures so secret values are never echoed.

use std::collections::{BTreeMap, HashSet};
use std::sync::LazyLock;

use axum::body::Bytes;
use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Duration, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tulipfarm_access::{
    AccessError, LockMode, WorkspaceRole, current_member, lock_authorization, qualified_table,
    resolve_human,
};
use tulipfarm_keyring::{Keyring, encrypt_compact, parse_keyring_from_env};
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, WorkspaceTx,
};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::extract_user;

const MAX_DESTINATIONS: usize = 10;
const MAX_GRANTS: usize = 50;
const MAX_VALUE_BYTES: usize = 16 * 1024;
const MAX_VARIABLE_NAME_LENGTH: usize = 64;
const TEMPORARY_LIFETIME_SECS: i64 = 24 * 60 * 60;
const REVEALS_COMMON_VERSION: i32 = 69;

static HEADER_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9-]{0,63}$").unwrap());
static RESERVED_HEADER_PREFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:proxy-|sec-|mcp-|x-forwarded-|x-http-method)").unwrap());
static COOKIE_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$").unwrap());
static QUERY_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._~-]{1,64}$").unwrap());
static BODY_FIELD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,64}(?:\.[A-Za-z0-9_-]{1,64}){0,3}$").unwrap());
static VAR_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Z][A-Z0-9_]{0,63}$").unwrap());
static VAR_SUFFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|_)(?:KEY|TOKEN|PASSWORD|LOGIN|SECRET|HEADER)$").unwrap());
static SERVER_IDENTITY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-f]{64}$").unwrap());

const RESERVED_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "host",
    "cookie",
    "cookie2",
    "set-cookie",
    "connection",
    "content-length",
    "content-type",
    "accept",
    "accept-encoding",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
    "origin",
    "referer",
    "user-agent",
    "expect",
    "forwarded",
    "via",
    "range",
    "traceparent",
    "tracestate",
];

// ── Errors ─────────────────────────────────────────────────────────────────

#[derive(Debug)]
enum SecretsApiError {
    Status(StatusCode, &'static str),
}

impl SecretsApiError {
    fn invalid() -> Self {
        Self::Status(StatusCode::BAD_REQUEST, "invalid-secret")
    }
    fn not_found() -> Self {
        Self::Status(StatusCode::NOT_FOUND, "secret-not-found")
    }
    fn conflict() -> Self {
        Self::Status(StatusCode::CONFLICT, "secret-conflict")
    }
    fn unavailable() -> Self {
        Self::Status(StatusCode::CONFLICT, "secret-unavailable")
    }
    fn expired() -> Self {
        Self::Status(StatusCode::GONE, "secret-expired")
    }
    fn disabled() -> Self {
        Self::Status(StatusCode::SERVICE_UNAVAILABLE, "secrets-disabled")
    }
    fn credential_unavailable() -> Self {
        Self::Status(
            StatusCode::SERVICE_UNAVAILABLE,
            "secrets-credential-unavailable",
        )
    }
    fn destination_denied() -> Self {
        Self::Status(StatusCode::BAD_REQUEST, "secret-destination-denied")
    }
    fn placement_required() -> Self {
        Self::Status(StatusCode::BAD_REQUEST, "secret-placement-required")
    }
    fn variable_name_taken() -> Self {
        Self::Status(StatusCode::CONFLICT, "secret-variable-name-taken")
    }
    fn service_unavailable() -> Self {
        Self::Status(StatusCode::SERVICE_UNAVAILABLE, "secrets-unavailable")
    }
}

impl From<AccessError> for SecretsApiError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::not_found()
        } else {
            Self::service_unavailable()
        }
    }
}

impl From<StorageError> for SecretsApiError {
    fn from(_: StorageError) -> Self {
        Self::service_unavailable()
    }
}

impl From<tokio_postgres::Error> for SecretsApiError {
    fn from(_: tokio_postgres::Error) -> Self {
        Self::service_unavailable()
    }
}

impl IntoResponse for SecretsApiError {
    fn into_response(self) -> Response {
        let Self::Status(status, code) = self;
        (status, Json(json!({ "error": code }))).into_response()
    }
}

// ── Middleware & Router ────────────────────────────────────────────────────

async fn secrets_headers_and_origin_guard(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let is_mutating = !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS);
    if is_mutating {
        let origin = req
            .headers()
            .get("origin")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        if origin != state.config.web_origin {
            let mut resp = (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "untrusted-origin" })),
            )
                .into_response();
            attach_no_store_headers(resp.headers_mut());
            return resp;
        }
    }

    let mut resp = next.run(req).await;
    attach_no_store_headers(resp.headers_mut());
    resp
}

fn attach_no_store_headers(headers: &mut HeaderMap) {
    headers.insert("cache-control", HeaderValue::from_static("no-store"));
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
}

pub fn router(state: AppState) -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{workspaceId}/secrets/capabilities",
            get(get_capabilities),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secrets",
            get(list_secrets).post(create_secret),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secrets/{secretId}/history",
            get(get_secret_history),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secrets/{secretId}/replace",
            post(replace_secret),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secrets/{secretId}/take-ownership",
            post(take_secret_ownership),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secrets/{secretId}/destinations",
            put(set_secret_destinations),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secrets/{secretId}/grants",
            put(set_secret_grants),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secrets/{secretId}/expiry",
            put(set_secret_expiry),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secrets/{secretId}/names",
            put(rename_secret),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secrets/{secretId}/reveals",
            get(list_secret_reveals).put(set_secret_reveal),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secrets/{secretId}/save",
            post(save_secret),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secrets/{secretId}",
            delete(delete_secret),
        )
        .route(
            "/v1/workspaces/{workspaceId}/agent-tasks/{taskId}/secret-requests",
            get(list_task_secret_requests),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secret-requests/{requestId}",
            get(get_secret_request),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secret-requests/{requestId}/submit",
            post(submit_secret_request),
        )
        .route(
            "/v1/workspaces/{workspaceId}/secret-requests/{requestId}/decline",
            post(decline_secret_request),
        )
        .layer(middleware::from_fn_with_state(
            state,
            secrets_headers_and_origin_guard,
        ))
}

// ── Shared helpers ─────────────────────────────────────────────────────────

#[allow(clippy::result_large_err)]
async fn require_user_and_runtime(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<
    (
        String,
        std::sync::Arc<tulipfarm_workspace_storage::WorkspaceRuntime>,
    ),
    Response,
> {
    let runtime = state.workspace_runtime.clone().ok_or_else(|| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "secrets-unavailable" })),
        )
            .into_response()
    })?;
    let user = extract_user(state, headers).await.map_err(|resp| {
        if resp.into_response().status() == StatusCode::UNAUTHORIZED {
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "sign-in-required" })),
            )
                .into_response()
        } else {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "secrets-unavailable" })),
            )
                .into_response()
        }
    })?;
    Ok((user.id, runtime))
}

fn load_secrets_keyring() -> Result<Keyring, SecretsApiError> {
    parse_keyring_from_env("INTEGRATION_CREDENTIAL")
        .map_err(|_| SecretsApiError::credential_unavailable())
}

fn require_enabled() -> Result<Keyring, SecretsApiError> {
    parse_keyring_from_env("INTEGRATION_CREDENTIAL").map_err(|_| SecretsApiError::disabled())
}

fn parse_uuid(raw: &str) -> Result<Uuid, SecretsApiError> {
    Uuid::parse_str(raw.trim()).map_err(|_| SecretsApiError::invalid())
}

fn parse_json_body<T: for<'de> Deserialize<'de>>(bytes: &Bytes) -> Result<T, SecretsApiError> {
    if bytes.len() > 64 * 1024 {
        return Err(SecretsApiError::Status(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload-too-large",
        ));
    }
    serde_json::from_slice(bytes).map_err(|_| SecretsApiError::invalid())
}

fn tbl(tx: &WorkspaceTx<'_>, name: &str) -> String {
    let t = if name == "secrets" {
        "tf_secrets".to_string()
    } else {
        format!("tf_secret_{name}")
    };
    qualified_table(&tx.schema, &t)
}

fn canonical_json(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    let k_json = serde_json::to_string(k).unwrap_or_default();
                    format!("{k_json}:{}", canonical_json(&map[k]))
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn placement_digest(placement: &Value) -> String {
    let mut hasher = Sha256::new();
    hasher.update(canonical_json(placement).as_bytes());
    URL_SAFE_NO_PAD.encode(hasher.finalize())
}

fn secret_aad(workspace_id: Uuid, secret_id: Uuid, version: i32, placement: &Value) -> Vec<u8> {
    serde_json::json!([
        "workspace-secret-v1",
        workspace_id.to_string(),
        secret_id.to_string(),
        version,
        placement_digest(placement)
    ])
    .to_string()
    .into_bytes()
}

fn command_digest(kind: &str, input: &Value) -> String {
    let mut hasher = Sha256::new();
    hasher.update(serde_json::json!([kind, input]).to_string().as_bytes());
    URL_SAFE_NO_PAD.encode(hasher.finalize())
}

fn encrypt_secret_value(
    keyring: &Keyring,
    workspace_id: Uuid,
    secret_id: Uuid,
    version: i32,
    placement: &Value,
    value: &Value,
) -> Result<Value, SecretsApiError> {
    let plaintext = serde_json::to_string(value).map_err(|_| SecretsApiError::invalid())?;
    let aad = secret_aad(workspace_id, secret_id, version, placement);
    let env = encrypt_compact(keyring, &plaintext, &aad)
        .map_err(|_| SecretsApiError::credential_unavailable())?;
    serde_json::to_value(env).map_err(|_| SecretsApiError::credential_unavailable())
}

// ── Domain validation ──────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Destination {
    kind: String,
    value: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum DestinationInput {
    Host { host: String },
    Endpoint { url: String },
}

#[derive(Debug, Clone)]
struct PrivateHost {
    host: String,
    http: bool,
}

fn load_private_hosts() -> Vec<PrivateHost> {
    let raw = std::env::var("API_CALL_PRIVATE_HOSTS").unwrap_or_default();
    if raw.trim().is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for entry in raw.split(',') {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("http://") {
            let host = rest.trim_end_matches('/').to_lowercase();
            if !host.is_empty() {
                out.push(PrivateHost { host, http: true });
            }
        } else {
            let host = trimmed
                .strip_prefix("https://")
                .unwrap_or(trimmed)
                .trim_end_matches('/')
                .to_lowercase();
            if !host.is_empty() {
                out.push(PrivateHost { host, http: false });
            }
        }
    }
    out
}

fn validate_secret_kind(kind: &str) -> Result<(), SecretsApiError> {
    match kind {
        "api-key" | "token" | "password" | "username-password" | "header" => Ok(()),
        _ => Err(SecretsApiError::invalid()),
    }
}

fn validate_and_normalize_placement(kind: &str, raw: &Value) -> Result<Value, SecretsApiError> {
    let obj = raw.as_object().ok_or_else(SecretsApiError::invalid)?;
    let p_kind = obj
        .get("kind")
        .and_then(|v| v.as_str())
        .ok_or_else(SecretsApiError::invalid)?;

    let normalized = match p_kind {
        "bearer" | "basic" | "browser" => {
            if obj.len() != 1 {
                return Err(SecretsApiError::invalid());
            }
            json!({ "kind": p_kind })
        }
        "header" => {
            if obj.len() != 2 {
                return Err(SecretsApiError::invalid());
            }
            let name = obj
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or_else(SecretsApiError::invalid)?
                .to_lowercase();
            if !HEADER_NAME_RE.is_match(&name)
                || RESERVED_HEADERS.contains(&name.as_str())
                || RESERVED_HEADER_PREFIX_RE.is_match(&name)
            {
                return Err(SecretsApiError::invalid());
            }
            json!({ "kind": "header", "name": name })
        }
        "cookie" => {
            if obj.len() != 2 {
                return Err(SecretsApiError::invalid());
            }
            let name = obj
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or_else(SecretsApiError::invalid)?;
            if !COOKIE_NAME_RE.is_match(name) {
                return Err(SecretsApiError::invalid());
            }
            json!({ "kind": "cookie", "name": name })
        }
        "query" => {
            if obj.len() != 2 {
                return Err(SecretsApiError::invalid());
            }
            let name = obj
                .get("name")
                .and_then(|v| v.as_str())
                .ok_or_else(SecretsApiError::invalid)?;
            if !QUERY_NAME_RE.is_match(name) {
                return Err(SecretsApiError::invalid());
            }
            json!({ "kind": "query", "name": name })
        }
        "body" => {
            if obj.len() != 3 {
                return Err(SecretsApiError::invalid());
            }
            let format = obj
                .get("format")
                .and_then(|v| v.as_str())
                .ok_or_else(SecretsApiError::invalid)?;
            if format != "json" && format != "form" {
                return Err(SecretsApiError::invalid());
            }
            let fields_arr = obj
                .get("fields")
                .and_then(|v| v.as_array())
                .ok_or_else(SecretsApiError::invalid)?;
            if fields_arr.is_empty() || fields_arr.len() > 2 {
                return Err(SecretsApiError::invalid());
            }
            let mut fields = Vec::with_capacity(fields_arr.len());
            for f in fields_arr {
                let s = f.as_str().ok_or_else(SecretsApiError::invalid)?;
                if !BODY_FIELD_RE.is_match(s) {
                    return Err(SecretsApiError::invalid());
                }
                fields.push(s.to_string());
            }
            json!({ "kind": "body", "format": format, "fields": fields })
        }
        _ => return Err(SecretsApiError::invalid()),
    };

    // placementFits check
    let fits = match p_kind {
        "browser" => kind == "password" || kind == "username-password",
        "body" => {
            let fields = normalized["fields"].as_array().unwrap();
            let unique: HashSet<&str> = fields.iter().filter_map(|v| v.as_str()).collect();
            let expected_len = if kind == "username-password" { 2 } else { 1 };
            unique.len() == fields.len() && fields.len() == expected_len
        }
        _ => {
            if kind == "username-password" {
                p_kind == "basic"
            } else {
                true
            }
        }
    };
    if !fits {
        return Err(SecretsApiError::invalid());
    }

    Ok(normalized)
}

fn validate_secret_value(kind: &str, raw: &Value) -> Result<Value, SecretsApiError> {
    let obj = raw.as_object().ok_or_else(SecretsApiError::invalid)?;
    let valid_text =
        |s: &str| !s.is_empty() && !s.contains('\r') && !s.contains('\n') && !s.contains('\0');

    let normalized = if kind == "username-password" {
        if obj.len() != 2 {
            return Err(SecretsApiError::invalid());
        }
        let u = obj
            .get("username")
            .and_then(|v| v.as_str())
            .ok_or_else(SecretsApiError::invalid)?;
        let p = obj
            .get("password")
            .and_then(|v| v.as_str())
            .ok_or_else(SecretsApiError::invalid)?;
        if !valid_text(u) || !valid_text(p) {
            return Err(SecretsApiError::invalid());
        }
        json!({ "username": u, "password": p })
    } else {
        if obj.len() != 1 {
            return Err(SecretsApiError::invalid());
        }
        let v = obj
            .get("value")
            .and_then(|v| v.as_str())
            .ok_or_else(SecretsApiError::invalid)?;
        if !valid_text(v) {
            return Err(SecretsApiError::invalid());
        }
        json!({ "value": v })
    };

    let serialized = serde_json::to_string(&normalized).map_err(|_| SecretsApiError::invalid())?;
    if serialized.len() > MAX_VALUE_BYTES {
        return Err(SecretsApiError::invalid());
    }
    Ok(normalized)
}

fn normalize_destinations(
    inputs: &[DestinationInput],
    private_hosts: &[PrivateHost],
) -> Result<Vec<Destination>, SecretsApiError> {
    if inputs.is_empty() || inputs.len() > MAX_DESTINATIONS {
        return Err(SecretsApiError::invalid());
    }
    let mut unique: BTreeMap<String, Destination> = BTreeMap::new();
    for input in inputs {
        let dest = match input {
            DestinationInput::Host { host } => {
                if host.is_empty() || host.len() > 253 {
                    return Err(SecretsApiError::invalid());
                }
                let stripped = host
                    .strip_prefix("https://")
                    .or_else(|| host.strip_prefix("HTTPS://"))
                    .unwrap_or(host)
                    .trim_end_matches('/');
                if stripped.is_empty()
                    || stripped.contains('/')
                    || stripped.contains('?')
                    || stripped.contains('#')
                    || stripped.contains('@')
                    || stripped.contains(':')
                {
                    return Err(SecretsApiError::destination_denied());
                }
                let lower = stripped.to_lowercase();
                if private_hosts.iter().any(|p| p.host == lower) {
                    Destination {
                        kind: "host".to_string(),
                        value: lower,
                    }
                } else {
                    let parsed = url::Url::parse(&format!("https://{lower}/"))
                        .map_err(|_| SecretsApiError::destination_denied())?;
                    let hostname = parsed
                        .host_str()
                        .ok_or_else(SecretsApiError::destination_denied)?
                        .to_lowercase();
                    if is_blocked_public_host(&hostname) {
                        return Err(SecretsApiError::destination_denied());
                    }
                    Destination {
                        kind: "host".to_string(),
                        value: hostname,
                    }
                }
            }
            DestinationInput::Endpoint { url } => {
                if url.is_empty() || url.len() > 4096 {
                    return Err(SecretsApiError::invalid());
                }
                let parsed =
                    url::Url::parse(url).map_err(|_| SecretsApiError::destination_denied())?;
                let scheme = parsed.scheme();
                let hostname = parsed
                    .host_str()
                    .ok_or_else(SecretsApiError::destination_denied)?
                    .to_lowercase();
                let private_entry = private_hosts.iter().find(|p| p.host == hostname);
                if scheme == "http" {
                    if !private_entry.map(|p| p.http).unwrap_or(false) {
                        return Err(SecretsApiError::destination_denied());
                    }
                } else if scheme != "https" {
                    return Err(SecretsApiError::destination_denied());
                }
                if private_entry.is_none() && is_blocked_public_host(&hostname) {
                    return Err(SecretsApiError::destination_denied());
                }
                if !parsed.username().is_empty() || parsed.password().is_some() {
                    return Err(SecretsApiError::destination_denied());
                }
                let mut clean = parsed.clone();
                clean.set_fragment(None);
                Destination {
                    kind: "endpoint".to_string(),
                    value: clean.to_string(),
                }
            }
        };
        unique.insert(format!("{}:{}", dest.kind, dest.value), dest);
    }
    Ok(unique.into_values().collect())
}

fn is_blocked_public_host(host: &str) -> bool {
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_private()
                    || v4.is_loopback()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
            }
            std::net::IpAddr::V6(v6) => v6.is_loopback() || v6.is_unspecified(),
        };
    }
    false
}

fn validate_secret_name(raw: &str) -> Result<String, SecretsApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 80 {
        return Err(SecretsApiError::invalid());
    }
    Ok(trimmed.to_string())
}

fn validate_variable_name(raw: &str) -> Result<String, SecretsApiError> {
    let upper = raw.trim().to_uppercase();
    if !VAR_NAME_RE.is_match(&upper) {
        return Err(SecretsApiError::invalid());
    }
    Ok(upper)
}

fn suggest_variable_name(name: &str, kind: &str) -> String {
    let mut slug = String::new();
    let mut prev_underscore = true;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_uppercase());
            prev_underscore = false;
        } else if !prev_underscore {
            slug.push('_');
            prev_underscore = true;
        }
    }
    let slug = slug.trim_matches('_').to_string();
    let slug = if slug.is_empty() || slug.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        format!("SECRET_{slug}").trim_end_matches('_').to_string()
    } else {
        slug
    };
    let suffix = if VAR_SUFFIX_RE.is_match(&slug) {
        ""
    } else {
        match kind {
            "api-key" => "_KEY",
            "token" => "_TOKEN",
            "password" => "_PASSWORD",
            "username-password" => "_LOGIN",
            "header" => "_HEADER",
            _ => "_KEY",
        }
    };
    let max_base = MAX_VARIABLE_NAME_LENGTH.saturating_sub(suffix.len());
    let base: String = slug.chars().take(max_base).collect();
    format!("{}{}", base.trim_end_matches('_'), suffix)
}

fn numbered_variable_name(base: &str, number: usize) -> String {
    let suffix = if number > 1 {
        format!("_{number}")
    } else {
        String::new()
    };
    let max_base = MAX_VARIABLE_NAME_LENGTH.saturating_sub(suffix.len());
    let truncated: String = base.chars().take(max_base).collect();
    format!("{}{}", truncated.trim_end_matches('_'), suffix)
}

fn parse_future_expiry(raw: Option<&str>) -> Result<Option<DateTime<Utc>>, SecretsApiError> {
    let Some(s) = raw else {
        return Ok(None);
    };
    let dt = DateTime::parse_from_rfc3339(s)
        .map_err(|_| SecretsApiError::invalid())?
        .with_timezone(&Utc);
    if dt <= Utc::now() {
        return Err(SecretsApiError::invalid());
    }
    Ok(Some(dt))
}

// ── Database row & access helpers ──────────────────────────────────────────

#[derive(Debug, Clone)]
struct SecretRow {
    id: Uuid,
    owner_membership_id: Uuid,
    name: String,
    variable_name: String,
    kind: String,
    placement: Value,
    placement_source: String,
    lifetime: String,
    origin: Option<Value>,
    expires_at: Option<DateTime<Utc>>,
    version: i32,
    policy_version: i32,
    status: String,
    created_at: DateTime<Utc>,
    replaced_at: Option<DateTime<Utc>>,
    last_used_at: Option<DateTime<Utc>>,
    owner_removed: bool,
    expired: bool,
}

#[derive(Debug, Clone)]
struct SecretAccess {
    owner: bool,
    manage: bool,
    r#use: bool,
    status: &'static str,
}

fn status_of(row: &SecretRow) -> &'static str {
    if row.status == "deleted" {
        "deleted"
    } else if row.expired {
        "expired"
    } else if row.owner_removed {
        "suspended"
    } else {
        "active"
    }
}

fn select_secret_sql(tx: &WorkspaceTx<'_>) -> String {
    format!(
        "SELECT s.id, s.owner_membership_id, s.name, s.variable_name, s.kind, s.placement, \
                s.placement_source, s.lifetime, s.origin, s.expires_at, s.version, \
                s.policy_version, s.status, s.created_at, s.replaced_at, s.last_used_at, \
                (m.removed_at IS NOT NULL) AS owner_removed, \
                (s.expires_at IS NOT NULL AND s.expires_at <= clock_timestamp()) AS expired \
         FROM {} s \
         JOIN {} m ON m.id = s.owner_membership_id",
        tbl(tx, "secrets"),
        qualified_table(&tx.schema, "tf_memberships"),
    )
}

fn row_to_secret(row: &tokio_postgres::Row) -> SecretRow {
    SecretRow {
        id: row.get("id"),
        owner_membership_id: row.get("owner_membership_id"),
        name: row.get("name"),
        variable_name: row.get("variable_name"),
        kind: row.get("kind"),
        placement: row.get("placement"),
        placement_source: row.get("placement_source"),
        lifetime: row.get("lifetime"),
        origin: row.get("origin"),
        expires_at: row.get("expires_at"),
        version: row.get("version"),
        policy_version: row.get("policy_version"),
        status: row.get("status"),
        created_at: row.get("created_at"),
        replaced_at: row.get("replaced_at"),
        last_used_at: row.get("last_used_at"),
        owner_removed: row.get("owner_removed"),
        expired: row.get("expired"),
    }
}

fn grant_match_sql(
    tx: &WorkspaceTx<'_>,
    secret_expr: &str,
    member_expr: &str,
    roles: &str,
) -> String {
    format!(
        "EXISTS (SELECT 1 FROM {} g WHERE g.secret_id = {secret_expr} AND g.role IN ({roles}) \
          AND (g.grantee = 'workspace' OR g.membership_id = {member_expr} \
               OR g.team_id IN (SELECT team_id FROM {} WHERE membership_id = {member_expr})))",
        tbl(tx, "grants"),
        qualified_table(&tx.schema, "tf_member_teams"),
    )
}

async fn load_secret(
    tx: &WorkspaceTx<'_>,
    id: Uuid,
    for_update: bool,
) -> Result<SecretRow, SecretsApiError> {
    let suffix = if for_update { " FOR UPDATE OF s" } else { "" };
    let sql = format!("{} WHERE s.id = $1{suffix}", select_secret_sql(tx));
    let row = tx
        .tx
        .client()
        .query_opt(&sql, &[&id])
        .await?
        .ok_or_else(SecretsApiError::not_found)?;
    Ok(row_to_secret(&row))
}

async fn secret_access(
    tx: &WorkspaceTx<'_>,
    membership_id: Uuid,
    row: &SecretRow,
) -> Result<SecretAccess, SecretsApiError> {
    let status = status_of(row);
    let owner = row.owner_membership_id == membership_id;
    let sql = format!(
        "SELECT {} AS manage, {} AS can_use",
        grant_match_sql(tx, "$1", "$2", "'manage'"),
        grant_match_sql(tx, "$1", "$2", "'use','manage'"),
    );
    let r = tx
        .tx
        .client()
        .query_one(&sql, &[&row.id, &membership_id])
        .await?;
    let grant_manage: bool = r.get("manage");
    let grant_use: bool = r.get("can_use");
    let temporary = row.lifetime == "conversation";
    Ok(SecretAccess {
        owner,
        manage: owner || (!temporary && grant_manage),
        r#use: status == "active" && (owner || (!temporary && grant_use)),
        status,
    })
}

async fn is_unmanaged(tx: &WorkspaceTx<'_>, row: &SecretRow) -> Result<bool, SecretsApiError> {
    if !row.owner_removed {
        return Ok(false);
    }
    let sql = format!(
        "SELECT 1 FROM {} g JOIN {} m ON m.id = g.membership_id \
         WHERE g.secret_id = $1 AND g.role = 'manage' AND m.removed_at IS NULL LIMIT 1",
        tbl(tx, "grants"),
        qualified_table(&tx.schema, "tf_memberships"),
    );
    Ok(tx.tx.client().query_opt(&sql, &[&row.id]).await?.is_none())
}

async fn load_managed(
    tx: &WorkspaceTx<'_>,
    membership_id: Uuid,
    secret_id: Uuid,
) -> Result<(SecretRow, SecretAccess), SecretsApiError> {
    let row = load_secret(tx, secret_id, true).await?;
    let rights = secret_access(tx, membership_id, &row).await?;
    if !rights.manage {
        return Err(SecretsApiError::not_found());
    }
    if rights.status == "deleted" {
        return Err(SecretsApiError::unavailable());
    }
    if rights.status == "expired" {
        return Err(SecretsApiError::expired());
    }
    Ok((row, rights))
}

async fn load_destinations(
    tx: &WorkspaceTx<'_>,
    secret_id: Uuid,
) -> Result<Vec<Destination>, SecretsApiError> {
    let sql = format!(
        "SELECT kind, value FROM {} WHERE secret_id = $1 ORDER BY kind, value",
        tbl(tx, "destinations"),
    );
    let rows = tx.tx.client().query(&sql, &[&secret_id]).await?;
    Ok(rows
        .into_iter()
        .map(|r| Destination {
            kind: r.get("kind"),
            value: r.get("value"),
        })
        .collect())
}

async fn load_grants(tx: &WorkspaceTx<'_>, secret_id: Uuid) -> Result<Vec<Value>, SecretsApiError> {
    let sql = format!(
        "SELECT grantee, membership_id, team_id, role FROM {} WHERE secret_id = $1 ORDER BY grantee",
        tbl(tx, "grants"),
    );
    let rows = tx.tx.client().query(&sql, &[&secret_id]).await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let mid: Option<Uuid> = r.get("membership_id");
            let tid: Option<Uuid> = r.get("team_id");
            let role: String = r.get("role");
            let grantee = if let Some(m) = mid {
                json!({ "kind": "member", "membershipId": m })
            } else if let Some(t) = tid {
                json!({ "kind": "team", "teamId": t })
            } else {
                json!({ "kind": "workspace" })
            };
            json!({ "grantee": grantee, "role": role })
        })
        .collect())
}

async fn summarize_secret(
    tx: &WorkspaceTx<'_>,
    membership_id: Uuid,
    row: &SecretRow,
) -> Result<Value, SecretsApiError> {
    let rights = secret_access(tx, membership_id, row).await?;
    let destinations = load_destinations(tx, row.id).await?;
    let grants = if rights.manage {
        load_grants(tx, row.id).await?
    } else {
        Vec::new()
    };
    Ok(json!({
        "id": row.id,
        "name": row.name,
        "variableName": row.variable_name,
        "kind": row.kind,
        "placement": row.placement,
        "placementSource": row.placement_source,
        "lifetime": row.lifetime,
        "origin": row.origin,
        "destinations": destinations,
        "grants": grants,
        "ownerMembershipId": row.owner_membership_id,
        "status": rights.status,
        "version": row.version,
        "policyVersion": row.policy_version,
        "expiresAt": row.expires_at.map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
        "createdAt": row.created_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "replacedAt": row.replaced_at.map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
        "lastUsedAt": row.last_used_at.map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
        "canManage": rights.manage && rights.status != "deleted",
    }))
}

async fn record_event(
    tx: &WorkspaceTx<'_>,
    secret_id: Uuid,
    actor_membership_id: Option<Uuid>,
    operation: &str,
    details: Value,
) -> Result<(), SecretsApiError> {
    let sql = format!(
        "INSERT INTO {} (id, secret_id, actor_membership_id, operation, details) VALUES ($1,$2,$3,$4,$5)",
        tbl(tx, "events"),
    );
    tx.tx
        .client()
        .execute(
            &sql,
            &[
                &Uuid::new_v4(),
                &secret_id,
                &actor_membership_id,
                &operation,
                &details,
            ],
        )
        .await?;
    Ok(())
}

async fn check_command(
    tx: &WorkspaceTx<'_>,
    membership_id: Uuid,
    request_id: Uuid,
    kind: &str,
    hash: &str,
) -> Result<Option<Value>, SecretsApiError> {
    let sql = format!(
        "SELECT kind, digest, result FROM {} WHERE membership_id = $1 AND request_id = $2",
        tbl(tx, "commands"),
    );
    if let Some(row) = tx
        .tx
        .client()
        .query_opt(&sql, &[&membership_id, &request_id])
        .await?
    {
        let old_kind: String = row.get("kind");
        let old_digest: String = row.get("digest");
        if old_kind != kind || old_digest != hash {
            return Err(SecretsApiError::conflict());
        }
        let result: Value = row.get("result");
        return Ok(Some(result));
    }
    Ok(None)
}

async fn store_command(
    tx: &WorkspaceTx<'_>,
    membership_id: Uuid,
    request_id: Uuid,
    kind: &str,
    hash: &str,
    result: &Value,
) -> Result<(), SecretsApiError> {
    let sql = format!(
        "INSERT INTO {} (membership_id, request_id, kind, digest, result) VALUES ($1,$2,$3,$4,$5)",
        tbl(tx, "commands"),
    );
    tx.tx
        .client()
        .execute(&sql, &[&membership_id, &request_id, &kind, &hash, result])
        .await?;
    Ok(())
}

async fn allocate_variable_name(
    tx: &WorkspaceTx<'_>,
    owner: Uuid,
    requested: Option<String>,
    base: &str,
    except: Option<Uuid>,
) -> Result<String, SecretsApiError> {
    let sql = format!(
        "SELECT variable_name FROM {} WHERE owner_membership_id = $1 AND status = 'active' AND id IS DISTINCT FROM $2",
        tbl(tx, "secrets"),
    );
    let rows = tx.tx.client().query(&sql, &[&owner, &except]).await?;
    let taken: HashSet<String> = rows.into_iter().map(|r| r.get("variable_name")).collect();
    if let Some(req) = requested {
        if taken.contains(&req) {
            return Err(SecretsApiError::variable_name_taken());
        }
        return Ok(req);
    }
    for n in 1usize.. {
        let candidate = numbered_variable_name(base, n);
        if !taken.contains(&candidate) {
            return Ok(candidate);
        }
    }
    unreachable!()
}

#[derive(Debug, Clone, Deserialize)]
struct GrantInput {
    grantee: GranteeInput,
    role: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum GranteeInput {
    Member {
        #[serde(rename = "membershipId")]
        membership_id: String,
    },
    Team {
        #[serde(rename = "teamId")]
        team_id: String,
    },
    Workspace,
}

struct ValidatedGrant {
    key: String,
    membership_id: Option<Uuid>,
    team_id: Option<Uuid>,
    role: String,
}

async fn validate_grants(
    tx: &WorkspaceTx<'_>,
    owner: Uuid,
    input: &[GrantInput],
) -> Result<Vec<ValidatedGrant>, SecretsApiError> {
    if input.len() > MAX_GRANTS {
        return Err(SecretsApiError::invalid());
    }
    let mut unique: BTreeMap<String, ValidatedGrant> = BTreeMap::new();
    for g in input {
        if g.role != "use" && g.role != "manage" {
            return Err(SecretsApiError::invalid());
        }
        let (key, membership_id, team_id) = match &g.grantee {
            GranteeInput::Member { membership_id } => {
                let mid = parse_uuid(membership_id)?;
                if mid == owner {
                    continue;
                }
                let found = tx
                    .tx
                    .client()
                    .query_opt(
                        &format!(
                            "SELECT 1 FROM {} WHERE id = $1 AND removed_at IS NULL",
                            qualified_table(&tx.schema, "tf_memberships")
                        ),
                        &[&mid],
                    )
                    .await?;
                if found.is_none() {
                    return Err(SecretsApiError::invalid());
                }
                (format!("member:{mid}"), Some(mid), None)
            }
            GranteeInput::Team { team_id } => {
                if g.role == "manage" {
                    return Err(SecretsApiError::invalid());
                }
                let tid = parse_uuid(team_id)?;
                let found = tx
                    .tx
                    .client()
                    .query_opt(
                        &format!(
                            "SELECT 1 FROM {} WHERE id = $1",
                            qualified_table(&tx.schema, "tf_teams")
                        ),
                        &[&tid],
                    )
                    .await?;
                if found.is_none() {
                    return Err(SecretsApiError::invalid());
                }
                (format!("team:{tid}"), None, Some(tid))
            }
            GranteeInput::Workspace => {
                if g.role == "manage" {
                    return Err(SecretsApiError::invalid());
                }
                ("workspace".to_string(), None, None)
            }
        };
        if let Some(prev) = unique.get(&key)
            && prev.role == "manage"
        {
            continue;
        }
        unique.insert(
            key.clone(),
            ValidatedGrant {
                key,
                membership_id,
                team_id,
                role: g.role.clone(),
            },
        );
    }
    Ok(unique.into_values().collect())
}

async fn write_grants(
    tx: &WorkspaceTx<'_>,
    secret_id: Uuid,
    actor_membership_id: Uuid,
    entries: &[ValidatedGrant],
) -> Result<(), SecretsApiError> {
    tx.tx
        .client()
        .execute(
            &format!("DELETE FROM {} WHERE secret_id = $1", tbl(tx, "grants")),
            &[&secret_id],
        )
        .await?;
    let sql = format!(
        "INSERT INTO {} (secret_id, grantee, membership_id, team_id, role, granted_by) VALUES ($1,$2,$3,$4,$5,$6)",
        tbl(tx, "grants"),
    );
    for e in entries {
        tx.tx
            .client()
            .execute(
                &sql,
                &[
                    &secret_id,
                    &e.key,
                    &e.membership_id,
                    &e.team_id,
                    &e.role,
                    &actor_membership_id,
                ],
            )
            .await?;
    }
    Ok(())
}

async fn write_destinations(
    tx: &WorkspaceTx<'_>,
    secret_id: Uuid,
    list: &[Destination],
) -> Result<(), SecretsApiError> {
    tx.tx
        .client()
        .execute(
            &format!(
                "DELETE FROM {} WHERE secret_id = $1",
                tbl(tx, "destinations")
            ),
            &[&secret_id],
        )
        .await?;
    let sql = format!(
        "INSERT INTO {} (secret_id, kind, value) VALUES ($1,$2,$3)",
        tbl(tx, "destinations"),
    );
    for d in list {
        tx.tx
            .client()
            .execute(&sql, &[&secret_id, &d.kind, &d.value])
            .await?;
    }
    Ok(())
}

async fn clear_reveals(tx: &WorkspaceTx<'_>, secret_id: Uuid) -> Result<(), SecretsApiError> {
    if tx.common_version >= REVEALS_COMMON_VERSION {
        tx.tx
            .client()
            .execute(
                &format!("DELETE FROM {} WHERE secret_id = $1", tbl(tx, "reveals")),
                &[&secret_id],
            )
            .await?;
    }
    Ok(())
}

async fn bump_policy(tx: &WorkspaceTx<'_>, secret_id: Uuid) -> Result<(), SecretsApiError> {
    tx.tx
        .client()
        .execute(
            &format!(
                "UPDATE {} SET policy_version = policy_version + 1 WHERE id = $1",
                tbl(tx, "secrets")
            ),
            &[&secret_id],
        )
        .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn insert_secret(
    tx: &WorkspaceTx<'_>,
    keyring: &Keyring,
    workspace_id: Uuid,
    owner_membership_id: Uuid,
    name: String,
    requested_var_name: Option<String>,
    kind: &str,
    raw_value: &Value,
    raw_placement: &Value,
    placement_source: &str,
    destinations_in: &[DestinationInput],
    lifetime: &str,
    origin: Option<Value>,
    expires_at_raw: Option<&str>,
    grants_in: &[GrantInput],
    private_hosts: &[PrivateHost],
) -> Result<Uuid, SecretsApiError> {
    validate_secret_kind(kind)?;
    let placement = validate_and_normalize_placement(kind, raw_placement)?;
    let value = validate_secret_value(kind, raw_value)?;
    let destinations = normalize_destinations(destinations_in, private_hosts)?;
    let temporary = lifetime == "conversation";
    if temporary && !grants_in.is_empty() {
        return Err(SecretsApiError::invalid());
    }
    let expires_at = match parse_future_expiry(expires_at_raw)? {
        Some(dt) => Some(dt),
        None if temporary => Some(Utc::now() + Duration::seconds(TEMPORARY_LIFETIME_SECS)),
        None => None,
    };
    let entries = validate_grants(tx, owner_membership_id, grants_in).await?;
    let suggested = suggest_variable_name(&name, kind);
    let variable_name = allocate_variable_name(
        tx,
        owner_membership_id,
        requested_var_name,
        &suggested,
        None,
    )
    .await?;

    let id = Uuid::new_v4();
    let credential = encrypt_secret_value(keyring, workspace_id, id, 1, &placement, &value)?;

    let sql = format!(
        "INSERT INTO {} (id, owner_membership_id, name, kind, placement, placement_source, lifetime, \
         origin, expires_at, credential, status, variable_name) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'active',$11)",
        tbl(tx, "secrets"),
    );
    tx.tx
        .client()
        .execute(
            &sql,
            &[
                &id,
                &owner_membership_id,
                &name,
                &kind,
                &placement,
                &placement_source,
                &lifetime,
                &origin,
                &expires_at,
                &credential,
                &variable_name,
            ],
        )
        .await?;

    write_destinations(tx, id, &destinations).await?;
    write_grants(tx, id, owner_membership_id, &entries).await?;
    let grant_details: Vec<Value> = entries
        .iter()
        .map(|e| json!({ "grantee": e.key, "role": e.role }))
        .collect();
    record_event(
        tx,
        id,
        Some(owner_membership_id),
        "created",
        json!({
            "variableName": variable_name,
            "placement": placement,
            "placementSource": placement_source,
            "lifetime": lifetime,
            "destinations": destinations,
            "expiresAt": expires_at.map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
            "grants": grant_details,
        }),
    )
    .await?;
    Ok(id)
}

// ── Route 1: GET /secrets/capabilities ─────────────────────────────────────

async fn get_capabilities(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id): Path<String>,
) -> Response {
    let (_user_id, _runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if parse_uuid(&workspace_id).is_err() {
        return SecretsApiError::invalid().into_response();
    }
    let enabled = load_secrets_keyring().is_ok();
    Json(json!({ "enabled": enabled })).into_response()
}

// ── Route 2: GET /secrets ──────────────────────────────────────────────────

async fn list_secrets(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let workspace_id = match parse_uuid(&workspace_id_raw) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let user_id = user_id.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, false, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let is_admin = member.role == WorkspaceRole::Admin;

                    let sql = format!(
                        "{} WHERE s.status = 'active' AND (s.owner_membership_id = $1 \
                        OR (s.lifetime = 'saved' AND {}) \
                        OR ($2 AND m.removed_at IS NOT NULL)) \
                     ORDER BY s.lifetime DESC, lower(s.name), s.created_at",
                        select_secret_sql(tx),
                        grant_match_sql(tx, "s.id", "$1", "'use','manage'"),
                    );
                    let rows = tx
                        .tx
                        .client()
                        .query(&sql, &[&actor.membership_id, &is_admin])
                        .await?;
                    let mut secrets = Vec::new();
                    for r in rows {
                        let row = row_to_secret(&r);
                        let rights = secret_access(tx, actor.membership_id, &row).await?;
                        if rights.manage
                            || rights.r#use
                            || rights.owner
                            || (is_admin && is_unmanaged(tx, &row).await?)
                        {
                            secrets.push(summarize_secret(tx, actor.membership_id, &row).await?);
                        }
                    }
                    Ok::<_, SecretsApiError>(json!({ "secrets": secrets }))
                })
            },
        )
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Route 3: POST /secrets ─────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateSecretBody {
    request_id: String,
    name: String,
    variable_name: Option<String>,
    kind: String,
    value: Value,
    placement: Value,
    destinations: Vec<DestinationInput>,
    expires_at: Option<String>,
    #[serde(default)]
    grants: Vec<GrantInput>,
}

async fn create_secret(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    body: Bytes,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let workspace_id = match parse_uuid(&workspace_id_raw) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };
    let keyring = match require_enabled() {
        Ok(k) => k,
        Err(e) => return e.into_response(),
    };
    let input: CreateSecretBody = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    let request_id = match parse_uuid(&input.request_id) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };
    let name = match validate_secret_name(&input.name) {
        Ok(n) => n,
        Err(e) => return e.into_response(),
    };
    let requested_var_name = match input.variable_name.as_deref() {
        Some(v) => match validate_variable_name(v) {
            Ok(n) => Some(n),
            Err(e) => return e.into_response(),
        },
        None => None,
    };
    let private_hosts = load_private_hosts();

    // Digest never includes the secret value.
    let shape = json!({
        "requestId": request_id,
        "name": name,
        "variableName": requested_var_name,
        "kind": input.kind,
        "placement": input.placement,
        "placementSource": "member",
        "lifetime": { "kind": "saved" },
        "expiresAt": input.expires_at,
    });
    let hash = command_digest("create", &shape);

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let user_id = user_id.clone();
                let keyring = keyring.clone();
                let name = name.clone();
                let requested_var_name = requested_var_name.clone();
                let kind = input.kind.clone();
                let value = input.value.clone();
                let placement = input.placement.clone();
                let destinations = input.destinations;
                let expires_at = input.expires_at.clone();
                let grants = input.grants;
                let private_hosts = private_hosts.clone();
                let hash = hash.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                    let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;

                    if let Some(prior) =
                        check_command(tx, actor.membership_id, request_id, "create", &hash).await?
                    {
                        return Ok::<_, SecretsApiError>(prior);
                    }

                    let id = insert_secret(
                        tx,
                        &keyring,
                        workspace_id,
                        actor.membership_id,
                        name,
                        requested_var_name,
                        &kind,
                        &value,
                        &placement,
                        "member",
                        &destinations,
                        "saved",
                        None,
                        expires_at.as_deref(),
                        &grants,
                        &private_hosts,
                    )
                    .await?;
                    let row = load_secret(tx, id, false).await?;
                    let summary = summarize_secret(tx, actor.membership_id, &row).await?;
                    store_command(
                        tx,
                        actor.membership_id,
                        request_id,
                        "create",
                        &hash,
                        &summary,
                    )
                    .await?;
                    Ok(summary)
                })
            },
        )
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Route 4: GET /secrets/{secretId}/history ───────────────────────────────

async fn get_secret_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_id_raw)): Path<(String, String)>,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, secret_id) =
        match (parse_uuid(&workspace_id_raw), parse_uuid(&secret_id_raw)) {
            (Ok(w), Ok(s)) => (w, s),
            _ => return SecretsApiError::invalid().into_response(),
        };

    let res = runtime
        .transaction_try(&workspace_id.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, |tx| {
            let user_id = user_id.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, false, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let row = load_secret(tx, secret_id, false).await?;
                if !secret_access(tx, actor.membership_id, &row).await?.manage {
                    return Err(SecretsApiError::not_found());
                }
                let sql = format!(
                    "SELECT operation, actor_membership_id, details, created_at FROM {} \
                     WHERE secret_id = $1 ORDER BY created_at, id",
                    tbl(tx, "events"),
                );
                let rows = tx.tx.client().query(&sql, &[&row.id]).await?;
                let events: Vec<Value> = rows
                    .into_iter()
                    .map(|r| {
                        let op: String = r.get("operation");
                        let actor_mid: Option<Uuid> = r.get("actor_membership_id");
                        let details: Value = r.get("details");
                        let created_at: DateTime<Utc> = r.get("created_at");
                        json!({
                            "operation": op,
                            "actorMembershipId": actor_mid,
                            "details": details,
                            "createdAt": created_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                        })
                    })
                    .collect();
                Ok::<_, SecretsApiError>(json!({ "events": events }))
            })
        })
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Route 5 & 6: POST /replace and /take-ownership ─────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReplaceSecretBody {
    request_id: String,
    expected_version: i32,
    value: Value,
}

async fn replace_secret(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_id_raw)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    replace_or_take_ownership(state, headers, workspace_id_raw, secret_id_raw, body, false).await
}

async fn take_secret_ownership(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_id_raw)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    replace_or_take_ownership(state, headers, workspace_id_raw, secret_id_raw, body, true).await
}

async fn replace_or_take_ownership(
    state: AppState,
    headers: HeaderMap,
    workspace_id_raw: String,
    secret_id_raw: String,
    body: Bytes,
    take_ownership: bool,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, secret_id) =
        match (parse_uuid(&workspace_id_raw), parse_uuid(&secret_id_raw)) {
            (Ok(w), Ok(s)) => (w, s),
            _ => return SecretsApiError::invalid().into_response(),
        };
    let keyring = match require_enabled() {
        Ok(k) => k,
        Err(e) => return e.into_response(),
    };
    let input: ReplaceSecretBody = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    if input.expected_version <= 0 {
        return SecretsApiError::invalid().into_response();
    }
    let request_id = match parse_uuid(&input.request_id) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };
    let cmd_kind = if take_ownership {
        "take-ownership"
    } else {
        "replace"
    };
    let hash = command_digest(
        cmd_kind,
        &json!({ "id": secret_id, "expectedVersion": input.expected_version }),
    );

    let res = runtime
        .transaction_try(&workspace_id.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, |tx| {
            let user_id = user_id.clone();
            let keyring = keyring.clone();
            let value_raw = input.value.clone();
            let hash = hash.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                if let Some(prior) =
                    check_command(tx, actor.membership_id, request_id, cmd_kind, &hash).await?
                {
                    return Ok::<_, SecretsApiError>(prior);
                }

                let (row, rights) = load_managed(tx, actor.membership_id, secret_id).await?;
                if take_ownership {
                    if rights.status != "suspended" {
                        return Err(SecretsApiError::conflict());
                    }
                } else if rights.status == "suspended" {
                    return Err(SecretsApiError::unavailable());
                }
                if row.version != input.expected_version {
                    return Err(SecretsApiError::conflict());
                }

                let value = validate_secret_value(&row.kind, &value_raw)?;
                let new_version = row.version + 1;
                let new_owner = if take_ownership {
                    actor.membership_id
                } else {
                    row.owner_membership_id
                };
                let new_var_name = if take_ownership {
                    allocate_variable_name(
                        tx,
                        actor.membership_id,
                        None,
                        &row.variable_name,
                        Some(row.id),
                    )
                    .await?
                } else {
                    row.variable_name.clone()
                };
                let credential = encrypt_secret_value(
                    &keyring,
                    workspace_id,
                    row.id,
                    new_version,
                    &row.placement,
                    &value,
                )?;
                let updated = tx
                    .tx.client()
                    .execute(
                        &format!(
                            "UPDATE {} SET credential = $3, version = $2, owner_membership_id = $4, \
                             variable_name = $6, replaced_at = clock_timestamp() \
                             WHERE id = $1 AND version = $5 AND status = 'active'",
                            tbl(tx, "secrets")
                        ),
                        &[
                            &row.id,
                            &new_version,
                            &credential,
                            &new_owner,
                            &row.version,
                            &new_var_name,
                        ],
                    )
                    .await?;
                if updated != 1 {
                    return Err(SecretsApiError::conflict());
                }
                clear_reveals(tx, row.id).await?;

                if take_ownership {
                    tx.tx.client()
                        .execute(
                            &format!(
                                "DELETE FROM {} WHERE secret_id = $1 AND membership_id = $2",
                                tbl(tx, "grants")
                            ),
                            &[&row.id, &actor.membership_id],
                        )
                        .await?;
                    let mut details = json!({
                        "previousOwnerMembershipId": row.owner_membership_id,
                        "version": new_version,
                    });
                    if new_var_name != row.variable_name {
                        details["variableName"] = json!(new_var_name);
                    }
                    record_event(
                        tx,
                        row.id,
                        Some(actor.membership_id),
                        "ownership-taken",
                        details,
                    )
                    .await?;
                } else {
                    record_event(
                        tx,
                        row.id,
                        Some(actor.membership_id),
                        "replaced",
                        json!({ "version": new_version }),
                    )
                    .await?;
                }

                let fresh = load_secret(tx, row.id, false).await?;
                let summary = summarize_secret(tx, actor.membership_id, &fresh).await?;
                store_command(tx, actor.membership_id, request_id, cmd_kind, &hash, &summary)
                    .await?;
                Ok(summary)
            })
        })
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Route 7: PUT /secrets/{secretId}/destinations ──────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetDestinationsBody {
    request_id: String,
    expected_policy_version: i32,
    destinations: Vec<DestinationInput>,
}

async fn set_secret_destinations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_id_raw)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, secret_id) =
        match (parse_uuid(&workspace_id_raw), parse_uuid(&secret_id_raw)) {
            (Ok(w), Ok(s)) => (w, s),
            _ => return SecretsApiError::invalid().into_response(),
        };
    let input: SetDestinationsBody = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    if input.expected_policy_version <= 0 {
        return SecretsApiError::invalid().into_response();
    }
    let request_id = match parse_uuid(&input.request_id) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };
    let private_hosts = load_private_hosts();
    let list = match normalize_destinations(&input.destinations, &private_hosts) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    let hash = command_digest(
        "destinations",
        &json!({
            "id": secret_id,
            "requestId": request_id,
            "expectedPolicyVersion": input.expected_policy_version,
            "destinations": list,
        }),
    );

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let user_id = user_id.clone();
                let list = list.clone();
                let hash = hash.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                    let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    if let Some(prior) =
                        check_command(tx, actor.membership_id, request_id, "destinations", &hash)
                            .await?
                    {
                        return Ok::<_, SecretsApiError>(prior);
                    }
                    let (row, _) = load_managed(tx, actor.membership_id, secret_id).await?;
                    if row.policy_version != input.expected_policy_version {
                        return Err(SecretsApiError::conflict());
                    }
                    write_destinations(tx, row.id, &list).await?;
                    clear_reveals(tx, row.id).await?;
                    bump_policy(tx, row.id).await?;
                    record_event(
                        tx,
                        row.id,
                        Some(actor.membership_id),
                        "destinations-changed",
                        json!({ "destinations": list }),
                    )
                    .await?;
                    let fresh = load_secret(tx, row.id, false).await?;
                    let summary = summarize_secret(tx, actor.membership_id, &fresh).await?;
                    store_command(
                        tx,
                        actor.membership_id,
                        request_id,
                        "destinations",
                        &hash,
                        &summary,
                    )
                    .await?;
                    Ok(summary)
                })
            },
        )
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Route 8: PUT /secrets/{secretId}/grants ────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetGrantsBody {
    request_id: String,
    expected_policy_version: i32,
    grants: Vec<GrantInput>,
}

async fn set_secret_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_id_raw)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, secret_id) =
        match (parse_uuid(&workspace_id_raw), parse_uuid(&secret_id_raw)) {
            (Ok(w), Ok(s)) => (w, s),
            _ => return SecretsApiError::invalid().into_response(),
        };
    let input: SetGrantsBody = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    if input.expected_policy_version <= 0 {
        return SecretsApiError::invalid().into_response();
    }
    let request_id = match parse_uuid(&input.request_id) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };
    let raw_body_val: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let hash = command_digest("grants", &json!({ "id": secret_id, "body": raw_body_val }));

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let user_id = user_id.clone();
                let grants = input.grants;
                let hash = hash.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                    let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    if let Some(prior) =
                        check_command(tx, actor.membership_id, request_id, "grants", &hash).await?
                    {
                        return Ok::<_, SecretsApiError>(prior);
                    }
                    let (row, rights) = load_managed(tx, actor.membership_id, secret_id).await?;
                    if row.lifetime == "conversation" {
                        return Err(SecretsApiError::invalid());
                    }
                    if row.policy_version != input.expected_policy_version {
                        return Err(SecretsApiError::conflict());
                    }
                    let entries = validate_grants(tx, row.owner_membership_id, &grants).await?;

                    let existing_grants = load_grants(tx, row.id).await?;
                    let mut before: Vec<String> = existing_grants
                        .iter()
                        .filter(|g| g["role"] == "manage" && g["grantee"]["kind"] == "member")
                        .filter_map(|g| g["grantee"]["membershipId"].as_str().map(str::to_string))
                        .collect();
                    before.sort();
                    let mut after: Vec<String> = entries
                        .iter()
                        .filter(|e| e.role == "manage")
                        .filter_map(|e| e.membership_id.map(|m| m.to_string()))
                        .collect();
                    after.sort();

                    if !rights.owner && before != after {
                        let actor_str = actor.membership_id.to_string();
                        let removed_self: Vec<String> = before
                            .iter()
                            .filter(|m| *m != &actor_str)
                            .cloned()
                            .collect();
                        if removed_self != after {
                            return Err(SecretsApiError::not_found());
                        }
                    }

                    write_grants(tx, row.id, actor.membership_id, &entries).await?;
                    bump_policy(tx, row.id).await?;
                    let grant_details: Vec<Value> = entries
                        .iter()
                        .map(|e| json!({ "grantee": e.key, "role": e.role }))
                        .collect();
                    record_event(
                        tx,
                        row.id,
                        Some(actor.membership_id),
                        "grants-changed",
                        json!({ "grants": grant_details }),
                    )
                    .await?;
                    let fresh = load_secret(tx, row.id, false).await?;
                    let summary = summarize_secret(tx, actor.membership_id, &fresh).await?;
                    store_command(
                        tx,
                        actor.membership_id,
                        request_id,
                        "grants",
                        &hash,
                        &summary,
                    )
                    .await?;
                    Ok(summary)
                })
            },
        )
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Route 9: PUT /secrets/{secretId}/expiry ────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetExpiryBody {
    request_id: String,
    expected_policy_version: i32,
    expires_at: Option<String>,
}

async fn set_secret_expiry(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_id_raw)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, secret_id) =
        match (parse_uuid(&workspace_id_raw), parse_uuid(&secret_id_raw)) {
            (Ok(w), Ok(s)) => (w, s),
            _ => return SecretsApiError::invalid().into_response(),
        };
    let input: SetExpiryBody = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    if input.expected_policy_version <= 0 {
        return SecretsApiError::invalid().into_response();
    }
    let request_id = match parse_uuid(&input.request_id) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };
    let expires_at = match parse_future_expiry(input.expires_at.as_deref()) {
        Ok(dt) => dt,
        Err(e) => return e.into_response(),
    };
    let hash = command_digest(
        "expiry",
        &json!({
            "id": secret_id,
            "requestId": request_id,
            "expectedPolicyVersion": input.expected_policy_version,
            "expiresAt": input.expires_at,
        }),
    );

    let res = runtime
        .transaction_try(&workspace_id.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, |tx| {
            let user_id = user_id.clone();
            let hash = hash.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                if let Some(prior) =
                    check_command(tx, actor.membership_id, request_id, "expiry", &hash).await?
                {
                    return Ok::<_, SecretsApiError>(prior);
                }
                let (row, _) = load_managed(tx, actor.membership_id, secret_id).await?;
                if row.policy_version != input.expected_policy_version {
                    return Err(SecretsApiError::conflict());
                }
                if row.lifetime == "conversation" && expires_at.is_none() {
                    return Err(SecretsApiError::invalid());
                }
                tx.tx.client()
                    .execute(
                        &format!(
                            "UPDATE {} SET expires_at = $2 WHERE id = $1",
                            tbl(tx, "secrets")
                        ),
                        &[&row.id, &expires_at],
                    )
                    .await?;
                bump_policy(tx, row.id).await?;
                record_event(
                    tx,
                    row.id,
                    Some(actor.membership_id),
                    "expiry-changed",
                    json!({
                        "expiresAt": expires_at.map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
                    }),
                )
                .await?;
                let fresh = load_secret(tx, row.id, false).await?;
                let summary = summarize_secret(tx, actor.membership_id, &fresh).await?;
                store_command(tx, actor.membership_id, request_id, "expiry", &hash, &summary)
                    .await?;
                Ok(summary)
            })
        })
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Route 10: PUT /secrets/{secretId}/names ────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenameSecretBody {
    name: Option<String>,
    variable_name: Option<String>,
}

async fn rename_secret(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_id_raw)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, secret_id) =
        match (parse_uuid(&workspace_id_raw), parse_uuid(&secret_id_raw)) {
            (Ok(w), Ok(s)) => (w, s),
            _ => return SecretsApiError::invalid().into_response(),
        };
    let input: RenameSecretBody = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    if input.name.is_none() && input.variable_name.is_none() {
        return SecretsApiError::invalid().into_response();
    }
    let new_name = match input.name.as_deref() {
        Some(n) => match validate_secret_name(n) {
            Ok(v) => Some(v),
            Err(e) => return e.into_response(),
        },
        None => None,
    };
    let new_var = match input.variable_name.as_deref() {
        Some(v) => match validate_variable_name(v) {
            Ok(v) => Some(v),
            Err(e) => return e.into_response(),
        },
        None => None,
    };

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let user_id = user_id.clone();
                let new_name = new_name.clone();
                let new_var = new_var.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                    let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let (row, _) = load_managed(tx, actor.membership_id, secret_id).await?;
                    let name = new_name.unwrap_or_else(|| row.name.clone());
                    let variable_name = match new_var {
                        Some(v) if v != row.variable_name => {
                            allocate_variable_name(
                                tx,
                                row.owner_membership_id,
                                Some(v),
                                &row.variable_name,
                                Some(row.id),
                            )
                            .await?
                        }
                        _ => row.variable_name.clone(),
                    };
                    if name != row.name || variable_name != row.variable_name {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {} SET name = $2, variable_name = $3 WHERE id = $1",
                                    tbl(tx, "secrets")
                                ),
                                &[&row.id, &name, &variable_name],
                            )
                            .await?;
                        let mut details = serde_json::Map::new();
                        if name != row.name {
                            details.insert("name".to_string(), json!(name));
                        }
                        if variable_name != row.variable_name {
                            details.insert("variableName".to_string(), json!(variable_name));
                        }
                        record_event(
                            tx,
                            row.id,
                            Some(actor.membership_id),
                            "renamed",
                            Value::Object(details),
                        )
                        .await?;
                    }
                    let fresh = load_secret(tx, row.id, false).await?;
                    summarize_secret(tx, actor.membership_id, &fresh).await
                })
            },
        )
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Route 11 & 12: GET/PUT /secrets/{secretId}/reveals ─────────────────────

async fn list_secret_reveals(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_id_raw)): Path<(String, String)>,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, secret_id) =
        match (parse_uuid(&workspace_id_raw), parse_uuid(&secret_id_raw)) {
            (Ok(w), Ok(s)) => (w, s),
            _ => return SecretsApiError::invalid().into_response(),
        };

    let res = runtime
        .transaction_try(&workspace_id.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, |tx| {
            let user_id = user_id.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, false, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let row = load_secret(tx, secret_id, false).await?;
                if !secret_access(tx, actor.membership_id, &row).await?.owner {
                    return Err(SecretsApiError::not_found());
                }
                if tx.common_version < REVEALS_COMMON_VERSION {
                    return Ok::<_, SecretsApiError>(json!({ "reveals": [] }));
                }
                let sql = format!(
                    "SELECT server_identity, granted_at FROM {} WHERE secret_id = $1 ORDER BY granted_at",
                    tbl(tx, "reveals"),
                );
                let rows = tx.tx.client().query(&sql, &[&row.id]).await?;
                let reveals: Vec<Value> = rows
                    .into_iter()
                    .map(|r| {
                        let sid: String = r.get("server_identity");
                        let granted_at: DateTime<Utc> = r.get("granted_at");
                        json!({
                            "serverIdentity": sid,
                            "grantedAt": granted_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                        })
                    })
                    .collect();
                Ok(json!({ "reveals": reveals }))
            })
        })
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetRevealBody {
    server_identity: String,
    revealed: bool,
}

async fn set_secret_reveal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_id_raw)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, secret_id) =
        match (parse_uuid(&workspace_id_raw), parse_uuid(&secret_id_raw)) {
            (Ok(w), Ok(s)) => (w, s),
            _ => return SecretsApiError::invalid().into_response(),
        };
    if let Err(e) = require_enabled() {
        return e.into_response();
    }
    let input: SetRevealBody = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    if !SERVER_IDENTITY_RE.is_match(&input.server_identity) {
        return SecretsApiError::invalid().into_response();
    }

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let user_id = user_id.clone();
                let server_identity = input.server_identity.clone();
                let revealed = input.revealed;
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                    let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    let row = load_secret(tx, secret_id, true).await?;
                    let rights = secret_access(tx, actor.membership_id, &row).await?;
                    if !rights.owner {
                        return Err(SecretsApiError::not_found());
                    }
                    if rights.status != "active"
                        || row.lifetime != "saved"
                        || tx.common_version < REVEALS_COMMON_VERSION
                    {
                        return Err(SecretsApiError::unavailable());
                    }
                    let changed = if revealed {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "INSERT INTO {} (secret_id, server_identity, granted_by) \
                                 VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
                                    tbl(tx, "reveals")
                                ),
                                &[&row.id, &server_identity, &actor.membership_id],
                            )
                            .await?
                    } else {
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "DELETE FROM {} WHERE secret_id = $1 AND server_identity = $2",
                                    tbl(tx, "reveals")
                                ),
                                &[&row.id, &server_identity],
                            )
                            .await?
                    };
                    if changed > 0 {
                        if !revealed {
                            bump_policy(tx, row.id).await?;
                        }
                        record_event(
                            tx,
                            row.id,
                            Some(actor.membership_id),
                            if revealed {
                                "reveal-granted"
                            } else {
                                "reveal-revoked"
                            },
                            json!({ "serverIdentity": server_identity }),
                        )
                        .await?;
                    }
                    Ok::<_, SecretsApiError>(json!({
                        "serverIdentity": server_identity,
                        "revealed": revealed,
                    }))
                })
            },
        )
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Route 13: POST /secrets/{secretId}/save ────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveSecretBody {
    request_id: String,
    expected_policy_version: i32,
    name: Option<String>,
    expires_at: Option<String>,
}

async fn save_secret(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_id_raw)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, secret_id) =
        match (parse_uuid(&workspace_id_raw), parse_uuid(&secret_id_raw)) {
            (Ok(w), Ok(s)) => (w, s),
            _ => return SecretsApiError::invalid().into_response(),
        };
    let input: SaveSecretBody = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    if input.expected_policy_version <= 0 {
        return SecretsApiError::invalid().into_response();
    }
    let request_id = match parse_uuid(&input.request_id) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };
    let validated_name = match input.name.as_deref() {
        Some(n) => match validate_secret_name(n) {
            Ok(v) => Some(v),
            Err(e) => return e.into_response(),
        },
        None => None,
    };
    let expires_at = match parse_future_expiry(input.expires_at.as_deref()) {
        Ok(dt) => dt,
        Err(e) => return e.into_response(),
    };
    let hash = command_digest(
        "save",
        &json!({
            "id": secret_id,
            "requestId": request_id,
            "expectedPolicyVersion": input.expected_policy_version,
            "name": input.name,
            "expiresAt": input.expires_at,
        }),
    );

    let res = runtime
        .transaction_try(&workspace_id.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, |tx| {
            let user_id = user_id.clone();
            let validated_name = validated_name.clone();
            let hash = hash.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                if let Some(prior) =
                    check_command(tx, actor.membership_id, request_id, "save", &hash).await?
                {
                    return Ok::<_, SecretsApiError>(prior);
                }
                let (row, rights) = load_managed(tx, actor.membership_id, secret_id).await?;
                if !rights.owner || row.lifetime != "conversation" {
                    return Err(SecretsApiError::invalid());
                }
                if row.policy_version != input.expected_policy_version {
                    return Err(SecretsApiError::conflict());
                }
                let name = validated_name.unwrap_or_else(|| row.name.clone());
                let variable_name = if name == row.name {
                    row.variable_name.clone()
                } else {
                    let base = suggest_variable_name(&name, &row.kind);
                    allocate_variable_name(tx, row.owner_membership_id, None, &base, Some(row.id))
                        .await?
                };
                tx.tx.client()
                    .execute(
                        &format!(
                            "UPDATE {} SET lifetime = 'saved', origin = NULL, expires_at = $2, \
                             name = $3, variable_name = $4 WHERE id = $1",
                            tbl(tx, "secrets")
                        ),
                        &[&row.id, &expires_at, &name, &variable_name],
                    )
                    .await?;
                bump_policy(tx, row.id).await?;
                let mut details = json!({
                    "expiresAt": expires_at.map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
                });
                if variable_name != row.variable_name {
                    details["variableName"] = json!(variable_name);
                }
                record_event(tx, row.id, Some(actor.membership_id), "saved", details).await?;
                let fresh = load_secret(tx, row.id, false).await?;
                let summary = summarize_secret(tx, actor.membership_id, &fresh).await?;
                store_command(tx, actor.membership_id, request_id, "save", &hash, &summary)
                    .await?;
                Ok(summary)
            })
        })
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Route 14: DELETE /secrets/{secretId} ───────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteSecretBody {
    request_id: String,
    expected_version: i32,
}

async fn delete_secret(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_id_raw)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, secret_id) =
        match (parse_uuid(&workspace_id_raw), parse_uuid(&secret_id_raw)) {
            (Ok(w), Ok(s)) => (w, s),
            _ => return SecretsApiError::invalid().into_response(),
        };
    let input: DeleteSecretBody = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    if input.expected_version <= 0 {
        return SecretsApiError::invalid().into_response();
    }
    let request_id = match parse_uuid(&input.request_id) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };
    let hash = command_digest(
        "delete",
        &json!({
            "id": secret_id,
            "requestId": request_id,
            "expectedVersion": input.expected_version,
        }),
    );

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let user_id = user_id.clone();
                let hash = hash.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                    let member = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    if let Some(prior) =
                        check_command(tx, actor.membership_id, request_id, "delete", &hash).await?
                    {
                        return Ok::<_, SecretsApiError>(prior);
                    }
                    let row = load_secret(tx, secret_id, true).await?;
                    let rights = secret_access(tx, actor.membership_id, &row).await?;
                    let admin_unmanaged =
                        member.role == WorkspaceRole::Admin && is_unmanaged(tx, &row).await?;
                    if !rights.manage && !admin_unmanaged {
                        return Err(SecretsApiError::not_found());
                    }
                    if row.status == "deleted" {
                        return Err(SecretsApiError::unavailable());
                    }
                    if row.version != input.expected_version {
                        return Err(SecretsApiError::conflict());
                    }
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {} SET status = 'deleted', credential = NULL, \
                             version = version + 1, deleted_at = clock_timestamp() \
                             WHERE id = $1 AND status = 'active'",
                                tbl(tx, "secrets")
                            ),
                            &[&row.id],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {} WHERE secret_id = $1", tbl(tx, "grants")),
                            &[&row.id],
                        )
                        .await?;
                    clear_reveals(tx, row.id).await?;
                    record_event(tx, row.id, Some(actor.membership_id), "deleted", json!({}))
                        .await?;
                    let out = json!({ "deleted": true });
                    store_command(tx, actor.membership_id, request_id, "delete", &hash, &out)
                        .await?;
                    Ok(out)
                })
            },
        )
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Secret Requests helpers & Routes 15-18 ─────────────────────────────────

struct SecretRequestRow {
    id: Uuid,
    membership_id: Uuid,
    origin: Value,
    purpose: String,
    fields: Value,
    destinations: Value,
    status: String,
    revision: i32,
    decline_reason: Option<String>,
    expires_at: DateTime<Utc>,
    expired: bool,
}

async fn load_secret_request(
    tx: &WorkspaceTx<'_>,
    id: Uuid,
    for_update: bool,
) -> Result<SecretRequestRow, SecretsApiError> {
    let suffix = if for_update { " FOR UPDATE" } else { "" };
    let sql = format!(
        "SELECT id, membership_id, origin, purpose, fields, destinations, status, revision, \
                decline_reason, expires_at, (expires_at <= clock_timestamp()) AS expired \
         FROM {} WHERE id = $1{suffix}",
        tbl(tx, "requests"),
    );
    let r = tx
        .tx
        .client()
        .query_opt(&sql, &[&id])
        .await?
        .ok_or_else(SecretsApiError::not_found)?;
    Ok(SecretRequestRow {
        id: r.get("id"),
        membership_id: r.get("membership_id"),
        origin: r.get("origin"),
        purpose: r.get("purpose"),
        fields: r.get("fields"),
        destinations: r.get("destinations"),
        status: r.get("status"),
        revision: r.get("revision"),
        decline_reason: r.get("decline_reason"),
        expires_at: r.get("expires_at"),
        expired: r.get("expired"),
    })
}

fn secret_origin_of(req_origin: &Value) -> Value {
    if req_origin["kind"] == "chat" {
        json!({ "kind": "chat", "conversationId": req_origin["conversationId"] })
    } else {
        json!({ "kind": "task", "taskId": req_origin["taskId"], "runId": req_origin["runId"] })
    }
}

async fn finish_secret_request(
    tx: &WorkspaceTx<'_>,
    workspace_id: Uuid,
    row: &SecretRequestRow,
    status: &str,
    decline_reason: Option<&str>,
    references: Option<&[Value]>,
    command_id: Option<Uuid>,
) -> Result<bool, SecretsApiError> {
    let updated = tx
        .tx.client()
        .execute(
            &format!(
                "UPDATE {} SET status = $2, revision = revision + 1, settled_at = clock_timestamp(), \
                 decline_reason = $3 WHERE id = $1 AND status = 'waiting'",
                tbl(tx, "requests")
            ),
            &[&row.id, &status, &decline_reason],
        )
        .await?;
    if updated == 0 {
        return Ok(false);
    }

    // If this request came from a chat turn, settle the matching tf_conversation_requests row.
    if row.origin["kind"] == "chat"
        && let (Some(conv_id_str), Some(conv_req_id_str)) = (
            row.origin["conversationId"].as_str(),
            row.origin["conversationRequestId"].as_str(),
        )
        && let (Ok(conv_id), Ok(conv_req_id)) = (
            Uuid::parse_str(conv_id_str),
            Uuid::parse_str(conv_req_id_str),
        )
    {
        settle_chat_secret_request(
            tx,
            workspace_id,
            conv_id,
            conv_req_id,
            row.id,
            row.membership_id,
            status,
            decline_reason,
            references,
            command_id,
        )
        .await?;
    }

    Ok(true)
}

#[allow(clippy::too_many_arguments)]
async fn settle_chat_secret_request(
    tx: &WorkspaceTx<'_>,
    workspace_id: Uuid,
    conversation_id: Uuid,
    conv_request_id: Uuid,
    secret_request_id: Uuid,
    membership_id: Uuid,
    status: &str,
    decline_reason: Option<&str>,
    references: Option<&[Value]>,
    command_id: Option<Uuid>,
) -> Result<(), SecretsApiError> {
    let req_table = qualified_table(&tx.schema, "tf_conversation_requests");
    let conv_row = tx
        .tx
        .client()
        .query_opt(
            &format!(
                "SELECT id, turn_id, revision, status, membership_id, answer_schema \
                 FROM {req_table} WHERE id = $1 AND conversation_id = $2 FOR UPDATE"
            ),
            &[&conv_request_id, &conversation_id],
        )
        .await?;
    let Some(cr) = conv_row else {
        return Ok(());
    };
    let cr_status: String = cr.get("status");
    if cr_status != "pending" {
        return Ok(());
    }
    let cr_membership_id: Uuid = cr.get("membership_id");
    let answer_schema: Value = cr.get("answer_schema");
    if answer_schema["kind"] != "secrets"
        || answer_schema["secretRequestId"].as_str() != Some(&secret_request_id.to_string())
        || cr_membership_id != membership_id
    {
        return Err(SecretsApiError::not_found());
    }
    let turn_id: Uuid = cr.get("turn_id");
    let revision: i32 = cr.get("revision");

    let target_status = if status == "provided" || status == "declined" {
        let cmd_id = command_id.unwrap_or_else(Uuid::new_v4);
        let response_id = Uuid::new_v4();
        let answer = if status == "provided" {
            json!({
                "kind": "secrets",
                "status": "provided",
                "references": references.unwrap_or(&[]),
            })
        } else {
            json!({
                "kind": "secrets",
                "status": "declined",
                "reason": decline_reason,
            })
        };
        let outcome = json!({
            "requestId": conv_request_id,
            "revision": revision,
            "status": "answered",
            "responseId": response_id,
        });
        let digest_str = command_digest(
            "answer",
            &json!({ "requestId": conv_request_id, "answer": answer }),
        );
        tx.tx.client()
            .execute(
                &format!(
                    "INSERT INTO {} (membership_id, command_id, operation, conversation_id, input_digest, outcome) \
                     VALUES ($1,$2,'answer',$3,$4,$5) ON CONFLICT DO NOTHING",
                    qualified_table(&tx.schema, "tf_conversation_commands")
                ),
                &[&membership_id, &cmd_id, &conversation_id, &digest_str, &outcome],
            )
            .await?;
        tx.tx.client()
            .execute(
                &format!(
                    "INSERT INTO {} (id, conversation_id, request_id, request_revision, membership_id, command_id, answer) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7)",
                    qualified_table(&tx.schema, "tf_conversation_responses")
                ),
                &[
                    &response_id,
                    &conversation_id,
                    &conv_request_id,
                    &revision,
                    &membership_id,
                    &cmd_id,
                    &answer,
                ],
            )
            .await?;
        "answered"
    } else if status == "expired" {
        "expired"
    } else {
        "cancelled"
    };

    tx.tx.client()
        .execute(
            &format!(
                "UPDATE {req_table} SET status = $2, revision = revision + 1, settled_at = clock_timestamp() \
                 WHERE id = $1"
            ),
            &[&conv_request_id, &target_status],
        )
        .await?;
    tx.tx
        .client()
        .execute(
            &format!(
                "UPDATE {} SET status = 'queued' WHERE id = $1 AND status = 'waiting'",
                qualified_table(&tx.schema, "tf_conversation_turns")
            ),
            &[&turn_id],
        )
        .await?;
    let payload = json!({
        "workspaceId": workspace_id,
        "conversationId": conversation_id,
        "turnId": turn_id,
    })
    .to_string();
    let _ = tx
        .tx
        .client()
        .execute(
            "SELECT pg_notify('tf_conversation_changes', $1)",
            &[&payload],
        )
        .await;
    Ok(())
}

async fn matching_secret_options(
    tx: &WorkspaceTx<'_>,
    membership_id: Uuid,
    row: &SecretRequestRow,
    field: &Value,
) -> Result<Vec<Value>, SecretsApiError> {
    let field_kind = field["kind"].as_str().unwrap_or("");
    let field_placement = field.get("placement").filter(|v| !v.is_null());
    let req_origin = secret_origin_of(&row.origin);
    let wanted_dests: Vec<Destination> =
        serde_json::from_value(row.destinations.clone()).unwrap_or_default();

    let sql = format!(
        "{} WHERE s.status = 'active' AND s.kind = $1 \
           AND (s.expires_at IS NULL OR s.expires_at > clock_timestamp()) \
         ORDER BY lower(s.name), s.created_at LIMIT 200",
        select_secret_sql(tx),
    );
    let candidates = tx.tx.client().query(&sql, &[&field_kind]).await?;
    let mut out = Vec::new();
    for c in candidates {
        let secret = row_to_secret(&c);
        if !secret_access(tx, membership_id, &secret).await?.r#use {
            continue;
        }
        if secret.lifetime == "conversation" && secret.origin.as_ref() != Some(&req_origin) {
            continue;
        }
        if let Some(fp) = field_placement
            && canonical_json(fp) != canonical_json(&secret.placement)
        {
            continue;
        }
        let own_dests = load_destinations(tx, secret.id).await?;
        if !wanted_dests.iter().all(|w| own_dests.contains(w)) {
            continue;
        }
        out.push(json!({
            "secretId": secret.id,
            "name": secret.name,
            "lifetime": secret.lifetime,
            "placement": secret.placement,
            "expiresAt": secret.expires_at.map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
        }));
    }
    Ok(out)
}

async fn describe_reference(
    tx: &WorkspaceTx<'_>,
    ref_id: Uuid,
    field_id: &str,
    secret_id: Uuid,
) -> Result<Value, SecretsApiError> {
    let secret = load_secret(tx, secret_id, false).await?;
    let destinations = load_destinations(tx, secret_id).await?;
    Ok(json!({
        "referenceId": ref_id,
        "fieldId": field_id,
        "name": secret.name,
        "kind": secret.kind,
        "placement": secret.placement,
        "destinations": destinations,
    }))
}

// ── Route 15: GET /agent-tasks/{taskId}/secret-requests ────────────────────

async fn list_task_secret_requests(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, task_id_raw)): Path<(String, String)>,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, task_id) = match (parse_uuid(&workspace_id_raw), parse_uuid(&task_id_raw)) {
        (Ok(w), Ok(t)) => (w, t),
        _ => return SecretsApiError::invalid().into_response(),
    };

    let res = runtime
        .transaction_try(&workspace_id.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, |tx| {
            let user_id = user_id.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let task_id_str = task_id.to_string();

                let sql = format!(
                    "SELECT q.id FROM {} q \
                     JOIN {} b ON b.run_id = (q.origin->>'runId')::uuid \
                     JOIN {} t ON t.id = b.task_id AND t.generation = b.generation \
                     WHERE q.membership_id = $1 AND q.origin->>'kind' = 'task' \
                       AND q.origin->>'taskId' = $2 AND b.task_id = $3 \
                     ORDER BY q.created_at DESC, q.id LIMIT 10",
                    tbl(tx, "requests"),
                    qualified_table(&tx.schema, "tf_agent_task_runs"),
                    qualified_table(&tx.schema, "tf_agent_tasks"),
                );
                let id_rows = tx
                    .tx.client()
                    .query(&sql, &[&actor.membership_id, &task_id_str, &task_id])
                    .await?;

                let mut requests = Vec::new();
                for r in id_rows {
                    let req_id: Uuid = r.get("id");
                    let mut row = load_secret_request(tx, req_id, true).await?;
                    if row.status == "waiting" && row.expired {
                        finish_secret_request(tx, workspace_id, &row, "expired", None, None, None)
                            .await?;
                        row = load_secret_request(tx, req_id, false).await?;
                    }
                    let linked = tx
                        .tx.client()
                        .query(
                            &format!(
                                "SELECT id, field_id, secret_id FROM {} WHERE request_id = $1 ORDER BY created_at, id",
                                tbl(tx, "references")
                            ),
                            &[&row.id],
                        )
                        .await?;
                    let mut refs = Vec::new();
                    for lr in linked {
                        let ref_id: Uuid = lr.get("id");
                        let field_id: String = lr.get("field_id");
                        let secret_id: Uuid = lr.get("secret_id");
                        let secret = load_secret(tx, secret_id, false).await?;
                        refs.push(json!({
                            "referenceId": ref_id,
                            "fieldId": field_id,
                            "name": secret.name,
                            "kind": secret.kind,
                        }));
                    }
                    requests.push(json!({
                        "id": row.id,
                        "status": row.status,
                        "revision": row.revision,
                        "expiresAt": row.expires_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                        "purpose": row.purpose,
                        "declineReason": row.decline_reason,
                        "references": refs,
                    }));
                }
                Ok::<_, SecretsApiError>(json!({ "requests": requests }))
            })
        })
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Route 16: GET /secret-requests/{requestId} ─────────────────────────────

async fn get_secret_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, request_id_raw)): Path<(String, String)>,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, request_id) =
        match (parse_uuid(&workspace_id_raw), parse_uuid(&request_id_raw)) {
            (Ok(w), Ok(r)) => (w, r),
            _ => return SecretsApiError::invalid().into_response(),
        };
    let private_hosts = load_private_hosts();

    let res = runtime
        .transaction_try(&workspace_id.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, |tx| {
            let user_id = user_id.clone();
            let private_hosts = private_hosts.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                let mut row = load_secret_request(tx, request_id, true).await?;
                if row.membership_id != actor.membership_id {
                    return Err(SecretsApiError::not_found());
                }
                if row.status == "waiting" && row.expired {
                    finish_secret_request(tx, workspace_id, &row, "expired", None, None, None)
                        .await?;
                    row = load_secret_request(tx, request_id, false).await?;
                }
                let raw_fields = row.fields.as_array().cloned().unwrap_or_default();
                let mut fields = Vec::with_capacity(raw_fields.len());
                for field in raw_fields {
                    let options = if row.status == "waiting" {
                        matching_secret_options(tx, actor.membership_id, &row, &field).await?
                    } else {
                        Vec::new()
                    };
                    let mut obj = field.as_object().cloned().unwrap_or_default();
                    if !obj.contains_key("placement") {
                        obj.insert("placement".to_string(), Value::Null);
                    }
                    obj.insert("options".to_string(), Value::Array(options));
                    fields.push(Value::Object(obj));
                }
                let dests: Vec<Destination> =
                    serde_json::from_value(row.destinations.clone()).unwrap_or_default();
                let destinations: Vec<Value> = dests
                    .into_iter()
                    .map(|d| {
                        let plain_http = if d.kind == "endpoint" {
                            d.value.starts_with("http:")
                        } else {
                            private_hosts.iter().any(|p| p.host == d.value && p.http)
                        };
                        json!({ "kind": d.kind, "value": d.value, "plainHttp": plain_http })
                    })
                    .collect();

                Ok::<_, SecretsApiError>(json!({
                    "id": row.id,
                    "status": row.status,
                    "revision": row.revision,
                    "expiresAt": row.expires_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    "purpose": row.purpose,
                    "destinations": destinations,
                    "fields": fields,
                    "declineReason": row.decline_reason,
                }))
            })
        })
        .await;

    match res {
        Ok(body) => Json(body).into_response(),
        Err(e) => e.into_response(),
    }
}

// ── Route 17: POST /secret-requests/{requestId}/submit ─────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SubmitSecretRequestBody {
    request_id: String,
    expected_revision: i32,
    fields: Vec<Value>,
}

async fn submit_secret_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_req_id_raw)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, secret_req_id) = match (
        parse_uuid(&workspace_id_raw),
        parse_uuid(&secret_req_id_raw),
    ) {
        (Ok(w), Ok(r)) => (w, r),
        _ => return SecretsApiError::invalid().into_response(),
    };
    let keyring = match require_enabled() {
        Ok(k) => k,
        Err(e) => return e.into_response(),
    };
    let input: SubmitSecretRequestBody = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    if input.expected_revision <= 0 || input.fields.is_empty() || input.fields.len() > 5 {
        return SecretsApiError::invalid().into_response();
    }
    let command_id = match parse_uuid(&input.request_id) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };
    let private_hosts = load_private_hosts();

    let sanitized_fields: Vec<Value> = input
        .fields
        .iter()
        .map(|f| {
            let mut obj = f.as_object().cloned().unwrap_or_default();
            obj.remove("value");
            Value::Object(obj)
        })
        .collect();
    let hash = command_digest(
        "submit-request",
        &json!({
            "id": secret_req_id,
            "expectedRevision": input.expected_revision,
            "fields": sanitized_fields,
        }),
    );

    let res = runtime
        .transaction_try(&workspace_id.to_string(), COMMON_COMPATIBILITY, WorkspaceAccess::Shared, |tx| {
            let user_id = user_id.clone();
            let keyring = keyring.clone();
            let answers_vec = input.fields.clone();
            let private_hosts = private_hosts.clone();
            let hash = hash.clone();
            Box::pin(async move {
                lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None).await?;
                let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                if let Some(prior) = check_command(
                    tx,
                    actor.membership_id,
                    command_id,
                    "submit-request",
                    &hash,
                )
                .await?
                {
                    return Ok::<_, SecretsApiError>((prior, None::<Uuid>));
                }

                let row = load_secret_request(tx, secret_req_id, true).await?;
                if row.membership_id != actor.membership_id {
                    return Err(SecretsApiError::not_found());
                }
                if row.status == "waiting" && row.expired {
                    return Err(SecretsApiError::expired());
                }
                if row.status != "waiting" || row.revision != input.expected_revision {
                    return Err(SecretsApiError::conflict());
                }

                let req_fields = row.fields.as_array().cloned().unwrap_or_default();
                let mut answer_map = BTreeMap::new();
                for a in &answers_vec {
                    let fid = a
                        .get("fieldId")
                        .and_then(|v| v.as_str())
                        .ok_or_else(SecretsApiError::invalid)?;
                    answer_map.insert(fid.to_string(), a);
                }
                if answer_map.len() != answers_vec.len() || answer_map.len() != req_fields.len() {
                    return Err(SecretsApiError::invalid());
                }

                let origin = secret_origin_of(&row.origin);
                let dest_inputs: Vec<DestinationInput> =
                    serde_json::from_value::<Vec<Destination>>(row.destinations.clone())
                        .unwrap_or_default()
                        .into_iter()
                        .map(|d| {
                            if d.kind == "host" {
                                DestinationInput::Host { host: d.value }
                            } else {
                                DestinationInput::Endpoint { url: d.value }
                            }
                        })
                        .collect();

                let mut references = Vec::new();
                for field in &req_fields {
                    let fid = field["id"].as_str().unwrap_or("");
                    let answer = answer_map
                        .get(fid)
                        .ok_or_else(SecretsApiError::invalid)?;
                    let secret_id = if let Some(sid_str) =
                        answer.get("secretId").and_then(|v| v.as_str())
                    {
                        let sid = parse_uuid(sid_str)?;
                        let offered =
                            matching_secret_options(tx, actor.membership_id, &row, field).await?;
                        let sid_s = sid.to_string();
                        if !offered
                            .iter()
                            .any(|o| o["secretId"].as_str() == Some(sid_s.as_str()))
                        {
                            return Err(SecretsApiError::not_found());
                        }
                        sid
                    } else {
                        let raw_val = answer.get("value").ok_or_else(SecretsApiError::invalid)?;
                        let lifetime = answer
                            .get("lifetime")
                            .and_then(|v| v.as_str())
                            .ok_or_else(SecretsApiError::invalid)?;
                        if lifetime != "conversation" && lifetime != "saved" {
                            return Err(SecretsApiError::invalid());
                        }
                        let field_placement = field.get("placement").filter(|v| !v.is_null());
                        let answer_placement = answer.get("placement").filter(|v| !v.is_null());
                        let chosen_placement = answer_placement
                            .or(field_placement)
                            .ok_or_else(SecretsApiError::placement_required)?;
                        let placement_source = match (answer_placement, field_placement) {
                            (Some(ap), Some(fp)) if canonical_json(ap) != canonical_json(fp) => {
                                "member"
                            }
                            (Some(_), None) => "member",
                            _ => "agent",
                        };
                        let name_raw = answer
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or_else(|| field["label"].as_str().unwrap_or("Secret"));
                        let name = validate_secret_name(name_raw)?;
                        let expires_at = answer.get("expiresAt").and_then(|v| v.as_str());
                        let kind = field["kind"].as_str().unwrap_or("");
                        insert_secret(
                            tx,
                            &keyring,
                            workspace_id,
                            actor.membership_id,
                            name,
                            None,
                            kind,
                            raw_val,
                            chosen_placement,
                            placement_source,
                            &dest_inputs,
                            lifetime,
                            if lifetime == "conversation" {
                                Some(origin.clone())
                            } else {
                                None
                            },
                            expires_at,
                            &[],
                            &private_hosts,
                        )
                        .await?
                    };

                    let ref_id = Uuid::new_v4();
                    tx.tx.client()
                        .execute(
                            &format!(
                                "INSERT INTO {} (id, request_id, field_id, secret_id, membership_id, origin) \
                                 VALUES ($1,$2,$3,$4,$5,$6)",
                                tbl(tx, "references")
                            ),
                            &[&ref_id, &row.id, &fid, &secret_id, &row.membership_id, &origin],
                        )
                        .await?;
                    references.push(describe_reference(tx, ref_id, fid, secret_id).await?);
                }

                finish_secret_request(
                    tx,
                    workspace_id,
                    &row,
                    "provided",
                    None,
                    Some(&references),
                    Some(command_id),
                )
                .await?;
                let result = json!({ "status": "provided", "references": references });
                store_command(
                    tx,
                    actor.membership_id,
                    command_id,
                    "submit-request",
                    &hash,
                    &result,
                )
                .await?;
                let wake_task_id = if row.origin["kind"] == "task" {
                    row.origin["taskId"]
                        .as_str()
                        .and_then(|s| Uuid::parse_str(s).ok())
                } else {
                    None
                };
                Ok((result, wake_task_id))
            })
        })
        .await;

    match res {
        Ok((body, wake_task_id)) => {
            if let Some(tid) = wake_task_id {
                wake_agent_task(&state, workspace_id, tid).await;
            }
            Json(body).into_response()
        }
        Err(e) => e.into_response(),
    }
}

// ── Route 18: POST /secret-requests/{requestId}/decline ────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeclineSecretRequestBody {
    request_id: String,
    expected_revision: i32,
    reason: Option<String>,
}

async fn decline_secret_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, secret_req_id_raw)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    let (user_id, runtime) = match require_user_and_runtime(&state, &headers).await {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (workspace_id, secret_req_id) = match (
        parse_uuid(&workspace_id_raw),
        parse_uuid(&secret_req_id_raw),
    ) {
        (Ok(w), Ok(r)) => (w, r),
        _ => return SecretsApiError::invalid().into_response(),
    };
    let input: DeclineSecretRequestBody = match parse_json_body(&body) {
        Ok(v) => v,
        Err(e) => return e.into_response(),
    };
    if input.expected_revision <= 0 {
        return SecretsApiError::invalid().into_response();
    }
    let command_id = match parse_uuid(&input.request_id) {
        Ok(id) => id,
        Err(e) => return e.into_response(),
    };
    let reason = match input.reason.as_deref() {
        Some(r) => {
            let trimmed = r.trim();
            if trimmed.chars().count() > 500 {
                return SecretsApiError::invalid().into_response();
            }
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        None => None,
    };
    let hash = command_digest(
        "decline-request",
        &json!({
            "id": secret_req_id,
            "requestId": command_id,
            "expectedRevision": input.expected_revision,
            "reason": reason,
        }),
    );

    let res = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                let user_id = user_id.clone();
                let reason = reason.clone();
                let hash = hash.clone();
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Write, false, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id).await?;
                    let _ = current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    if let Some(prior) = check_command(
                        tx,
                        actor.membership_id,
                        command_id,
                        "decline-request",
                        &hash,
                    )
                    .await?
                    {
                        return Ok::<_, SecretsApiError>((prior, None::<Uuid>));
                    }
                    let row = load_secret_request(tx, secret_req_id, true).await?;
                    if row.membership_id != actor.membership_id {
                        return Err(SecretsApiError::not_found());
                    }
                    if row.status == "waiting" && row.expired {
                        return Err(SecretsApiError::expired());
                    }
                    if row.status != "waiting" || row.revision != input.expected_revision {
                        return Err(SecretsApiError::conflict());
                    }
                    finish_secret_request(
                        tx,
                        workspace_id,
                        &row,
                        "declined",
                        reason.as_deref(),
                        None,
                        Some(command_id),
                    )
                    .await?;
                    let result = json!({ "status": "declined" });
                    store_command(
                        tx,
                        actor.membership_id,
                        command_id,
                        "decline-request",
                        &hash,
                        &result,
                    )
                    .await?;
                    let wake_task_id = if row.origin["kind"] == "task" {
                        row.origin["taskId"]
                            .as_str()
                            .and_then(|s| Uuid::parse_str(s).ok())
                    } else {
                        None
                    };
                    Ok((result, wake_task_id))
                })
            },
        )
        .await;

    match res {
        Ok((body, wake_task_id)) => {
            if let Some(tid) = wake_task_id {
                wake_agent_task(&state, workspace_id, tid).await;
            }
            Json(body).into_response()
        }
        Err(e) => e.into_response(),
    }
}

async fn wake_agent_task(state: &AppState, workspace_id: Uuid, task_id: Uuid) {
    let task_queue = std::env::var("TEMPORAL_TASK_QUEUE").unwrap_or_else(|_| "tulipfarm".into());
    if let Err(err) = state
        .temporal
        .signal_with_start_workflow(
            "agentTaskStep".to_string(),
            format!("agent-task-v1-{workspace_id}-{task_id}"),
            task_queue,
            vec![json!(workspace_id.to_string()), json!(task_id.to_string())],
            "wakeAgentTask".to_string(),
            Vec::new(),
        )
        .await
    {
        tracing::warn!(
            workspace_id = %workspace_id,
            task_id = %task_id,
            error = %err,
            "Task dispatch will retry from worker recovery"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn variable_name_suggestion_matches_ts() {
        assert_eq!(suggest_variable_name("Stripe", "api-key"), "STRIPE_KEY");
        assert_eq!(
            suggest_variable_name("Stripe API Key", "api-key"),
            "STRIPE_API_KEY"
        );
        assert_eq!(suggest_variable_name("GitHub", "token"), "GITHUB_TOKEN");
        assert_eq!(
            suggest_variable_name("123 Service", "password"),
            "SECRET_123_SERVICE_PASSWORD"
        );
        assert_eq!(numbered_variable_name("STRIPE_KEY", 1), "STRIPE_KEY");
        assert_eq!(numbered_variable_name("STRIPE_KEY", 2), "STRIPE_KEY_2");
    }

    #[test]
    fn canonical_json_sorts_keys_recursively() {
        let a = json!({ "b": 1, "a": { "z": true, "m": [2, 1] } });
        assert_eq!(canonical_json(&a), r#"{"a":{"m":[2,1],"z":true},"b":1}"#);
    }
}
