//! Full Better Auth compatible authentication endpoints for `tulipfarm-api`.
//!
//! Byte-for-byte compatible with Better Auth (`app.users`, `app.sessions`, `app.accounts`,
//! `app.verifications`, `app.email_deliveries`), scrypt password hashes (`N=16384, r=16, p=1,
//! dkLen=64`), and HMAC-SHA256 signed session cookies (`better-auth.session_token`).

use crate::app::AppState;
use crate::governance_email::canonical_email;
use crate::route_support::ApiError;
use axum::Json;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::header::{CACHE_CONTROL, LOCATION, SET_COOKIE};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use chrono::{DateTime, Duration, Utc};
use hmac::{Hmac, Mac};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use rand::RngCore as _;
use scrypt::{Params as ScryptParams, scrypt};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use subtle::ConstantTimeEq as _;
use tokio_postgres::types::ToSql;
use tulipfarm_config::{FlagUserSubject, is_valid_selectable_model_family};
use tulipfarm_keyring::encrypt_with_aad;
use unicode_normalization::UnicodeNormalization as _;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

const SESSION_LIFETIME_DAYS: i64 = 7;
const SESSION_COOKIE_MAX_AGE: i64 = 60 * 60 * 24 * SESSION_LIFETIME_DAYS;
const MAGIC_LINK_LIFETIME_MINUTES: i64 = 15;
const PASSWORD_RESET_LIFETIME_MINUTES: i64 = 60;
const OAUTH_STATE_LIFETIME_MINUTES: i64 = 10;

// --- Config helpers matching `apps/api/src/better-auth.ts` ---

fn email_transport_configured() -> bool {
    ["EMAIL_PROVIDER", "ACS_CONNECTION_STRING", "SMTP_HOST"]
        .iter()
        .any(|k| std::env::var(k).ok().is_some_and(|v| !v.trim().is_empty()))
}

pub fn dev_sessions_allowed() -> bool {
    let prod = std::env::var("NODE_ENV")
        .ok()
        .is_some_and(|v| v.trim() == "production");
    if prod || email_transport_configured() {
        return false;
    }
    let host = std::env::var("HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    matches!(host.trim(), "127.0.0.1" | "localhost" | "::1")
}

pub fn dev_auto_sign_in_allowed() -> bool {
    if !dev_sessions_allowed() {
        return false;
    }
    !std::env::var("DEV_AUTO_SIGN_IN")
        .ok()
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("false"))
}

fn auth_method_allowed(method: &str) -> bool {
    match std::env::var("AUTH_METHODS") {
        Ok(val) if !val.trim().is_empty() => val
            .split(',')
            .any(|m| m.trim().eq_ignore_ascii_case(method)),
        _ => method != "password",
    }
}

fn google_oauth_creds() -> Option<(String, String)> {
    if !auth_method_allowed("google") {
        return None;
    }
    let id = std::env::var("GOOGLE_CLIENT_ID")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    let secret = std::env::var("GOOGLE_CLIENT_SECRET")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())?;
    Some((id, secret))
}

fn magic_link_enabled() -> bool {
    auth_method_allowed("magic-link") && (email_transport_configured() || dev_sessions_allowed())
}

fn email_password_enabled() -> bool {
    auth_method_allowed("password")
}

fn auth_base_url() -> String {
    std::env::var("BETTER_AUTH_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "http://localhost:3001".to_string())
}

fn is_https_cookie(state: &AppState) -> bool {
    auth_base_url().starts_with("https://") || state.config.web_origin.starts_with("https://")
}

pub fn safe_redirect_path(value: Option<&str>) -> String {
    let Some(raw) = value else {
        return "/".to_string();
    };
    if !raw.starts_with('/') || raw.starts_with("//") || raw.contains('\\') {
        return "/".to_string();
    }
    match url::Url::parse(&format!("http://local.invalid{raw}")) {
        Ok(u) if u.origin().ascii_serialization() == "http://local.invalid" => {
            let mut out = u.path().to_string();
            if let Some(q) = u.query() {
                out.push('?');
                out.push_str(q);
            }
            if let Some(f) = u.fragment() {
                out.push('#');
                out.push_str(f);
            }
            out
        }
        _ => "/".to_string(),
    }
}

// --- Crypto: Better Auth scrypt & signed session cookies ---

fn require_pool(state: &AppState) -> Result<&deadpool_postgres::Pool, ApiError> {
    state.pool.as_ref().ok_or_else(|| {
        ApiError::service_unavailable("database-unavailable", "Database pool not initialized")
    })
}

fn random_token(bytes_len: usize) -> String {
    let mut buf = vec![0u8; bytes_len];
    rand::rng().fill_bytes(&mut buf);
    B64_URL.encode(&buf)
}

/// Better Auth compatible scrypt password hash: `<16-byte-hex-salt>:<64-byte-hex-key>`
/// using `N=16384 (log2=14), r=16, p=1, dkLen=64` on NFKC-normalized password.
pub fn hash_password(password: &str) -> Result<String, ApiError> {
    let mut salt_bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut salt_bytes);
    let salt_hex = hex::encode(salt_bytes);
    let normalized: String = password.nfkc().collect();
    let params =
        ScryptParams::new(14, 16, 1, 64).map_err(|_| ApiError::internal("password-hash-failed"))?;
    let mut out = [0u8; 64];
    scrypt(
        normalized.as_bytes(),
        salt_hex.as_bytes(),
        &params,
        &mut out,
    )
    .map_err(|_| ApiError::internal("password-hash-failed"))?;
    Ok(format!("{salt_hex}:{}", hex::encode(out)))
}

pub fn verify_password(stored_hash: &str, password: &str) -> bool {
    let Some((salt_hex, expected_hex)) = stored_hash.split_once(':') else {
        return false;
    };
    let Ok(expected) = hex::decode(expected_hex) else {
        return false;
    };
    if expected.len() != 64 {
        return false;
    }
    let normalized: String = password.nfkc().collect();
    let Ok(params) = ScryptParams::new(14, 16, 1, 64) else {
        return false;
    };
    let mut derived = [0u8; 64];
    if scrypt(
        normalized.as_bytes(),
        salt_hex.as_bytes(),
        &params,
        &mut derived,
    )
    .is_err()
    {
        return false;
    }
    derived.as_slice().ct_eq(expected.as_slice()).into()
}

pub fn sign_session_cookie_value(token: &str, secret: &str) -> String {
    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC accepts any key");
    mac.update(token.as_bytes());
    let sig = B64_STD.encode(mac.finalize().into_bytes());
    let raw = format!("{token}.{sig}");
    utf8_percent_encode(&raw, NON_ALPHANUMERIC).to_string()
}

