use crate::health::temporal::Temporal;
use tulipfarm_workspaces::{self as store, Creation, EntryError, Failure};

use super::EntryRoute;
use super::{
    Body, Client, HeaderValue, HttpConnector, Method, Request, Response, SocketAddr, StatusCode,
    Uri, forward, header, strip_hop_headers,
};
use anyhow::{Context, Result};
use axum::{Json, body::to_bytes, response::IntoResponse};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, net::IpAddr, sync::Arc, time::Duration};
use tulipfarm_github_verifier::Verifier;
use tulipfarm_workspaces::history_sources::{Authority, Decision, GitHubCheck, KnowledgeRenewal};
use uuid::Uuid;

pub(super) const PATH: &str = "/v1/workspaces";
pub(super) const HEADER: &str = "x-workspace-adapter";

pub(super) struct Collection {
    address: SocketAddr,
    key: HeaderValue,
    pub(super) store: Arc<store::Store>,
    pub(super) admission: tulipfarm_admission::Admission,
    pub(super) verifier: Verifier,
    pub(super) temporal: Arc<Temporal>,
    actions: reqwest::Client,
}

fn failure_response(failure: Failure) -> Response {
    let error = failure.to_string();
    let status = match failure {
        Failure::SlugTaken | Failure::Conflict => StatusCode::CONFLICT,
        Failure::Denied(_) => StatusCode::FORBIDDEN,
        Failure::NotFound => StatusCode::NOT_FOUND,
        Failure::Unavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
        Failure::Internal(error) => {
            store::log_failure(&error);
            StatusCode::INTERNAL_SERVER_ERROR
        }
    };
    (status, Json(json!({"error":error}))).into_response()
}

fn entry_error(error: EntryError, route: EntryRoute) -> Response {
    let detail = route == EntryRoute::Detail;
    let membership = route == EntryRoute::Membership;
    use EntryError::*;
    let mut message = error.to_string();
    let status = match error {
        NotFound | MembershipDenied => StatusCode::NOT_FOUND,
        _ if detail => {
            message = "Workspace storage is unavailable. Retry.".into();
            StatusCode::SERVICE_UNAVAILABLE
        }
        Disabled => StatusCode::NOT_FOUND,
        Updating | Temporary => StatusCode::SERVICE_UNAVAILABLE,
        Unavailable if membership => StatusCode::SERVICE_UNAVAILABLE,
        Invalid if membership => StatusCode::BAD_REQUEST,
        _ => {
            message = if membership {
                "governance-operation-failed"
            } else {
                "internal-server-error"
            }
            .into();
            StatusCode::INTERNAL_SERVER_ERROR
        }
    };
    let mut response = (status, Json(json!({"error":message}))).into_response();
    if !detail && matches!(error, Updating | Temporary) {
        response.headers_mut().insert(
            header::RETRY_AFTER,
            HeaderValue::from_static(if matches!(error, Updating) { "5" } else { "1" }),
        );
    }
    response
}

