#![forbid(unsafe_code)]

use axum::{
    Json,
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use hmac::{Hmac, Mac};
use lru::LruCache;
use percent_encoding::percent_decode_str;
use serde_json::json;
use sha2::Sha256;
use std::{
    hash::Hash,
    net::IpAddr,
    num::NonZeroUsize,
    sync::Mutex,
    time::{Duration, Instant},
};
use tulipfarm_db::{DbError, Pool};
use uuid::Uuid;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Lane {
    Read,
    Write,
}

struct Budget<K> {
    max: usize,
    windows: Mutex<LruCache<K, (Instant, usize)>>,
}

impl<K: Hash + Eq> Budget<K> {
    fn new(max: usize) -> Self {
        Self {
            max,
            windows: Mutex::new(LruCache::new(
                NonZeroUsize::new(10_000).unwrap_or(NonZeroUsize::MIN),
            )),
        }
    }

    fn charge(&self, key: K) -> Result<(), Denial> {
        let mut windows = self.windows.lock().map_err(|_| Denial::Internal)?;
        let now = Instant::now();
        let (end, count) = windows.get_or_insert_mut(key, || (now, 0));
        if *end <= now {
            *end = now + Duration::from_secs(60);
            *count = 0;
        }
        if *count >= self.max {
            return Err(Denial::Limited(
                (*end - now).as_millis().div_ceil(1000).max(1),
            ));
        }
        *count += 1;
        Ok(())
    }
}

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
    Limited(u128),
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

pub struct Admission {
    db: Pool,
    key: Vec<u8>,
    pub origin: HeaderValue,
    address: Budget<(Lane, IpAddr)>,
    general: Budget<IpAddr>,
    account: Budget<(Lane, Uuid)>,
    workspace: Budget<(Lane, Uuid, String)>,
}

impl Admission {
    pub fn new(db: Pool, key: Vec<u8>, origin: HeaderValue, max: usize) -> Self {
        Self {
            db,
            key,
            origin,
            address: Budget::new(max * 10),
            general: Budget::new(max),
            account: Budget::new(max * 2),
            workspace: Budget::new(max),
        }
    }

    fn signed(&self, headers: &HeaderMap, name: &str) -> Option<String> {
        let raw = headers
            .get_all("cookie")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|s| s.split(';'))
            .filter_map(|p| p.split_once('='))
            .find(|(key, _)| key.trim() == name)?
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
            .query_opt(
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
                &[&token, &remember],
            )
            .await?;
        row.map(|r| Ok((r.try_get(0)?, r.try_get(1)?))).transpose()
    }

    pub async fn workspace_session(
        &self,
        peer: IpAddr,
        method: &Method,
        headers: &HeaderMap,
        workspace: &str,
    ) -> Result<Uuid, Denial> {
        let lane = if matches!(*method, Method::GET | Method::HEAD) {
            Lane::Read
        } else {
            Lane::Write
        };
        let ip = network(peer);
        self.address.charge((lane, ip))?;
        let session = self.session(headers).await.map_err(|e| {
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
            tracing::error!(event = "session_lookup_failed", kind, sqlstate, diagnostic);
            Denial::Internal
        })?;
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
            self.account.charge((lane, user))?;
            self.workspace
                .charge((lane, user, workspace.to_ascii_lowercase()))?;
        } else {
            self.general.charge(ip)?;
            if expected.iter().next().is_some() {
                return Err(Denial::Anonymous);
            }
        }
        if lane == Lane::Write
            && method != Method::OPTIONS
            && (headers.get_all("origin").iter().count() != 1
                || headers.get("origin") != Some(&self.origin))
        {
            return Err(Denial::Origin);
        }
        session.map(|(_, user)| user).ok_or(Denial::Anonymous)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn anonymous_origin_and_address_order() -> anyhow::Result<()> {
        let origin = HeaderValue::from_static("http://localhost:5173");
        let admission = Admission::new(
            tulipfarm_db::build_pool("postgres://127.0.0.1:1/test", 1, None)?,
            vec![0; 32],
            origin.clone(),
            1,
        );
        let ip = "127.0.0.1".parse()?;
        let mut headers = HeaderMap::new();
        assert!(matches!(
            admission
                .workspace_session(ip, &Method::POST, &headers, "a")
                .await,
            Err(Denial::Origin)
        ));
        headers.insert("origin", origin);
        let other = "127.0.0.2".parse()?;
        assert!(matches!(
            admission
                .workspace_session(other, &Method::POST, &headers, "a")
                .await,
            Err(Denial::Anonymous)
        ));
        headers.remove("origin");
        headers.insert(
            "x-tulipfarm-expected-session",
            HeaderValue::from_static("changed"),
        );
        assert!(matches!(
            admission
                .workspace_session("127.0.0.3".parse()?, &Method::POST, &headers, "a")
                .await,
            Err(Denial::Anonymous)
        ));
        for _ in 0..10 {
            assert!(matches!(
                admission
                    .workspace_session(ip, &Method::HEAD, &headers, "b")
                    .await,
                Err(Denial::Limited(60))
            ));
        }
        assert!(matches!(
            admission.address.charge((Lane::Read, ip)),
            Err(Denial::Limited(60))
        ));
        assert!(admission.address.charge((Lane::Write, ip)).is_ok());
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