fn build_session_set_cookie(state: &AppState, token: &str) -> String {
    let encoded = sign_session_cookie_value(token, &state.config.better_auth_secret);
    if is_https_cookie(state) {
        format!(
            "__Secure-better-auth.session_token={encoded}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age={SESSION_COOKIE_MAX_AGE}"
        )
    } else {
        format!(
            "better-auth.session_token={encoded}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_COOKIE_MAX_AGE}"
        )
    }
}

fn build_clear_session_cookies(state: &AppState) -> Vec<String> {
    let mut cookies =
        vec!["better-auth.session_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0".to_string()];
    if is_https_cookie(state) {
        cookies.push(
            "__Secure-better-auth.session_token=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0"
                .to_string(),
        );
    }
    cookies
}

fn no_store_json(status: StatusCode, body: Value) -> Response {
    let mut res = (status, Json(body)).into_response();
    res.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

fn with_cookies(mut res: Response, cookies: &[String]) -> Response {
    res.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    for c in cookies {
        if let Ok(hv) = HeaderValue::from_str(c) {
            res.headers_mut().append(SET_COOKIE, hv);
        }
    }
    res
}

fn auth_error(status: StatusCode, code: &str, message: &str) -> Response {
    no_store_json(status, json!({ "code": code, "message": message }))
}

// --- DB helpers for Better Auth tables ---

struct UserRow {
    id: Uuid,
    email: String,
    name: String,
    email_verified: bool,
    image: Option<String>,
    last_model_family_id: Option<String>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

impl UserRow {
    fn to_json(&self) -> Value {
        json!({
            "id": self.id.to_string(),
            "email": self.email,
            "name": self.name,
            "emailVerified": self.email_verified,
            "image": self.image,
            "lastModelFamilyId": self.last_model_family_id,
            "createdAt": self.created_at.to_rfc3339(),
            "updatedAt": self.updated_at.to_rfc3339(),
        })
    }
}

async fn find_user_by_email(
    client: &tokio_postgres::Client,
    email: &str,
) -> Result<Option<UserRow>, ApiError> {
    let row = client
        .query_opt(
            "SELECT id, email, name, email_verified, image, last_model_family_id, created_at, updated_at \
             FROM app.users WHERE lower(email) = lower($1) LIMIT 1",
            &[&email],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    Ok(row.map(|r| UserRow {
        id: r.get("id"),
        email: r.get("email"),
        name: r.get("name"),
        email_verified: r.get("email_verified"),
        image: r.get("image"),
        last_model_family_id: r.get("last_model_family_id"),
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
    }))
}

async fn find_user_by_id(
    client: &tokio_postgres::Client,
    user_id: Uuid,
) -> Result<Option<UserRow>, ApiError> {
    let row = client
        .query_opt(
            "SELECT id, email, name, email_verified, image, last_model_family_id, created_at, updated_at \
             FROM app.users WHERE id = $1 LIMIT 1",
            &[&user_id],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    Ok(row.map(|r| UserRow {
        id: r.get("id"),
        email: r.get("email"),
        name: r.get("name"),
        email_verified: r.get("email_verified"),
        image: r.get("image"),
        last_model_family_id: r.get("last_model_family_id"),
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
    }))
}

async fn alias_of_another_user(
    client: &tokio_postgres::Client,
    email: &str,
) -> Result<bool, ApiError> {
    let lower = email.trim().to_lowercase();
    let canon = canonical_email(&lower);
    let rows = client
        .query(
            "SELECT lower(email) = $1 AS exact FROM app.users WHERE lower(email) = $1 OR canonical_email = $2",
            &[&lower as &(dyn ToSql + Sync), &canon],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    Ok(!rows.is_empty() && !rows.iter().any(|r| r.get::<_, bool>("exact")))
}

async fn create_user(
    client: &tokio_postgres::Client,
    email: &str,
    name: &str,
    email_verified: bool,
    image: Option<&str>,
) -> Result<UserRow, ApiError> {
    let lower = email.trim().to_lowercase();
    let canon = canonical_email(&lower);
    let clean_name = name.trim();
    let id = Uuid::new_v4();
    let r = client
        .query_one(
            "INSERT INTO app.users (id, name, email, email_verified, image, canonical_email, created_at, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) \
             RETURNING id, email, name, email_verified, image, last_model_family_id, created_at, updated_at",
            &[&id as &(dyn ToSql + Sync), &clean_name, &lower, &email_verified, &image, &canon],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    Ok(UserRow {
        id: r.get("id"),
        email: r.get("email"),
        name: r.get("name"),
        email_verified: r.get("email_verified"),
        image: r.get("image"),
        last_model_family_id: r.get("last_model_family_id"),
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
    })
}

async fn create_session(
    client: &tokio_postgres::Client,
    user_id: Uuid,
    headers: &HeaderMap,
) -> Result<(Uuid, String, DateTime<Utc>), ApiError> {
    let id = Uuid::new_v4();
    let token = random_token(24);
    let expires_at = Utc::now() + Duration::days(SESSION_LIFETIME_DAYS);
    let ua = headers
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let ip = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(|s| s.trim().to_string());
    client
        .execute(
            "INSERT INTO app.sessions (id, token, user_id, expires_at, ip_address, user_agent, created_at, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
            &[
                &id as &(dyn ToSql + Sync),
                &token,
                &user_id,
                &expires_at,
                &ip,
                &ua,
            ],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    Ok((id, token, expires_at))
}

async fn enqueue_email_delivery(
    state: &AppState,
    client: &tokio_postgres::Client,
    kind: &str,
    email: &str,
    url: &str,
    ttl_minutes: i64,
) -> Result<(), ApiError> {
    let Some(ref keys) = state.email_delivery_keys else {
        return Err(ApiError::service_unavailable(
            "email-queue-unavailable",
            "Email delivery keys are not configured",
        ));
    };
    let id = Uuid::new_v4();
    let payload_json = json!({ "kind": kind, "email": email, "url": url }).to_string();
    let id_str = id.to_string();
    let envelope = encrypt_with_aad(keys, &payload_json, |key_id| {
        json!(["email-delivery", 1, id_str, key_id])
            .to_string()
            .into_bytes()
    })
    .map_err(|_| ApiError::internal("email-encrypt-failed"))?;
    let envelope_val =
        serde_json::to_value(&envelope).map_err(|_| ApiError::internal("email-encrypt-failed"))?;
    let expires_at = Utc::now() + Duration::minutes(ttl_minutes);
    client
        .execute(
            "INSERT INTO app.email_deliveries (id, kind, payload, expires_at) VALUES ($1, $2, $3, $4)",
            &[&id as &(dyn ToSql + Sync), &kind, &envelope_val, &expires_at],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("email-queue-unavailable", format!("{e:?}")))?;
    Ok(())
}

// --- Public route handlers ---

/// `GET /v1/auth/options` matching `apps/api/src/auth.ts`.
pub async fn auth_options_handler(State(state): State<AppState>) -> Response {
    let google = google_oauth_creds().is_some();
    let magic_link = magic_link_enabled();
    let email_password = email_password_enabled();
    let password_reset_email = email_password && email_transport_configured();
    let dev_auto_sign_in = dev_auto_sign_in_allowed();
    let turnstile_site_key = std::env::var("TURNSTILE_SITE_KEY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let chat_onboarding = state
        .feature_flags
        .is_enabled("chat-onboarding", None::<&FlagUserSubject>, None)
        .await;

    let mut obj = serde_json::Map::new();
    obj.insert(
        "turnstileSiteKey".to_string(),
        match turnstile_site_key {
            Some(k) => Value::String(k),
            None => Value::Null,
        },
    );
    obj.insert("google".to_string(), Value::Bool(google));
    obj.insert("magicLink".to_string(), Value::Bool(magic_link));
    obj.insert("chatOnboarding".to_string(), Value::Bool(chat_onboarding));
    if dev_auto_sign_in {
        obj.insert("devAutoSignIn".to_string(), Value::Bool(true));
    }
    if email_password {
        obj.insert("emailPassword".to_string(), Value::Bool(true));
        obj.insert(
            "passwordResetEmail".to_string(),
            Value::Bool(password_reset_email),
        );
    }
    no_store_json(StatusCode::OK, Value::Object(obj))
}

/// `GET /v1/dev/sign-in-link` matching `apps/api/src/auth.ts`.
pub async fn dev_sign_in_link_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    if !dev_sessions_allowed() {
        return no_store_json(
            StatusCode::NOT_FOUND,
            json!({ "error": "Dev auth is disabled" }),
        );
    }
    let email = params
        .get("email")
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();
    let link = state.dev_links.write().await.remove(&email);
    match link {
        Some(url) => no_store_json(StatusCode::OK, json!({ "link": url })),
        None => no_store_json(StatusCode::NOT_FOUND, json!({ "error": "No sign-in link" })),
    }
}

/// `GET /v1/dev/session` matching `apps/api/src/auth.ts` & `dev-session.ts`.
pub async fn dev_session_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Response, ApiError> {
    if !dev_sessions_allowed() {
        return Ok(no_store_json(
            StatusCode::NOT_FOUND,
            json!({ "error": "Dev auth is disabled" }),
        ));
    }
    let email = params
        .get("email")
        .map(|s| s.trim().to_lowercase())
        .filter(|s| s.contains('@'))
        .unwrap_or_else(|| "dev@tulipfarm.test".to_string());
    let name = params
        .get("name")
        .map(|s| s.trim().chars().take(80).collect::<String>())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Dev User".to_string());
    let redirect = safe_redirect_path(params.get("redirect").map(String::as_str));

    let pool = require_pool(&state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    let user = match find_user_by_email(&client, &email).await? {
        Some(u) => {
            if u.name.is_empty() && !name.is_empty() {
                let _ = client
                    .execute(
                        "UPDATE app.users SET name = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                        &[&u.id as &(dyn ToSql + Sync), &name],
                    )
                    .await;
            }
            u
        }
        None => create_user(&client, &email, &name, true, None).await?,
    };
    let (_sid, token, _exp) = create_session(&client, user.id, &headers).await?;
    let cookie = build_session_set_cookie(&state, &token);
    let dest = format!(
        "{}{}",
        state.config.web_origin.trim_end_matches('/'),
        redirect
    );
    let mut res = StatusCode::FOUND.into_response();
    if let Ok(loc) = HeaderValue::from_str(&dest) {
        res.headers_mut().insert(LOCATION, loc);
    }
    Ok(with_cookies(res, &[cookie]))
}

/// Dispatcher for `/v1/auth/{*path}` handling all Better Auth endpoints.
pub async fn auth_wildcard_handler(
    State(state): State<AppState>,
    method: Method,
    headers: HeaderMap,
    Path(path): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    body_bytes: Bytes,
) -> Result<Response, ApiError> {
    let clean = path.trim_matches('/');
    match (method.clone(), clean) {
        (Method::GET, "get-session") => handle_get_session(&state, &headers).await,
        (Method::POST, "sign-out") => handle_sign_out(&state, &headers).await,
        (Method::POST, "sign-up/email") => {
            handle_sign_up_email(&state, &headers, &body_bytes).await
        }
        (Method::POST, "sign-in/email") => {
            handle_sign_in_email(&state, &headers, &body_bytes).await
        }
        (Method::POST, "sign-in/magic-link") => {
            handle_sign_in_magic_link(&state, &headers, &body_bytes).await
        }
        (Method::GET, "magic-link/verify") => {
            handle_magic_link_verify(&state, &headers, &query).await
        }
        (Method::POST, "sign-in/social") => {
            handle_sign_in_social(&state, &headers, &body_bytes).await
        }
        (Method::GET, "callback/google") => handle_google_callback(&state, &headers, &query).await,
        (Method::POST, "update-user") => handle_update_user(&state, &headers, &body_bytes).await,
        (Method::POST, "change-password") => {
            handle_change_password(&state, &headers, &body_bytes).await
        }
        (Method::GET, "list-accounts") => handle_list_accounts(&state, &headers).await,
        (Method::POST, "request-password-reset") | (Method::POST, "forget-password") => {
            handle_request_password_reset(&state, &headers, &body_bytes).await
        }
        (Method::POST, "reset-password") => {
            handle_reset_password(&state, &headers, &body_bytes).await
        }
        (Method::POST, "invitation/details") => {
            handle_invitation_details(&state, &body_bytes).await
        }
        (Method::POST, "invitation/sign-in") => {
            handle_invitation_sign_in(&state, &headers, &body_bytes).await
        }
        _ => Ok(auth_error(
            StatusCode::NOT_FOUND,
            "AUTH_ROUTE_NOT_FOUND",
            &format!("Unknown auth endpoint: {clean}"),
        )),
    }
}

async fn handle_get_session(state: &AppState, headers: &HeaderMap) -> Result<Response, ApiError> {
    match crate::auth::authenticate_session(state, &Method::GET, headers, false).await {
        Ok(session) => Ok(no_store_json(
            StatusCode::OK,
            json!({
                "session": {
                    "id": session.session.id,
                    "userId": session.session.user_id,
                    "expiresAt": session.session.expires_at.to_rfc3339(),
                },
                "user": {
                    "id": session.user.id,
                    "email": session.user.email,
                    "name": session.user.name,
                    "emailVerified": session.user.email_verified,
                    "image": session.user.image,
                    "lastModelFamilyId": session.user.last_model_family_id,
                },
            }),
        )),
        Err(_) => Ok(no_store_json(StatusCode::OK, Value::Null)),
    }
}

async fn handle_sign_out(state: &AppState, headers: &HeaderMap) -> Result<Response, ApiError> {
    if let Ok(session) =
        crate::auth::authenticate_session(state, &Method::POST, headers, false).await
        && let Ok(pool) = require_pool(state)
        && let Ok(client) = pool.get().await
        && let Ok(sid) = Uuid::parse_str(&session.session.id)
    {
        let _ = client
            .execute("DELETE FROM app.sessions WHERE id = $1", &[&sid])
            .await;
    }
    let cookies = build_clear_session_cookies(state);
    Ok(with_cookies(
        no_store_json(StatusCode::OK, json!({ "success": true })),
        &cookies,
    ))
}

#[derive(Deserialize)]
struct SignUpEmailBody {
    email: String,
    password: String,
    #[serde(default)]
    name: String,
}

async fn handle_sign_up_email(
    state: &AppState,
    headers: &HeaderMap,
    body_bytes: &Bytes,
) -> Result<Response, ApiError> {
    if !email_password_enabled() {
        return Ok(auth_error(
            StatusCode::NOT_FOUND,
            "EMAIL_PASSWORD_DISABLED",
            "Email and password sign-up is not enabled.",
        ));
    }
    let body: SignUpEmailBody = match serde_json::from_slice(body_bytes) {
        Ok(b) => b,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::BAD_REQUEST,
                "INVALID_BODY",
                "Invalid sign-up request.",
            ));
        }
    };
    let email = body.email.trim().to_lowercase();
    if !email.contains('@') || body.password.len() < 8 {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "INVALID_INPUT",
            "Enter a valid email and a password of at least 8 characters.",
        ));
    }
    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    if find_user_by_email(&client, &email).await?.is_some()
        || alias_of_another_user(&client, &email).await?
    {
        return Ok(auth_error(
            StatusCode::CONFLICT,
            "ACCOUNT_EXISTS",
            "An account already exists for this address.",
        ));
    }
    let name = if body.name.trim().is_empty() {
        email.split('@').next().unwrap_or("User").to_string()
    } else {
        body.name.trim().chars().take(80).collect()
    };
    let pw_hash = hash_password(&body.password)?;
    let user = create_user(&client, &email, &name, false, None).await?;
    let account_id = Uuid::new_v4();
    client
        .execute(
            "INSERT INTO app.accounts (id, account_id, provider_id, user_id, password, created_at, updated_at) \
             VALUES ($1, $2, 'credential', $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
            &[
                &account_id as &(dyn ToSql + Sync),
                &user.id.to_string(),
                &user.id,
                &pw_hash,
            ],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;

    let (_sid, token, _exp) = create_session(&client, user.id, headers).await?;
    let cookie = build_session_set_cookie(state, &token);
    Ok(with_cookies(
        no_store_json(
            StatusCode::OK,
            json!({ "token": token, "user": user.to_json() }),
        ),
        &[cookie],
    ))
}

#[derive(Deserialize)]
struct SignInEmailBody {
    email: String,
    password: String,
}

async fn handle_sign_in_email(
    state: &AppState,
    headers: &HeaderMap,
    body_bytes: &Bytes,
) -> Result<Response, ApiError> {
    if !email_password_enabled() {
        return Ok(auth_error(
            StatusCode::NOT_FOUND,
            "EMAIL_PASSWORD_DISABLED",
            "Email and password sign-in is not enabled.",
        ));
    }
    let body: SignInEmailBody = match serde_json::from_slice(body_bytes) {
        Ok(b) => b,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::BAD_REQUEST,
                "INVALID_BODY",
                "Invalid sign-in request.",
            ));
        }
    };
    let email = body.email.trim().to_lowercase();
    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    let Some(user) = find_user_by_email(&client, &email).await? else {
        return Ok(auth_error(
            StatusCode::UNAUTHORIZED,
            "INVALID_EMAIL_OR_PASSWORD",
            "Invalid email or password.",
        ));
    };
    let acct = client
        .query_opt(
            "SELECT password FROM app.accounts WHERE user_id = $1 AND provider_id = 'credential' LIMIT 1",
            &[&user.id],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    let stored_hash: Option<String> = acct.and_then(|r| r.get("password"));
    if !stored_hash
        .as_deref()
        .is_some_and(|h| verify_password(h, &body.password))
    {
        return Ok(auth_error(
            StatusCode::UNAUTHORIZED,
            "INVALID_EMAIL_OR_PASSWORD",
            "Invalid email or password.",
        ));
    }

    let (_sid, token, _exp) = create_session(&client, user.id, headers).await?;
    let cookie = build_session_set_cookie(state, &token);
    Ok(with_cookies(
        no_store_json(
            StatusCode::OK,
            json!({ "redirect": false, "token": token, "user": user.to_json() }),
        ),
        &[cookie],
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MagicLinkBody {
    email: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    callback_url: Option<String>,
}

async fn handle_sign_in_magic_link(
    state: &AppState,
    _headers: &HeaderMap,
    body_bytes: &Bytes,
) -> Result<Response, ApiError> {
    if !magic_link_enabled() {
        return Ok(auth_error(
            StatusCode::NOT_FOUND,
            "MAGIC_LINK_DISABLED",
            "Email sign-in links are not configured.",
        ));
    }
    let body: MagicLinkBody = match serde_json::from_slice(body_bytes) {
        Ok(b) => b,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::BAD_REQUEST,
                "INVALID_BODY",
                "Invalid magic-link request.",
            ));
        }
    };
    let email = body.email.trim().to_lowercase();
    if !email.contains('@') {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "INVALID_EMAIL",
            "Enter a valid email address.",
        ));
    }

    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    if alias_of_another_user(&client, &email).await? {
        return Ok(auth_error(
            StatusCode::CONFLICT,
            "ACCOUNT_EXISTS",
            "An account already exists for this address.",
        ));
    }

    let token = random_token(32);
    let id = Uuid::new_v4();
    let payload = json!({
        "email": email,
        "name": body.name.unwrap_or_default(),
    })
    .to_string();
    let expires_at = Utc::now() + Duration::minutes(MAGIC_LINK_LIFETIME_MINUTES);
    client
        .execute(
            "INSERT INTO app.verifications (id, identifier, value, expires_at, created_at, updated_at) VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
            &[&id as &(dyn ToSql + Sync), &token, &payload, &expires_at],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;

    let callback = body
        .callback_url
        .as_deref()
        .unwrap_or(&state.config.web_origin);
    let link = format!(
        "{}/verify-email?token={}&callbackURL={}",
        state.config.web_origin.trim_end_matches('/'),
        utf8_percent_encode(&token, NON_ALPHANUMERIC),
        utf8_percent_encode(callback, NON_ALPHANUMERIC),
    );

    if dev_sessions_allowed() {
        state.dev_links.write().await.insert(email.clone(), link);
    } else {
        enqueue_email_delivery(
            state,
            &client,
            "magic-link",
            &email,
            &link,
            MAGIC_LINK_LIFETIME_MINUTES,
        )
        .await?;
    }

    Ok(no_store_json(StatusCode::OK, json!({ "status": true })))
}

async fn handle_magic_link_verify(
    state: &AppState,
    headers: &HeaderMap,
    query: &HashMap<String, String>,
) -> Result<Response, ApiError> {
    let Some(token) = query
        .get("token")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    else {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "INVALID_TOKEN",
            "Verification token is required.",
        ));
    };
    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    let row = client
        .query_opt(
            "DELETE FROM app.verifications WHERE identifier = $1 AND expires_at > CURRENT_TIMESTAMP RETURNING value",
            &[&token],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    let Some(r) = row else {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "INVALID_TOKEN",
            "This sign-in link has expired or already been used.",
        ));
    };
    let raw_val: String = r.get("value");
    let parsed: Value =
        serde_json::from_str(&raw_val).unwrap_or_else(|_| json!({ "email": raw_val }));
    let email = parsed
        .get("email")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let name = parsed
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if !email.contains('@') {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "INVALID_TOKEN",
            "Invalid verification payload.",
        ));
    }

    let user = match find_user_by_email(&client, &email).await? {
        Some(mut u) => {
            if !u.email_verified {
                let _ = client
                    .execute(
                        "UPDATE app.users SET email_verified = true, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                        &[&u.id],
                    )
                    .await;
                u.email_verified = true;
            }
            u
        }
        None => create_user(&client, &email, &name, true, None).await?,
    };
    let (_sid, session_token, _exp) = create_session(&client, user.id, headers).await?;
    let cookie = build_session_set_cookie(state, &session_token);

    let wants_json = headers
        .get("accept")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|a| a.contains("application/json"));
    if wants_json {
        return Ok(with_cookies(
            no_store_json(
                StatusCode::OK,
                json!({ "token": session_token, "user": user.to_json() }),
            ),
            &[cookie],
        ));
    }

    let callback = query
        .get("callbackURL")
        .filter(|c| c.starts_with(&state.config.web_origin) || c.starts_with('/'))
        .cloned()
        .unwrap_or_else(|| state.config.web_origin.clone());
    let mut res = StatusCode::FOUND.into_response();
    if let Ok(loc) = HeaderValue::from_str(&callback) {
        res.headers_mut().insert(LOCATION, loc);
    }
    Ok(with_cookies(res, &[cookie]))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SocialSignInBody {
    provider: String,
    #[serde(default)]
    callback_url: Option<String>,
}

