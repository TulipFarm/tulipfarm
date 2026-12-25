#![forbid(unsafe_code)]

use axum::{
    Json,
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use hmac::{Hmac, Mac};
use percent_encoding::percent_decode_str;
use serde_json::json;
use sha2::Sha256;
use std::net::IpAddr;
use tokio_postgres::types::Type;
use tulipfarm_db::{DbError, Pool};
use uuid::Uuid;

fn network(ip: IpAddr) -> IpAddr {
    match ip.to_canonical() {
        IpAddr::V6(v6) => IpAddr::V6((v6.to_bits() & (u128::MAX << 64)).into()),
        v4 => v4,
    }
}

pub enum Denial {
    Anonymous,
    Changed,
    Origin,
    Limited(i32),
    Internal,
}

impl IntoResponse for Denial {
    fn into_response(self) -> Response {
        let (status, message) = match self {
            Self::Anonymous => (StatusCode::UNAUTHORIZED, "sign-in-required"),
            Self::Changed => (StatusCode::UNAUTHORIZED, "session-changed"),
            Self::Origin => (StatusCode::FORBIDDEN, "untrusted-origin"),
            Self::Internal => (StatusCode::INTERNAL_SERVER_ERROR, "internal-server-error"),
            Self::Limited(seconds) => {
                return (
                    StatusCode::TOO_MANY_REQUESTS,
                    [("retry-after", seconds.to_string())],
                    Json(json!({"error":"rate-limit-exceeded"})),
                )
                    .into_response();
            }
        };
        (status, Json(json!({"error":message}))).into_response()
    }
}

struct Limit {
    budget: &'static str,
    key: String,
    max: i32,
}

impl Limit {
    fn check(&self, hits: i32, retry: i32) -> Result<(), Denial> {
        if hits > self.max {
            tracing::warn!(event = "api_rate_limited", budget = self.budget, retry);
            return Err(Denial::Limited(retry));
        }
        Ok(())
    }
}

const CHARGED: &str = "hits,GREATEST(1,CEIL(EXTRACT(EPOCH FROM (expires_at-statement_timestamp()))))::integer AS retry";

fn spend(before: &str, after: &str, max: &str) -> String {
    format!(
        "INSERT INTO app.api_rate_limits AS limits (key,hits,expires_at)
         {before}statement_timestamp()+interval '60 seconds'{after}
         ON CONFLICT (key) DO UPDATE SET
           hits=CASE WHEN limits.expires_at<=statement_timestamp() THEN 1 ELSE LEAST(limits.hits+1,{max}+1) END,
           expires_at=CASE WHEN limits.expires_at<=statement_timestamp() THEN EXCLUDED.expires_at ELSE limits.expires_at END"
    )
}

pub struct Admission {
    secure: bool,
    db: Pool,
    key: Vec<u8>,
    pub origin: HeaderValue,
    max: usize,
}

impl Admission {
    pub fn new(db: Pool, key: Vec<u8>, origin: HeaderValue, max: usize) -> Self {
        Self {
            secure: false,
            db,
            key,
            origin,
            max,
        }
    }

    pub fn secure_cookies(mut self, secure: bool) -> Self {
        self.secure = secure;
        self
    }

    fn signed(&self, headers: &HeaderMap, name: &str) -> Option<String> {
        let raw = headers
            .get_all("cookie")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|s| s.split(';'))
            .filter_map(|p| p.split_once('='))
            .find(|(key, _)| {
                if self.secure {
                    key.trim().strip_prefix("__Secure-") == Some(name)
                } else {
                    key.trim() == name
                }
            })?
            .1
            .trim();
        let raw = raw
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .unwrap_or(raw);
        let decoded = percent_decode_str(raw).decode_utf8().ok()?;
        let (value, signature) = decoded.rsplit_once('.')?;
        if value.is_empty() || signature.len() != 44 || !signature.ends_with('=') {
            return None;
        }
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.key).ok()?;
        mac.update(value.as_bytes());
        mac.verify_slice(&STANDARD.decode(signature).ok()?).ok()?;
        Some(value.to_owned())
    }

    async fn session(&self, headers: &HeaderMap) -> Result<Option<(Uuid, Uuid)>, DbError> {
        let Some(token) = self.signed(headers, "better-auth.session_token") else {
            return Ok(None);
        };
        let remember = self.signed(headers, "better-auth.dont_remember").is_none();
        let db = self.db.get().await?;
        let row = db
            .query_typed_opt(
                "WITH current_session AS (
               SELECT s.id, s.user_id, s.expires_at,
                      s.expires_at < now() AS expired,
                      $2::boolean AND s.expires_at <= now()+interval '144 hours' AS due
               FROM app.sessions s JOIN app.users u ON u.id=s.user_id WHERE s.token=$1
             ), removed AS (
               DELETE FROM app.sessions s USING current_session c
               WHERE c.expired AND s.id=c.id AND s.token=$1 AND s.expires_at=c.expires_at
             ), renewed AS (
               UPDATE app.sessions s SET expires_at=now()+interval '168 hours', updated_at=now()
               FROM current_session c WHERE NOT c.expired AND c.due AND s.id=c.id
                 AND s.token=$1 AND s.user_id=c.user_id AND s.expires_at>=now()
               RETURNING s.id
             )
             SELECT id,user_id FROM current_session
             WHERE NOT expired AND (NOT due OR EXISTS(SELECT FROM renewed))",
                &[(&token, Type::TEXT), (&remember, Type::BOOL)],
            )
            .await?;
        row.map(|r| Ok((r.try_get(0)?, r.try_get(1)?))).transpose()
    }

    fn limit(
        &self,
        budget: &'static str,
        identity: &str,
        multiplier: usize,
    ) -> Result<Limit, Denial> {
        let max = i32::try_from(self.max.checked_mul(multiplier).ok_or(Denial::Internal)?)
            .map_err(|_| Denial::Internal)?;
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.key).map_err(|_| Denial::Internal)?;
        mac.update(format!("admission-{budget}:{identity}").as_bytes());
        Ok(Limit {
            budget,
            key: hex::encode(mac.finalize().into_bytes()),
            max,
        })
    }

    async fn charge(&self, limit: Limit) -> Result<(), Denial> {
        let result: Result<_, DbError> = async {
            let row = self
                .db
                .get()
                .await?
                .query_typed_one(
                    &format!("{} RETURNING {CHARGED}", spend("VALUES ($1,1,", ")", "$2")),
                    &[(&limit.key, Type::TEXT), (&limit.max, Type::INT4)],
                )
                .await?;
            Ok((row.try_get(0)?, row.try_get(1)?))
        }
        .await;
        let (hits, retry) = result.map_err(database_failure)?;
        limit.check(hits, retry)
    }

    async fn charge_in_order(&self, first: Limit, second: Limit) -> Result<(), Denial> {
        let result: Result<_, DbError> = async {
            let sql = format!(
                "WITH first AS ({} RETURNING {CHARGED}),
                 second AS ({} RETURNING {CHARGED})
                 SELECT first.hits,first.retry,second.hits,second.retry
                 FROM first LEFT JOIN second ON true",
                spend("VALUES ($1,1,", ")", "$2"),
                spend("SELECT $3,1,", " FROM first WHERE first.hits<=$2", "$4"),
            );
            let row = self
                .db
                .get()
                .await?
                .query_typed_one(
                    &sql,
                    &[
                        (&first.key, Type::TEXT),
                        (&first.max, Type::INT4),
                        (&second.key, Type::TEXT),
                        (&second.max, Type::INT4),
                    ],
                )
                .await?;
            Ok((
                (row.try_get(0)?, row.try_get(1)?),
                (
                    row.try_get::<_, Option<i32>>(2)?,
                    row.try_get::<_, Option<i32>>(3)?,
                ),
            ))
        }
        .await;
        let ((hits, retry), next) = result.map_err(database_failure)?;
        first.check(hits, retry)?;
        let (Some(hits), Some(retry)) = next else {
            return Err(Denial::Internal);
        };
        second.check(hits, retry)
    }

    pub async fn workspace_session(
        &self,
        peer: IpAddr,
        method: &Method,
        headers: &HeaderMap,
        workspace: &str,
    ) -> Result<Uuid, Denial> {
        let is_write = !matches!(*method, Method::GET | Method::HEAD);
        let lane = if is_write { "write" } else { "read" };
        let ip = network(peer);
        self.charge(self.limit("workspace-address", &format!("{lane}:{ip}"), 10)?)
            .await?;
        let session = self.session(headers).await.map_err(database_failure)?;
        let expected = headers.get_all("x-tulipfarm-expected-session");
        if let Some((id, user)) = session {
            if expected.iter().count() > 1
                || expected
                    .iter()
                    .next()
                    .is_some_and(|v| v != id.to_string().as_str())
            {
                return Err(Denial::Changed);
            }
            self.charge_in_order(
                self.limit("account", &format!("{lane}:{user}"), 2)?,
                self.limit(
                    "account-workspace",
                    &format!("{lane}:{user}:{}", workspace.to_ascii_lowercase()),
                    1,
                )?,
            )
            .await?;
        } else {
            self.charge(self.limit("address", &ip.to_string(), 1)?)
                .await?;
            if expected.iter().next().is_some() {
                return Err(Denial::Anonymous);
            }
        }
        if is_write
            && method != Method::OPTIONS
            && (headers.get_all("origin").iter().count() != 1
                || headers.get("origin") != Some(&self.origin))
        {
            return Err(Denial::Origin);
        }
        session.map(|(_, user)| user).ok_or(Denial::Anonymous)
    }
}

