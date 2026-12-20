use anyhow::{Result, ensure};
use axum::{
    Router,
    body::Bytes,
    http::{StatusCode, header},
    routing::get,
};
use serde_json::Value;
use std::{net::SocketAddr, time::Duration};

pub(super) const AUTH: &str = "/v1/auth/options";
pub(super) const GUIDE: &str = "/v1/public/guide/options";
pub(super) const AUTH_CONFIG: &str = "/v1/internal/auth-options";
pub(super) const GUIDE_CONFIG: &str = "/v1/internal/guide-options";
pub(super) const GUIDE_ORIGIN: &str = "/v1/internal/guide-origin";

pub(super) fn guide(value: &Value) -> bool {
    value.as_object().is_some_and(|fields| fields.len() == 6)
        && value["enabled"] == true
        && value["modelAvailable"].is_boolean()
        && matches!(
            value.get("turnstileSiteKey"),
            Some(Value::Null | Value::String(_))
        )
        && value["appOrigin"].is_string()
        && value["googleAvailable"].is_boolean()
        && value["messageCharacters"].as_u64().is_some_and(|n| n > 0)
}

pub(super) fn auth(value: &Value) -> bool {
    let Some(fields) = value.as_object() else {
        return false;
    };
    matches!(
        value.get("turnstileSiteKey"),
        Some(Value::Null | Value::String(_))
    ) && value["google"].is_boolean()
        && value["magicLink"].is_boolean()
        && fields.contains_key("emailPassword") == fields.contains_key("passwordResetEmail")
        && fields.iter().all(|(key, field)| match key.as_str() {
            "turnstileSiteKey" | "google" | "magicLink" => true,
            "passwordResetEmail" => field.is_boolean(),
            "devAutoSignIn" | "localAutoSignIn" | "emailPassword" => field == true,
            _ => false,
        })
}

pub(super) async fn load(
    address: SocketAddr,
    path: &'static str,
    origin: Option<&str>,
    validate: fn(&Value) -> bool,
) -> Result<Bytes> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(3))
        .build()?;
    let mut request = client.get(format!("http://{address}{path}"));
    if let Some(origin) = origin {
        request = request.header(header::ORIGIN, origin);
    }
    let mut response = request.send().await?;
    if let Some(origin) = origin {
        ensure!(
            response
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_some_and(|v| v == origin)
                && !response
                    .headers()
                    .contains_key(header::ACCESS_CONTROL_ALLOW_CREDENTIALS),
            "unexpected public options origin policy"
        );
    }
    ensure!(
        response.status() == StatusCode::OK && !response.headers().contains_key(header::SET_COOKIE),
        "expected stateless public options for {path}"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= 16384,
            "oversized public options"
        );
        bytes.extend_from_slice(&chunk);
    }
    let value = serde_json::from_slice(&bytes)?;
    ensure!(validate(&value), "invalid public options for {path}");
    Ok(Bytes::from(bytes))
}

pub(super) fn register(app: Router, path: &'static str, body: Bytes) -> Router {
    app.route(
        path,
        get(move || async move {
            (
                [(header::CONTENT_TYPE, "application/json; charset=utf-8")],
                body,
            )
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn guide_only_serves_the_verified_origin() -> Result<()> {
        use crate::proxy::policy::Policy;
        use axum::extract::Request;
        let policy = Policy::new("direct", None, "https://web.example", 300)?;
        let mut request = Request::get(GUIDE).body(axum::body::Body::empty())?;
        assert!(!policy.native(&request, true));
        request
            .headers_mut()
            .insert(header::ORIGIN, "https://web.example".parse()?);
        assert!(policy.native(&request, true));
        assert!(!policy.native(&request, false));
        request
            .headers_mut()
            .append(header::ORIGIN, "https://other.example".parse()?);
        assert!(!policy.native(&request, true));
        request
            .headers_mut()
            .insert(header::ORIGIN, "https://other.example".parse()?);
        assert!(!policy.native(&request, true));
        Ok(())
    }

    #[test]
    fn guide_rejects_incomplete_or_unexpected_data() {
        let mut value = json!({"enabled":true,"modelAvailable":false,"turnstileSiteKey":null,
            "appOrigin":"https://web.example","googleAvailable":true,"messageCharacters":1200});
        assert!(guide(&value));
        value["messageCharacters"] = json!(0);
        assert!(!guide(&value));
        value["messageCharacters"] = json!(1200);
        value["unexpected"] = json!(true);
        assert!(!guide(&value));
    }

    #[test]
    fn auth_requires_only_public_fields_and_complete_password_options() {
        let mut value = json!({"turnstileSiteKey":null,"google":true,"magicLink":false});
        assert!(auth(&value));
        value["emailPassword"] = json!(true);
        assert!(!auth(&value));
        value["passwordResetEmail"] = json!(false);
        value["localAutoSignIn"] = json!(true);
        assert!(auth(&value));
        value["unexpected"] = json!("private");
        assert!(!auth(&value));
    }

    #[tokio::test]
    async fn auth_snapshot_survives_upstream_shutdown_and_obeys_request_policy() -> Result<()> {
        use crate::proxy::{policy::Policy, router};
        use tokio::net::TcpListener;
        const BODY: &str = r#"{"turnstileSiteKey":"demo","google":false,"magicLink":true}"#;
        let backend = TcpListener::bind("127.0.0.1:0").await?;
        let upstream = backend.local_addr()?;
        let server = tokio::spawn(async move {
            axum::serve(backend, Router::new().route(AUTH, get(|| async { BODY }))).await
        });
        let body = load(upstream, AUTH, None, auth).await?;
        server.abort();
        let _ = server.await;
        let policy = Policy::new(
            "direct",
            Some("https://api.example"),
            "https://web.example",
            1,
        )?;
        let app = router(register(Router::new(), AUTH, body), Some(upstream), policy);
        let front = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}{AUTH}?test=1", front.local_addr()?);
        tokio::spawn(async move { axum::serve(front, app).await });
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()?;
        let send = || client.get(&url).header(header::HOST, "api.example").send();
        let response = send().await?;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "https://web.example"
        );
        assert_eq!(response.text().await?, BODY);
        assert_eq!(send().await?.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            client.get(&url).send().await?.status(),
            StatusCode::BAD_GATEWAY
        );
        assert_eq!(
            client
                .post(&url)
                .header(header::HOST, "api.example")
                .send()
                .await?
                .status(),
            StatusCode::BAD_GATEWAY
        );
        Ok(())
    }
}