async fn handle_sign_in_social(
    state: &AppState,
    _headers: &HeaderMap,
    body_bytes: &Bytes,
) -> Result<Response, ApiError> {
    let body: SocialSignInBody = match serde_json::from_slice(body_bytes) {
        Ok(b) => b,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::BAD_REQUEST,
                "INVALID_BODY",
                "Invalid social sign-in request.",
            ));
        }
    };
    if body.provider != "google" {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "PROVIDER_NOT_SUPPORTED",
            "Unsupported OAuth provider.",
        ));
    }
    let Some((client_id, _secret)) = google_oauth_creds() else {
        return Ok(auth_error(
            StatusCode::NOT_FOUND,
            "GOOGLE_AUTH_DISABLED",
            "Google sign-in is not configured.",
        ));
    };
    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    let state_token = random_token(24);
    let code_verifier = random_token(32);
    let challenge = B64_URL.encode(Sha256::digest(code_verifier.as_bytes()));
    let callback_url = body
        .callback_url
        .filter(|u| u.starts_with(&state.config.web_origin) || u.starts_with('/'))
        .unwrap_or_else(|| state.config.web_origin.clone());
    let redirect_uri = format!("{}/v1/auth/callback/google", auth_base_url());
    let id = Uuid::new_v4();
    let val = json!({
        "codeVerifier": code_verifier,
        "callbackURL": callback_url,
        "redirectURI": redirect_uri,
    })
    .to_string();
    let expires_at = Utc::now() + Duration::minutes(OAUTH_STATE_LIFETIME_MINUTES);
    client
        .execute(
            "INSERT INTO app.verifications (id, identifier, value, expires_at, created_at, updated_at) VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
            &[&id as &(dyn ToSql + Sync), &state_token, &val, &expires_at],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;

    let auth_url = format!(
        "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id={}&redirect_uri={}&scope=openid%20email%20profile&state={}&code_challenge={}&code_challenge_method=S256&prompt=select_account",
        utf8_percent_encode(&client_id, NON_ALPHANUMERIC),
        utf8_percent_encode(&redirect_uri, NON_ALPHANUMERIC),
        utf8_percent_encode(&state_token, NON_ALPHANUMERIC),
        utf8_percent_encode(&challenge, NON_ALPHANUMERIC),
    );
    Ok(no_store_json(
        StatusCode::OK,
        json!({ "url": auth_url, "redirect": true }),
    ))
}