fn database_failure(e: DbError) -> Denial {
    let (kind, detail) = match &e {
        DbError::Postgres(err) => ("postgres", err.as_db_error()),
        DbError::Pool(_) => ("pool", None),
        DbError::Config(_) => ("config", None),
        DbError::Unavailable(_) => ("unavailable", None),
    };
    let sqlstate = detail.map(|d| d.code().code());
    let diagnostic = detail
        .filter(|d| d.code().code().starts_with("42"))
        .map(|d| d.message());
    tracing::error!(event = "admission_failed", kind, sqlstate, diagnostic);
    Denial::Internal
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unavailable_address_budget_precedes_session_and_origin() -> anyhow::Result<()> {
        let origin = HeaderValue::from_static("http://localhost:5173");
        let admission = Admission::new(
            tulipfarm_db::build_pool("postgres://127.0.0.1:1/test", 1, None)?,
            vec![0; 32],
            origin.clone(),
            1,
        );
        let ip = "127.0.0.1".parse()?;
        let headers = HeaderMap::new();
        assert!(matches!(
            admission
                .workspace_session(ip, &Method::POST, &headers, "a")
                .await,
            Err(Denial::Internal)
        ));
        Ok(())
    }

    #[test]
    fn ip_buckets() -> anyhow::Result<()> {
        assert_eq!(
            network("::ffff:127.0.0.1".parse()?),
            network("127.0.0.1".parse()?)
        );
        assert_eq!(
            network("2001:db8::1".parse()?),
            network("2001:db8::2".parse()?)
        );
        assert_ne!(
            network("2001:db8::1".parse()?),
            network("2001:db8:0:1::1".parse()?)
        );
        Ok(())
    }
}