impl Collection {
    pub(super) fn new(address: SocketAddr, policy: &super::Policy) -> Result<Self> {
        let mut key = HeaderValue::from_str(&store::adapter_key()?)?;
        key.set_sensitive(true);
        let store = Arc::new(store::Store::configured()?);
        let verifier = Verifier::configured(store.clone())?;
        let mut env = tulipfarm_config::env_map_with_secret_files(&["BETTER_AUTH_SECRET"])?;
        let secure = url::Url::parse(
            env.get("BETTER_AUTH_URL")
                .map_or("http://localhost:3001", String::as_str),
        )?
        .scheme()
            == "https";
        let origin = policy.web_origin.clone();
        let admission = tulipfarm_admission::Admission::new(
            store.platform_pool(),
            env.get("BETTER_AUTH_SECRET")
                .context("Missing auth secret")?
                .as_bytes()
                .to_vec(),
            origin.clone(),
            policy.requests_per_minute(),
        )
        .secure_cookies(secure);
        Ok(Self {
            address,
            key,
            store,
            admission,
            verifier,
            temporal: Arc::new(Temporal::new(&mut env)),
            actions: reqwest::Client::builder()
                .default_headers([(header::ORIGIN, origin)].into_iter().collect())
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(15))
                .build()?,
        })
    }

    pub(super) async fn handle(
        &self,
        client: Client<HttpConnector, Body>,
        mut request: Request,
        ip: IpAddr,
        cx: Option<&opentelemetry::Context>,
        entry: Option<EntryRoute>,
    ) -> Response {
        let create = request.method() == Method::POST;
        strip_hop_headers(request.headers_mut());
        request.headers_mut().remove(header::ACCEPT_ENCODING);
        request.headers_mut().insert(HEADER, self.key.clone());
        if entry.is_none() {
            *request.uri_mut() = Uri::from_static("/v1/internal/workspace-policy");
        }
        let policy = match forward(client, self.address, request, ip, cx).await {
            Ok(r) if r.status() == StatusCode::OK => r,
            Ok(r) => return r,
            Err(code) => return code.into_response(),
        };
        let (mut parts, body) = policy.into_parts();
        let result = self.execute(create, body, entry).await;
        let mut response = result.unwrap_or_else(failure_response);
        parts.headers.remove(header::CONTENT_LENGTH);
        parts.headers.remove(header::CONTENT_TYPE);
        response.headers_mut().extend(parts.headers);
        response
    }

    async fn execute(
        &self,
        create: bool,
        body: Body,
        entry: Option<EntryRoute>,
    ) -> Result<Response, Failure> {
        let bytes = to_bytes(body, 256 * 1024)
            .await
            .context("Workspace policy response")?;
        let policy: Value = serde_json::from_slice(&bytes).context("Workspace policy")?;
        let user = policy["user"].as_str().context("Missing principal")?;
        if let Some(route) = entry {
            let result = match route {
                EntryRoute::Membership => {
                    let id = serde_json::from_value(policy["workspaceId"].clone())
                        .context("Missing workspace ID")?;
                    self.store
                        .own_membership(user, id)
                        .await
                        .map(|value| Json(value).into_response())
                }
                EntryRoute::LastUsed => {
                    let slug = policy["slug"].as_str().context("Missing slug")?;
                    self.store
                        .remember_last_workspace(user, slug)
                        .await
                        .map(|()| StatusCode::NO_CONTENT.into_response())
                }
                EntryRoute::Detail => {
                    let slug = policy["slug"].as_str().context("Missing slug")?;
                    self.store
                        .get_workspace(user, slug)
                        .await
                        .map(|value| Json(value).into_response())
                }
            };
            return Ok(result.unwrap_or_else(|error| entry_error(error, route)));
        }
        if !create {
            return Ok(Json(self.store.list(user).await?).into_response());
        }
        let creation = Creation::deserialize(&policy).context("Workspace creation policy")?;
        let workspace = self
            .store
            .create(user, creation, |command| self.action(command))
            .await?;
        let status = if workspace["status"] == "ready" {
            StatusCode::OK
        } else {
            StatusCode::ACCEPTED
        };
        Ok((status, Json(workspace)).into_response())
    }

    async fn action(&self, command: Value) -> Result<Value, Failure> {
        let response = self
            .actions
            .post(format!(
                "http://{}/v1/internal/workspace-action",
                self.address
            ))
            .header(HEADER, self.key.clone())
            .json(&command)
            .send()
            .await
            .context("Workspace adapter unavailable")?;
        let status = response.status();
        let data = response
            .json::<Value>()
            .await
            .context("Invalid workspace action")?;
        if matches!(status.as_u16(), 403 | 503)
            && let Some(message) = data["error"].as_str()
        {
            return Err(if status == StatusCode::FORBIDDEN {
                Failure::Denied(message.into())
            } else {
                Failure::Unavailable(message.into())
            });
        }
        if status != StatusCode::OK || (command["action"] != "slug" && data["ok"] != true) {
            return Err(anyhow::anyhow!("Workspace action failed").into());
        }
        Ok(data)
    }
}

#[derive(Deserialize)]
struct RenewedAccess {
    unavailable: HashSet<Uuid>,
}

impl Authority for Collection {
    async fn check(&self, request: &GitHubCheck) -> Decision {
        self.verifier.check(request).await
    }

    async fn renew(&self, request: &KnowledgeRenewal) -> Option<HashSet<Uuid>> {
        let renewed = async {
            self.actions
                .post(format!(
                    "http://{}/v1/internal/knowledge-access",
                    self.address
                ))
                .header(HEADER, self.key.clone())
                .json(request)
                .send()
                .await?
                .error_for_status()?
                .json::<RenewedAccess>()
                .await
        }
        .await;
        match renewed {
            Ok(renewed) => Some(renewed.unavailable),
            Err(error) => {
                tracing::warn!(status = ?error.status(), timeout = error.is_timeout(), "knowledge access renewal failed");
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn workspace_errors_preserve_the_public_contract() -> Result<()> {
        for (error, status, message) in [
            (
                Failure::SlugTaken,
                409,
                "This workspace URL is already taken.",
            ),
            (
                Failure::Internal(anyhow::anyhow!("private cause")),
                500,
                "internal-server-error",
            ),
            (Failure::Denied("denied".into()), 403, "denied"),
        ] {
            let response = failure_response(error);
            assert_eq!(response.status(), status);
            let bytes = to_bytes(response.into_body(), 1024).await?;
            assert_eq!(
                serde_json::from_slice::<Value>(&bytes)?,
                json!({"error":message})
            );
        }
        Ok(())
    }
}