async fn handle_google_callback(
    state: &AppState,
    headers: &HeaderMap,
    query: &HashMap<String, String>,
) -> Result<Response, ApiError> {
    let Some((client_id, client_secret)) = google_oauth_creds() else {
        return Ok(auth_error(
            StatusCode::NOT_FOUND,
            "GOOGLE_AUTH_DISABLED",
            "Google sign-in is not configured.",
        ));
    };
    let Some(code) = query.get("code").filter(|s| !s.is_empty()) else {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "MISSING_CODE",
            "Missing OAuth authorization code.",
        ));
    };
    let Some(state_token) = query.get("state").filter(|s| !s.is_empty()) else {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "MISSING_STATE",
            "Missing OAuth state.",
        ));
    };
    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    let row = client
        .query_opt(
            "DELETE FROM app.verifications WHERE identifier = $1 AND expires_at > CURRENT_TIMESTAMP RETURNING value",
            &[&state_token],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    let Some(r) = row else {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "INVALID_STATE",
            "OAuth state expired or invalid.",
        ));
    };
    let saved: Value = serde_json::from_str(&r.get::<_, String>("value")).unwrap_or_default();
    let code_verifier = saved
        .get("codeVerifier")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let redirect_uri = saved
        .get("redirectURI")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let callback_url = saved
        .get("callbackURL")
        .and_then(|v| v.as_str())
        .unwrap_or(&state.config.web_origin);

    let token_res = state
        .http_client
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("redirect_uri", redirect_uri),
            ("code_verifier", code_verifier),
        ])
        .send()
        .await
        .map_err(|e| ApiError::service_unavailable("google-token-error", e.to_string()))?;
    if !token_res.status().is_success() {
        return Ok(auth_error(
            StatusCode::BAD_GATEWAY,
            "OAUTH_TOKEN_EXCHANGE_FAILED",
            "Failed to exchange Google OAuth code.",
        ));
    }
    let token_json: Value = token_res
        .json()
        .await
        .map_err(|e| ApiError::service_unavailable("google-token-parse", e.to_string()))?;
    let access_token = token_json
        .get("access_token")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let id_token = token_json.get("id_token").and_then(|v| v.as_str());
    let refresh_token = token_json.get("refresh_token").and_then(|v| v.as_str());

    let profile_res = state
        .http_client
        .get("https://www.googleapis.com/oauth2/v3/userinfo")
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| ApiError::service_unavailable("google-profile-error", e.to_string()))?;
    if !profile_res.status().is_success() {
        return Ok(auth_error(
            StatusCode::BAD_GATEWAY,
            "OAUTH_PROFILE_FAILED",
            "Failed to fetch Google user profile.",
        ));
    }
    let profile: Value = profile_res
        .json()
        .await
        .map_err(|e| ApiError::service_unavailable("google-profile-parse", e.to_string()))?;
    let sub = profile
        .get("sub")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let email = profile
        .get("email")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let name = profile
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let picture = profile.get("picture").and_then(|v| v.as_str());
    let email_verified = profile
        .get("email_verified")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    if sub.is_empty() || !email.contains('@') {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "INVALID_OAUTH_PROFILE",
            "Google profile is missing required fields.",
        ));
    }

    // Find linked Google account, or fall back to matching email user (trusted provider linking).
    let existing_acct = client
        .query_opt(
            "SELECT user_id FROM app.accounts WHERE provider_id = 'google' AND account_id = $1 LIMIT 1",
            &[&sub],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;

    let user = if let Some(r) = existing_acct {
        let uid: Uuid = r.get("user_id");
        find_user_by_id(&client, uid)
            .await?
            .ok_or_else(|| ApiError::internal("user-missing"))?
    } else if let Some(u) = find_user_by_email(&client, &email).await? {
        let aid = Uuid::new_v4();
        let _ = client
            .execute(
                "INSERT INTO app.accounts (id, account_id, provider_id, user_id, access_token, refresh_token, id_token, created_at, updated_at) \
                 VALUES ($1, $2, 'google', $3, $4, $5, $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
                &[&aid as &(dyn ToSql + Sync), &sub, &u.id, &access_token, &refresh_token, &id_token],
            )
            .await;
        u
    } else {
        let u = create_user(&client, &email, name, email_verified, picture).await?;
        let aid = Uuid::new_v4();
        let _ = client
            .execute(
                "INSERT INTO app.accounts (id, account_id, provider_id, user_id, access_token, refresh_token, id_token, created_at, updated_at) \
                 VALUES ($1, $2, 'google', $3, $4, $5, $6, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
                &[&aid as &(dyn ToSql + Sync), &sub, &u.id, &access_token, &refresh_token, &id_token],
            )
            .await;
        u
    };

    let (_sid, session_token, _exp) = create_session(&client, user.id, headers).await?;
    let cookie = build_session_set_cookie(state, &session_token);
    let mut res = StatusCode::FOUND.into_response();
    if let Ok(loc) = HeaderValue::from_str(callback_url) {
        res.headers_mut().insert(LOCATION, loc);
    }
    Ok(with_cookies(res, &[cookie]))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateUserBody {
    name: Option<String>,
    image: Option<Value>,
    last_model_family_id: Option<String>,
}

async fn handle_update_user(
    state: &AppState,
    headers: &HeaderMap,
    body_bytes: &Bytes,
) -> Result<Response, ApiError> {
    let session = match crate::auth::authenticate_session(state, &Method::POST, headers, true).await
    {
        Ok(s) => s,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::UNAUTHORIZED,
                "UNAUTHORIZED",
                "Sign in required.",
            ));
        }
    };
    let uid =
        Uuid::parse_str(&session.user.id).map_err(|_| ApiError::internal("invalid-user-id"))?;
    let body: UpdateUserBody = match serde_json::from_slice(body_bytes) {
        Ok(b) => b,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::BAD_REQUEST,
                "INVALID_BODY",
                "Invalid update-user payload.",
            ));
        }
    };

    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    if let Some(ref name) = body.name {
        let trimmed = name.trim();
        if trimmed.is_empty() || trimmed.len() > 80 {
            return Ok(auth_error(
                StatusCode::BAD_REQUEST,
                "INVALID_NAME",
                "Enter a name between 1 and 80 characters.",
            ));
        }
        client
            .execute(
                "UPDATE app.users SET name = $2, profile_revision = profile_revision + 1, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                &[&uid as &(dyn ToSql + Sync), &trimmed],
            )
            .await
            .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    }
    if let Some(ref image_val) = body.image {
        let img_opt: Option<&str> = match image_val {
            Value::Null => None,
            Value::String(s) => {
                if !(s.starts_with("https://") && s.len() <= 2000
                    || s.starts_with("data:image/") && s.len() <= 45_000)
                {
                    return Ok(auth_error(
                        StatusCode::BAD_REQUEST,
                        "INVALID_IMAGE",
                        "Use a PNG, JPEG, or WebP image under 32 KB.",
                    ));
                }
                Some(s.as_str())
            }
            _ => {
                return Ok(auth_error(
                    StatusCode::BAD_REQUEST,
                    "INVALID_IMAGE",
                    "Invalid image value.",
                ));
            }
        };
        client
            .execute(
                "UPDATE app.users SET image = $2, profile_revision = profile_revision + 1, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                &[&uid as &(dyn ToSql + Sync), &img_opt],
            )
            .await
            .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    }
    if let Some(ref model_id) = body.last_model_family_id {
        if !is_valid_selectable_model_family(model_id) {
            return Ok(auth_error(
                StatusCode::BAD_REQUEST,
                "INVALID_MODEL_FAMILY",
                "Unknown or unavailable model family.",
            ));
        }
        client
            .execute(
                "UPDATE app.users SET last_model_family_id = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                &[&uid as &(dyn ToSql + Sync), &model_id],
            )
            .await
            .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    }
    Ok(no_store_json(StatusCode::OK, json!({ "status": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChangePasswordBody {
    current_password: String,
    new_password: String,
    #[serde(default)]
    revoke_other_sessions: bool,
}

async fn handle_change_password(
    state: &AppState,
    headers: &HeaderMap,
    body_bytes: &Bytes,
) -> Result<Response, ApiError> {
    let session = match crate::auth::authenticate_session(state, &Method::POST, headers, true).await
    {
        Ok(s) => s,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::UNAUTHORIZED,
                "UNAUTHORIZED",
                "Sign in required.",
            ));
        }
    };
    let uid =
        Uuid::parse_str(&session.user.id).map_err(|_| ApiError::internal("invalid-user-id"))?;
    let body: ChangePasswordBody = match serde_json::from_slice(body_bytes) {
        Ok(b) => b,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::BAD_REQUEST,
                "INVALID_BODY",
                "Invalid change-password request.",
            ));
        }
    };
    if body.new_password.len() < 8 {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "PASSWORD_TOO_SHORT",
            "Password must be at least 8 characters.",
        ));
    }
    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    let acct = client
        .query_opt(
            "SELECT id, password FROM app.accounts WHERE user_id = $1 AND provider_id = 'credential' LIMIT 1",
            &[&uid],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    let Some(r) = acct else {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "CREDENTIAL_ACCOUNT_NOT_FOUND",
            "Password sign-in is not set up for this account.",
        ));
    };
    let acct_id: Uuid = r.get("id");
    let stored: Option<String> = r.get("password");
    if !stored
        .as_deref()
        .is_some_and(|h| verify_password(h, &body.current_password))
    {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "INVALID_PASSWORD",
            "Current password is incorrect.",
        ));
    }
    let new_hash = hash_password(&body.new_password)?;
    client
        .execute(
            "UPDATE app.accounts SET password = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
            &[&acct_id as &(dyn ToSql + Sync), &new_hash],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    if body.revoke_other_sessions
        && let Ok(sid) = Uuid::parse_str(&session.session.id)
    {
        let _ = client
            .execute(
                "DELETE FROM app.sessions WHERE user_id = $1 AND id <> $2",
                &[&uid as &(dyn ToSql + Sync), &sid],
            )
            .await;
    }
    let user = find_user_by_id(&client, uid).await?;
    Ok(no_store_json(
        StatusCode::OK,
        json!({ "token": Value::Null, "user": user.map(|u| u.to_json()).unwrap_or(Value::Null) }),
    ))
}

