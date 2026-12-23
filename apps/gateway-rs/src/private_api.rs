use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use futures_util::TryStreamExt;
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, Response, StatusCode, header};
use http_body_util::{BodyExt, LengthLimitError, Limited};
use tulipfarm_apps::{
    PRIVATE_APP_VIEWER_HEADER, PreviewSession, PrivateAppMode, PrivateAppViewerClaim,
    allowed_private_app_api_subpath, sign_private_app_viewer,
};

use crate::http::{
    GatewayBody, GatewayResponse, json_error_response, set_security_defaults, stream_body,
};

const BODY_LIMIT: usize = 10 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(90);
const REQUEST_HEADERS: [HeaderName; 2] = [
    header::CONTENT_TYPE,
    HeaderName::from_static("idempotency-key"),
];
const RESPONSE_HEADERS: [HeaderName; 3] = [
    header::CONTENT_TYPE,
    header::CONTENT_DISPOSITION,
    header::RETRY_AFTER,
];

pub struct PrivateApi {
    origin: String,
    secret: Vec<u8>,
    client: reqwest::Client,
}

impl PrivateApi {
    pub fn new(origin: &str, secret: &str) -> Result<Self, reqwest::Error> {
        Ok(Self {
            origin: origin.trim_end_matches('/').to_owned(),
            secret: secret.as_bytes().to_vec(),
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .timeout(TIMEOUT)
                .build()?,
        })
    }

    async fn send(
        &self,
        method: Method,
        target: &str,
        headers: &HeaderMap,
        body: Bytes,
        session: &PreviewSession,
        mode: PrivateAppMode,
    ) -> Result<reqwest::Response, String> {
        let minted_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_secs();
        let claim = PrivateAppViewerClaim {
            workspace_id: session.workspace_id,
            app_id: session.app_id,
            membership_id: session.membership_id,
            mode,
            minted_at,
        };
        let token = sign_private_app_viewer(&self.secret, &claim)
            .ok_or("the viewer could not be signed")?;
        let mut request = self
            .client
            .request(
                method,
                format!("{}/v1/private-app-api{target}", self.origin),
            )
            .header(PRIVATE_APP_VIEWER_HEADER, token);
        for name in REQUEST_HEADERS {
            if let Some(value) = headers.get(&name) {
                request = request.header(name, value);
            }
        }
        if !body.is_empty() {
            request = request.body(body);
        }
        request
            .send()
            .await
            .map_err(|error| format!("{:?}", error.without_url()))
    }
}

fn unavailable() -> GatewayResponse {
    json_error_response(
        StatusCode::SERVICE_UNAVAILABLE,
        "private-app-api-unavailable",
        None,
    )
}

pub async fn handle_private_api(
    api: Option<&PrivateApi>,
    req: Request<GatewayBody>,
    session: &PreviewSession,
    mode: PrivateAppMode,
    shell_origin: &str,
) -> GatewayResponse {
    let (parts, body) = req.into_parts();
    let Some(subpath) = allowed_private_app_api_subpath(parts.method.as_str(), parts.uri.path())
    else {
        return json_error_response(StatusCode::FORBIDDEN, "private-app-capability-denied", None);
    };
    let Some(api) = api else {
        return unavailable();
    };
    let body = match Limited::new(body, BODY_LIMIT).collect().await {
        Ok(body) => body.to_bytes(),
        Err(error) if error.is::<LengthLimitError>() => {
            return json_error_response(StatusCode::PAYLOAD_TOO_LARGE, "request-too-large", None);
        }
        Err(_) => return json_error_response(StatusCode::BAD_REQUEST, "invalid-request", None),
    };
    let target = match parts.uri.query() {
        Some(query) => format!("{subpath}?{query}"),
        None => subpath.to_owned(),
    };
    let upstream = match api
        .send(parts.method, &target, &parts.headers, body, session, mode)
        .await
    {
        Ok(response) => response,
        Err(error) => {
            tracing::error!(%error, "Private app API request failed");
            return unavailable();
        }
    };

    let status = upstream.status();
    let mut headers = HeaderMap::new();
    for name in RESPONSE_HEADERS {
        if let Some(value) = upstream.headers().get(&name) {
            headers.insert(name, value.clone());
        }
    }
    set_security_defaults(&mut headers);
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    for policy in upstream
        .headers()
        .get_all(header::CONTENT_SECURITY_POLICY)
        .iter()
        .cloned()
        .chain(HeaderValue::from_str(&format!("frame-ancestors {shell_origin}")).ok())
    {
        headers.append(header::CONTENT_SECURITY_POLICY, policy);
    }
    let mut response = Response::new(stream_body(
        upstream.bytes_stream().map_err(std::io::Error::other),
    ));
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    response
}