async fn handle_list_accounts(state: &AppState, headers: &HeaderMap) -> Result<Response, ApiError> {
    let session = match crate::auth::authenticate_session(state, &Method::GET, headers, false).await
    {
        Ok(s) => s,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::UNAUTHORIZED,
                "UNAUTHORIZED",
                "Sign in required.",
            ));
        }
    };
    let uid =
        Uuid::parse_str(&session.user.id).map_err(|_| ApiError::internal("invalid-user-id"))?;
    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    let rows = client
        .query(
            "SELECT id, provider_id, account_id, created_at, updated_at, scope \
             FROM app.accounts WHERE user_id = $1 ORDER BY created_at ASC",
            &[&uid],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    let list: Vec<Value> = rows
        .iter()
        .map(|r| {
            let scope: Option<String> = r.get("scope");
            let scopes: Vec<&str> = scope
                .as_deref()
                .map(|s| s.split([',', ' ']).filter(|p| !p.is_empty()).collect())
                .unwrap_or_default();
            json!({
                "id": r.get::<_, Uuid>("id").to_string(),
                "providerId": r.get::<_, String>("provider_id"),
                "accountId": r.get::<_, String>("account_id"),
                "createdAt": r.get::<_, DateTime<Utc>>("created_at").to_rfc3339(),
                "updatedAt": r.get::<_, DateTime<Utc>>("updated_at").to_rfc3339(),
                "scopes": scopes,
            })
        })
        .collect();
    Ok(no_store_json(StatusCode::OK, Value::Array(list)))
}

#[derive(Deserialize)]
struct RequestPasswordResetBody {
    email: String,
}

async fn handle_request_password_reset(
    state: &AppState,
    _headers: &HeaderMap,
    body_bytes: &Bytes,
) -> Result<Response, ApiError> {
    if !email_password_enabled() || !email_transport_configured() {
        return Ok(auth_error(
            StatusCode::NOT_FOUND,
            "PASSWORD_RESET_DISABLED",
            "Password reset email is not configured.",
        ));
    }
    let body: RequestPasswordResetBody = match serde_json::from_slice(body_bytes) {
        Ok(b) => b,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::BAD_REQUEST,
                "INVALID_BODY",
                "Invalid password reset request.",
            ));
        }
    };
    let email = body.email.trim().to_lowercase();
    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    if let Some(user) = find_user_by_email(&client, &email).await? {
        let token = random_token(32);
        let id = Uuid::new_v4();
        let identifier = format!("reset-password:{token}");
        let expires_at = Utc::now() + Duration::minutes(PASSWORD_RESET_LIFETIME_MINUTES);
        client
            .execute(
                "INSERT INTO app.verifications (id, identifier, value, expires_at, created_at, updated_at) VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
                &[&id as &(dyn ToSql + Sync), &identifier, &user.id.to_string(), &expires_at],
            )
            .await
            .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
        let url = format!(
            "{}/login/reset-password?token={}",
            state.config.web_origin.trim_end_matches('/'),
            utf8_percent_encode(&token, NON_ALPHANUMERIC),
        );
        enqueue_email_delivery(
            state,
            &client,
            "password-reset",
            &user.email,
            &url,
            PASSWORD_RESET_LIFETIME_MINUTES,
        )
        .await?;
    }
    Ok(no_store_json(
        StatusCode::OK,
        json!({ "status": true, "message": "If this email exists, a reset link has been sent." }),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetPasswordBody {
    new_password: String,
    token: String,
}

async fn handle_reset_password(
    state: &AppState,
    _headers: &HeaderMap,
    body_bytes: &Bytes,
) -> Result<Response, ApiError> {
    let body: ResetPasswordBody = match serde_json::from_slice(body_bytes) {
        Ok(b) => b,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::BAD_REQUEST,
                "INVALID_BODY",
                "Invalid reset-password request.",
            ));
        }
    };
    if body.new_password.len() < 8 {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "PASSWORD_TOO_SHORT",
            "Password must be at least 8 characters.",
        ));
    }
    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    let identifier = format!("reset-password:{}", body.token.trim());
    let row = client
        .query_opt(
            "DELETE FROM app.verifications WHERE identifier = $1 AND expires_at > CURRENT_TIMESTAMP RETURNING value",
            &[&identifier],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    let Some(r) = row else {
        return Ok(auth_error(
            StatusCode::BAD_REQUEST,
            "INVALID_TOKEN",
            "Invalid or expired password reset token.",
        ));
    };
    let uid = Uuid::parse_str(&r.get::<_, String>("value")).map_err(|_| {
        ApiError::bad_request("invalid-token", "Invalid password reset verification")
    })?;
    let new_hash = hash_password(&body.new_password)?;
    let updated = client
        .execute(
            "UPDATE app.accounts SET password = $2, updated_at = CURRENT_TIMESTAMP \
             WHERE user_id = $1 AND provider_id = 'credential'",
            &[&uid as &(dyn ToSql + Sync), &new_hash],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    if updated == 0 {
        let aid = Uuid::new_v4();
        client
            .execute(
                "INSERT INTO app.accounts (id, account_id, provider_id, user_id, password, created_at, updated_at) \
                 VALUES ($1, $2, 'credential', $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
                &[
                    &aid as &(dyn ToSql + Sync),
                    &uid.to_string(),
                    &uid,
                    &new_hash,
                ],
            )
            .await
            .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    }
    // Better Auth config sets revokeSessionsOnPasswordReset: true
    let _ = client
        .execute("DELETE FROM app.sessions WHERE user_id = $1", &[&uid])
        .await;
    Ok(no_store_json(StatusCode::OK, json!({ "status": true })))
}

#[derive(Deserialize)]
struct InvitationTokenBody {
    token: String,
}

async fn handle_invitation_details(
    state: &AppState,
    body_bytes: &Bytes,
) -> Result<Response, ApiError> {
    let body: InvitationTokenBody = match serde_json::from_slice(body_bytes) {
        Ok(b) => b,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::NOT_FOUND,
                "INVITATION_UNAVAILABLE",
                "This invitation is not available.",
            ));
        }
    };
    let hash = hex::encode(Sha256::digest(body.token.trim().as_bytes()));
    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    let row = client
        .query_opt(
            "SELECT i.workspace_id, i.email, i.status, i.expires_at, w.name AS workspace_name, w.slug AS workspace_slug \
             FROM app.workspace_invitations i \
             JOIN app.workspaces w ON w.id = i.workspace_id \
             WHERE i.token_hash = $1 LIMIT 1",
            &[&hash],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    let Some(r) = row else {
        return Ok(auth_error(
            StatusCode::NOT_FOUND,
            "INVITATION_UNAVAILABLE",
            "This invitation is not available.",
        ));
    };
    let email: String = r.get("email");
    let status: String = r.get("status");
    let expires_at: DateTime<Utc> = r.get("expires_at");
    let has_account = find_user_by_email(&client, &email).await?.is_some();
    let effective_status = if status == "pending" && expires_at > Utc::now() {
        "active"
    } else if status == "pending" {
        "expired"
    } else {
        status.as_str()
    };
    Ok(no_store_json(
        StatusCode::OK,
        json!({
            "status": effective_status,
            "workspaceId": r.get::<_, Uuid>("workspace_id").to_string(),
            "workspaceName": r.get::<_, String>("workspace_name"),
            "workspaceSlug": r.get::<_, String>("workspace_slug"),
            "email": email,
            "hasAccount": has_account,
            "linkSignIn": effective_status == "active" && magic_link_enabled() && !has_account,
        }),
    ))
}

async fn handle_invitation_sign_in(
    state: &AppState,
    headers: &HeaderMap,
    body_bytes: &Bytes,
) -> Result<Response, ApiError> {
    if !magic_link_enabled() {
        return Ok(auth_error(
            StatusCode::NOT_FOUND,
            "INVITATION_SIGN_IN_DISABLED",
            "Invitation links cannot sign in on this instance.",
        ));
    }
    if crate::auth::authenticate_session(state, &Method::POST, headers, false)
        .await
        .is_ok()
    {
        return Ok(auth_error(
            StatusCode::CONFLICT,
            "SIGNED_IN",
            "Sign out before using this invitation.",
        ));
    }
    let body: InvitationTokenBody = match serde_json::from_slice(body_bytes) {
        Ok(b) => b,
        Err(_) => {
            return Ok(auth_error(
                StatusCode::NOT_FOUND,
                "INVITATION_UNAVAILABLE",
                "This invitation is not available.",
            ));
        }
    };
    let hash = hex::encode(Sha256::digest(body.token.trim().as_bytes()));
    let pool = require_pool(state)?;
    let client = pool
        .get()
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-unavailable", e.to_string()))?;

    let row = client
        .query_opt(
            "SELECT id, workspace_id, email, role FROM app.workspace_invitations \
             WHERE token_hash = $1 AND status = 'pending' AND expires_at > CURRENT_TIMESTAMP LIMIT 1",
            &[&hash],
        )
        .await
        .map_err(|e| ApiError::service_unavailable("auth-db-error", format!("{e:?}")))?;
    let Some(r) = row else {
        return Ok(auth_error(
            StatusCode::NOT_FOUND,
            "INVITATION_UNAVAILABLE",
            "This invitation is not available.",
        ));
    };
    let inv_id: Uuid = r.get("id");
    let workspace_id: Uuid = r.get("workspace_id");
    let email: String = r.get("email");
    let role: String = r.get("role");

    if find_user_by_email(&client, &email).await?.is_some()
        || alias_of_another_user(&client, &email).await?
    {
        return Ok(auth_error(
            StatusCode::CONFLICT,
            "ACCOUNT_EXISTS",
            "An account already exists for this address.",
        ));
    }

    let user = create_user(&client, &email, "", true, None).await?;
    let membership_id = Uuid::new_v4();
    let runtime = crate::route_support::require_runtime(state)?;
    let uid_str = user.id.to_string();
    let role_clone = role.clone();
    runtime
        .transaction_try(
            &workspace_id.to_string(),
            tulipfarm_workspace_storage::COMMON_COMPATIBILITY,
            tulipfarm_workspace_storage::WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let tbl = tulipfarm_workspace_storage::qualified(&tx.schema, "tf_memberships");
                    tx.tx
                        .execute(
                            &format!(
                                "INSERT INTO {tbl} (id, user_id, role, created_at) \
                                 VALUES ($1, $2, $3, clock_timestamp())"
                            ),
                            &[&membership_id as &(dyn ToSql + Sync), &uid_str, &role_clone],
                        )
                        .await
                        .map_err(ApiError::from)?;
                    Ok::<(), ApiError>(())
                })
            },
        )
        .await?;

    let _ = client
        .execute(
            "UPDATE app.workspace_invitations SET status = 'accepted', accepted_at = CURRENT_TIMESTAMP WHERE id = $1",
            &[&inv_id],
        )
        .await;

    let (_sid, session_token, _exp) = create_session(&client, user.id, headers).await?;
    let cookie = build_session_set_cookie(state, &session_token);
    Ok(with_cookies(
        no_store_json(
            StatusCode::OK,
            json!({
                "workspaceId": workspace_id.to_string(),
                "membershipId": membership_id.to_string(),
            }),
        ),
        &[cookie],
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrypt_hash_and_verify_roundtrip() {
        let hash = hash_password("correct-horse-battery-staple").expect("hash");
        assert!(hash.contains(':'));
        let (salt, key) = hash.split_once(':').unwrap();
        assert_eq!(salt.len(), 32);
        assert_eq!(key.len(), 128);
        assert!(verify_password(&hash, "correct-horse-battery-staple"));
        assert!(!verify_password(&hash, "wrong-password"));
    }

    #[test]
    fn canonical_email_normalizes_gmail() {
        assert_eq!(
            canonical_email("Alice.Smith+tag@googlemail.com"),
            "alicesmith@gmail.com"
        );
        assert_eq!(canonical_email("Bob+1@example.com"), "bob+1@example.com");
    }

    #[test]
    fn safe_redirect_blocks_open_redirects() {
        assert_eq!(
            safe_redirect_path(Some("/workspace/foo?a=1")),
            "/workspace/foo?a=1"
        );
        assert_eq!(safe_redirect_path(Some("//evil.com")), "/");
        assert_eq!(safe_redirect_path(Some("https://evil.com")), "/");
        assert_eq!(safe_redirect_path(None), "/");
    }
}
