//! Axum router assembly for `tulipfarm-api`.

use crate::access_tokens;
use crate::actors;
use crate::agent_authoring;
use crate::agent_evals;
use crate::agent_lessons;
use crate::agent_plans;
use crate::agent_tasks;
use crate::agents;
use crate::apps_and_pages;
use crate::atlassian_integration;
use crate::auth_and_ops;
use crate::authoring_drafts;
use crate::bud_and_activity;
use crate::code_sessions_and_browser;
use crate::config::ApiConfig;
use crate::conversations;
use crate::events::ConversationEventHub;
use crate::files;
use crate::github_integration;
use crate::governance;
use crate::health;
use crate::integrations_and_google;
use crate::knowledge;
use crate::knowledge_integrations;
use crate::model_plans;
use crate::onboarding;
use crate::personal_memory;
use crate::projects;
use crate::public_api;
use crate::row_work;
use crate::secrets;
use crate::security::{RateLimiter, SecurityConfig, security_middleware};
use crate::skill_imports;
use crate::skills;
use crate::slack_integration;
use crate::social_integration;
use crate::soul_and_subscriptions;
use crate::tables_mutations;
use crate::tables_proposals;
use crate::tables_query;
use crate::tables_read;
use crate::temporal::TemporalDispatcher;
use crate::turnstile::TurnstileVerifier;
use crate::viewer;
use crate::workflows;
use crate::workspace_mcp;
use crate::workspace_members;
use crate::workspace_settings;
use crate::workspaces;
use axum::Json;
use axum::Router;
use axum::extract::Request as AxumRequest;
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use deadpool_postgres::Pool;
use futures_util::FutureExt;
use serde_json::json;
use std::panic::AssertUnwindSafe;
use std::sync::Arc;
use std::time::Duration;
use tulipfarm_config::FeatureFlagEvaluator;
use tulipfarm_keyring::Keyring;
use tulipfarm_workspace_storage::WorkspaceRuntime;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<ApiConfig>,
    pub pool: Option<Pool>,
    pub workspace_runtime: Option<Arc<WorkspaceRuntime>>,
    pub email_delivery_keys: Option<Arc<Keyring>>,
    pub keep: Option<Arc<tulipfarm_keep::KeepClient>>,
    pub browser_host: Option<Arc<tulipfarm_browser::BrowserHostClient>>,
    pub object_store: Option<Arc<tulipfarm_object_storage::ObjectStore>>,
    pub file_transfers: Arc<tokio::sync::Semaphore>,
    pub feature_flags: Arc<FeatureFlagEvaluator>,
    pub turnstile: TurnstileVerifier,
    pub temporal: Arc<dyn TemporalDispatcher>,
    pub http_client: reqwest::Client,
    pub events: ConversationEventHub,
    pub dev_links: Arc<tokio::sync::RwLock<std::collections::HashMap<String, String>>>,
    pub hosted: Arc<crate::hosted::HostedExtensionConfig>,
}

pub fn build_app(state: AppState) -> Router {
    let sec_cfg = Arc::new(SecurityConfig {
        web_origin: state.config.web_origin.clone(),
        proxy_mode: state.config.proxy_mode,
        rate_limit_per_minute: state.config.rate_limit_per_minute,
    });
    let limiter = RateLimiter::new(Duration::from_secs(60));

    Router::new()
        .route("/", get(health::root_info))
        .route("/health/live", get(health::liveness))
        .route("/health", get(health::health))
        .route("/v1/health/live", get(health::liveness))
        .route("/v1/health", get(health::health))
        // Wave 2a: Viewer, account & feature flags
        .route(
            "/v1/viewer",
            get(viewer::viewer_handler)
                .head(viewer::viewer_handler)
                .options(viewer::viewer_handler),
        )
        .route("/v1/user/visit", post(viewer::user_visit_handler))
        .route(
            "/v1/account/sign-in-methods",
            get(viewer::account_sign_in_methods_handler),
        )
        .route("/v1/feature-flags", get(viewer::feature_flags_handler))
        // Wave 2a: Workspaces lifecycle & discovery
        .route(
            "/v1/workspaces",
            get(workspaces::list_workspaces_handler).post(workspaces::create_workspace_handler),
        )
        .route(
            "/v1/workspace-setups/{id}",
            get(workspaces::get_workspace_setup_handler),
        )
        .route(
            "/v1/workspaces/{slug}/last-used",
            put(workspaces::remember_last_workspace_handler),
        )
        .route(
            "/v1/workspaces/{slug}",
            get(workspaces::get_workspace_handler),
        )
        // Wave 2a: External access & personal access tokens
        .route(
            "/v1/workspaces/{workspaceId}/external-access",
            get(access_tokens::get_external_access_handler)
                .put(access_tokens::set_external_access_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/access-tokens",
            get(access_tokens::list_access_tokens_handler)
                .post(access_tokens::create_access_token_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/access-tokens/{tokenId}",
            delete(access_tokens::revoke_access_token_handler),
        )
        // Wave 2a: Workspace settings, action-review & command recovery
        .route(
            "/v1/workspaces/{workspaceId}/settings",
            get(workspace_settings::get_workspace_settings_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/settings/name",
            put(workspace_settings::rename_workspace_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/settings/icon",
            put(workspace_settings::set_workspace_icon_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/settings/delete",
            post(workspace_settings::delete_workspace_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/settings/action-review",
            get(workspace_settings::get_action_review_handler)
                .put(workspace_settings::save_action_review_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/settings/action-review/preview",
            post(workspace_settings::preview_action_review_handler),
        )
        .route(
            "/v1/workspace-settings/{workspaceId}/commands/{requestId}",
            get(workspace_settings::get_settings_command_handler),
        )
        .route(
            "/v1/workspace-settings/{workspaceId}/model-availability/commands/{requestId}",
            get(workspace_settings::get_model_availability_command_handler),
        )
        // Wave 2b-1: Actors & workspace members / external identities
        .route(
            "/v1/workspaces/{workspaceId}/actors",
            get(actors::get_workspace_actors_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-members",
            get(workspace_members::get_workspace_members_state_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-members/identities/search",
            get(workspace_members::search_workspace_member_identities_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-members/{memberId}/identities",
            get(workspace_members::get_workspace_member_identities_handler)
                .post(workspace_members::add_workspace_member_identity_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-members/{memberId}/identities/{identityId}",
            patch(workspace_members::update_workspace_member_identity_handler)
                .delete(workspace_members::remove_workspace_member_identity_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-members/{memberId}/profile-sync/retry",
            post(workspace_members::retry_workspace_member_profile_handler),
        )
        .route(
            "/v1/workspaces/{workspaceId}/workspace-members/{memberId}/photos/{digest}",
            get(workspace_members::get_workspace_member_photo_handler),
        )
        // Wave 2b-2: Governance & invitations (26 routes)
        .merge(governance::router(state.clone()))
        // Wave 2c-1: Tables read, catalog, schema history, row reads, history & reverse links (8 routes)
        .merge(tables_read::router(state.clone()))
        // Wave 2c-2: Tables query, capabilities, references & idempotent row mutations (7 routes)
        .merge(tables_query::router(state.clone()))
        .merge(tables_mutations::router(state.clone()))
        // Wave 2c-3: Tables proposals, decisions, controls, archive/restore & schema revert (13 routes)
        .merge(tables_proposals::router(state.clone()))
        // Wave 2d-1: Workspace secrets & secret requests (18 routes)
        .merge(secrets::router(state.clone()))
        // Wave 2d-2a: Personal memory (10 routes)
        .merge(personal_memory::router(state.clone()))
        // Wave 2d-2b: Files (24 routes)
        .merge(files::router())
        // Wave 2d-3: Core Knowledge & Default Knowledge (15 routes)
        .merge(knowledge::router())
        // Wave 2e-1: Workspace Skills (9) + Agent Lessons (5) + Agent Evals (10)
        .merge(skills::router())
        .merge(agent_lessons::router())
        .merge(agent_evals::router())
        // Wave 2e-2: Agent Plans (6) + Authoring Drafts (2) + Skill Imports (12) + Agent Tasks (16)
        .merge(agent_plans::router())
        .merge(authoring_drafts::router())
        .merge(skill_imports::router())
        .merge(agent_tasks::router())
        // Wave 2e-3: Agents (38) + Agent Authoring Assistance (2) + Workflows (41)
        .merge(agents::router())
        .merge(agent_authoring::router())
        .merge(workflows::router())
        // Wave 2f-1: Conversations (28) + Projects (11) + Bud/Follow-ups/Recommendations/Usage/Credits/Coding/Layouts (12)
        .merge(conversations::router())
        .merge(projects::router())
        .merge(bud_and_activity::router())
        // Wave 2f-2: Row Work/Tasks/Inbox (26) + Onboarding (4) + Soul Explorer (3) + Subscriptions (4)
        .merge(row_work::router())
        .merge(onboarding::router())
        .merge(soul_and_subscriptions::router())
        // Wave 2g-1: Apps/Pages/App-Data (36) + Public API/Guide/MCP (24) + Auth/Catalog/API Calls/Exec Files/Query Translations/System Packages (19)
        .merge(apps_and_pages::router())
        .merge(public_api::router())
        .merge(auth_and_ops::router())
        // Wave 2g-2: Workspace MCP (25) + Code Sessions/Browser Live/Browser Logins (24) + Model Plans (25)
        .merge(workspace_mcp::router())
        .merge(code_sessions_and_browser::router())
        .merge(model_plans::router())
        // Wave 2g-3: Integrations & Google (37) + GitHub (28) + Atlassian (17)
        .merge(integrations_and_google::router())
        .merge(github_integration::router())
        .merge(atlassian_integration::router())
        // Wave 2g-4: Slack & Slack Actions (28) + Social (21) + Knowledge Connectors (42)
        .merge(slack_integration::router())
        .merge(social_integration::router())
        .merge(knowledge_integrations::router())
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(json!({ "error": "not-found" }))) })
        .route_layer(middleware::from_fn(http_telemetry_middleware))
        .layer(middleware::from_fn(catch_panic_middleware))
        .layer(middleware::from_fn_with_state(
            (sec_cfg, limiter),
            security_middleware,
        ))
        .with_state(state)
}

pub(crate) async fn http_telemetry_middleware(req: AxumRequest, next: Next) -> Response {
    let method = req.method().as_str().to_owned();
    let route = req
        .extensions()
        .get::<axum::extract::MatchedPath>()
        .map(|p| p.as_str().to_owned())
        .unwrap_or_else(|| "unmatched".to_owned());
    let start = std::time::Instant::now();
    let resp = next.run(req).await;
    let status = resp.status().as_u16();
    let duration_secs = start.elapsed().as_secs_f64();
    let error_code = if status >= 500 {
        Some("http-5xx")
    } else if status >= 400 {
        Some("http-4xx")
    } else {
        None
    };
    if let Some(telemetry) = tulipfarm_telemetry::CloudTelemetry::global() {
        telemetry.record_http_request(&method, &route, status, duration_secs, error_code);
    } else {
        let is_health = route.starts_with("/v1/health") || route.starts_with("/health");
        if status >= 500 {
            tracing::error!(
                http.request.method = %method,
                http.route = %route,
                http.response.status_code = status,
                duration_ms = (duration_secs * 1000.0 * 100.0).round() / 100.0,
                "http.request_completed"
            );
        } else if status >= 400 && !is_health {
            tracing::warn!(
                http.request.method = %method,
                http.route = %route,
                http.response.status_code = status,
                duration_ms = (duration_secs * 1000.0 * 100.0).round() / 100.0,
                "http.request_completed"
            );
        }
    }
    resp
}

pub(crate) async fn catch_panic_middleware(req: AxumRequest, next: Next) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_owned();
    match AssertUnwindSafe(next.run(req)).catch_unwind().await {
        Ok(resp) => resp,
        Err(payload) => {
            let msg = if let Some(s) = payload.downcast_ref::<&str>() {
                *s
            } else if let Some(s) = payload.downcast_ref::<String>() {
                s.as_str()
            } else {
                "unknown panic payload"
            };
            tracing::error!(
                method = %method,
                path = %path,
                panic = %msg,
                "handler panicked"
            );
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({
                    "error": "internal-error",
                    "message": "Internal server error"
                })),
            )
                .into_response()
        }
    }
}

/// The `jobs` role router: health and root endpoints only, without request routes.
pub fn build_jobs_app(state: AppState) -> Router {
    Router::new()
        .route("/", get(health::root_info))
        .route("/health/live", get(health::liveness))
        .route("/health", get(health::health))
        .route("/v1/health/live", get(health::liveness))
        .route("/v1/health", get(health::health))
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(json!({ "error": "not-found" }))) })
        .layer(middleware::from_fn(catch_panic_middleware))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ProxyMode;
    use crate::temporal::DisabledTemporalDispatcher;
    use axum::body::Body;
    use axum::http::{HeaderValue, Method, Request};
    use http_body_util::BodyExt as _;
    use tower::ServiceExt as _;

    fn test_state() -> AppState {
        AppState {
            config: Arc::new(ApiConfig {
                host: "127.0.0.1".into(),
                port: 3001,
                node_env: "test".into(),
                database_url: "postgres://localhost/test".into(),
                better_auth_secret: "test-secret-at-least-32-characters-long".into(),
                web_origin: "http://localhost:5173".into(),
                website_origin: "http://localhost:5100".into(),
                google_enabled: false,
                accept_unverified_email: false,
                turnstile_site_key: None,
                turnstile_secret_key: None,
                temporal_address: None,
                temporal_namespace: "default".into(),
                temporal_api_key: None,
                temporal_tls: false,
                temporal_task_queue: "tulipfarm".into(),
                temporal_storage_task_queue: "tulipfarm-storage-v1".into(),
                proxy_mode: ProxyMode::Direct,
                rate_limit_per_minute: 300,
                temporal_ui_url: None,
                version: "0.1.0-test".into(),
                commit: "abc1234".into(),
            }),
            pool: None,
            workspace_runtime: None,
            email_delivery_keys: None,
            keep: None,
            browser_host: None,
            object_store: None,
            file_transfers: Arc::new(tokio::sync::Semaphore::new(4)),
            feature_flags: Arc::new(FeatureFlagEvaluator::from_env_map(
                std::collections::HashMap::new(),
            )),
            turnstile: TurnstileVerifier::disabled(),
            temporal: Arc::new(DisabledTemporalDispatcher),
            http_client: reqwest::Client::new(),
            events: ConversationEventHub::new(),
            dev_links: Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
            hosted: Arc::new(crate::hosted::HostedExtensionConfig::default()),
        }
    }

    #[tokio::test]
    async fn liveness_returns_ok_and_security_headers() {
        let app = build_app(test_state());
        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/v1/health/live")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers().get("x-frame-options").unwrap(), "DENY");
        assert_eq!(
            resp.headers().get("referrer-policy").unwrap(),
            "no-referrer"
        );
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["status"], "ok");
        assert_eq!(json["commit"], "abc1234");
    }

    #[tokio::test]
    async fn health_returns_503_when_db_unconfigured() {
        struct HealthyTemporal;
        impl TemporalDispatcher for HealthyTemporal {
            fn dispatch_workspace_init(
                &self,
                _workspace_id: String,
            ) -> crate::temporal::BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn describe_namespace(&self) -> crate::temporal::BoxFuture<'_, Result<(), String>> {
                Box::pin(async { Ok(()) })
            }
            fn execute_workflow_json(
                &self,
                workflow_type: String,
                _workflow_id: String,
                _task_queue: String,
                _execution_timeout: std::time::Duration,
                _call_timeout: std::time::Duration,
            ) -> crate::temporal::BoxFuture<'_, Result<serde_json::Value, String>> {
                Box::pin(async move {
                    match workflow_type.as_str() {
                        "healthCheck" => Ok(serde_json::json!("ok")),
                        "storageHealthCheck" => Ok(serde_json::json!("isolated-v1")),
                        other => Err(format!("unexpected workflow {other}")),
                    }
                })
            }
        }

        let mut state = test_state();
        state.temporal = Arc::new(HealthyTemporal);
        let app = build_app(state);
        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/v1/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers().get("cache-control").unwrap(), "no-store");
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["status"], "degraded");
        assert_eq!(body["services"]["api"]["status"], "ok");
        assert_eq!(body["services"]["postgres"]["status"], "unavailable");
        assert_eq!(body["services"]["temporal"]["status"], "ok");
        assert_eq!(body["services"]["workers"]["status"], "ok");
    }

    #[tokio::test]
    async fn cors_allows_configured_web_origin_and_blocks_others() {
        let app = build_app(test_state());
        let ok_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::OPTIONS)
                    .uri("/v1/health/live")
                    .header("origin", HeaderValue::from_static("http://localhost:5173"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok_resp.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            ok_resp
                .headers()
                .get("access-control-allow-origin")
                .unwrap(),
            "http://localhost:5173"
        );

        let blocked_resp = app
            .oneshot(
                Request::builder()
                    .method(Method::OPTIONS)
                    .uri("/v1/health/live")
                    .header("origin", HeaderValue::from_static("https://evil.example"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(
            blocked_resp
                .headers()
                .get("access-control-allow-origin")
                .is_none()
        );
    }

    #[tokio::test]
    async fn viewer_returns_unauthenticated_payload_and_checks_origins() {
        let app = build_app(test_state());

        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/viewer")
                    .header("origin", HeaderValue::from_static("http://localhost:5100"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers().get("cache-control").unwrap(), "no-store");
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["authenticated"], false);
        assert!(json["user"].is_null());
        assert_eq!(json["appUrl"], "http://localhost:5173/");

        let bad_origin = app
            .oneshot(
                Request::builder()
                    .uri("/v1/viewer")
                    .header("origin", HeaderValue::from_static("https://evil.example"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_origin.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn user_visit_rejects_untrusted_origin() {
        let app = build_app(test_state());
        let resp = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/v1/user/visit")
                    .header("origin", HeaderValue::from_static("https://evil.example"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn account_sign_in_methods_rejects_unexpected_query_params() {
        let app = build_app(test_state());
        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/v1/account/sign-in-methods?extra=1")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn workspaces_returns_503_when_storage_unconfigured() {
        let app = build_app(test_state());
        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/v1/workspaces")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn wave2b_actors_and_workspace_members_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let member = "00000000-0000-4000-8000-000000000002";
        let identity = "00000000-0000-4000-8000-000000000003";

        // Actors and workspace-members endpoints return 503 when DB is unconfigured (mounted, not 404)
        for (method, uri) in [
            (Method::GET, format!("/v1/workspaces/{ws}/actors")),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-members"),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-members/identities/search?q=alice"),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-members/{member}/identities"),
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workspace-members/{member}/identities"),
            ),
            (
                Method::PATCH,
                format!("/v1/workspaces/{ws}/workspace-members/{member}/identities/{identity}"),
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/workspace-members/{member}/identities/{identity}"),
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workspace-members/{member}/profile-sync/retry"),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-members/{member}/photos/abc123"),
            ),
        ] {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            if matches!(method, Method::POST | Method::PATCH | Method::DELETE) {
                req = req.header("origin", "http://localhost:5173");
            }
            let resp = build_app(test_state())
                .oneshot(req.body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::SERVICE_UNAVAILABLE,
                "route {method} {uri} should be mounted and reach auth/db check"
            );
        }
    }

    #[tokio::test]
    async fn wave2b_governance_and_invitation_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let mem = "00000000-0000-4000-8000-000000000002";
        let team = "00000000-0000-4000-8000-000000000003";
        let table = "00000000-0000-4000-8000-000000000004";
        let inv = "00000000-0000-4000-8000-000000000005";

        // All 26 governance & invitation routes should be mounted (not 404).
        let routes = [
            (Method::GET, format!("/v1/workspaces/{ws}/governance")),
            (Method::GET, format!("/v1/workspaces/{ws}/governance/me")),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/governance/directory"),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/governance/members/{mem}/role"),
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/governance/members/{mem}"),
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/governance/leave"),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/governance/teams/{team}"),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/governance/teams/{team}/name"),
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/governance/teams/{team}"),
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/governance/teams/{team}/leave"),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/governance/teams/{team}/members/{mem}/role"),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/governance/teams/{team}/members/{mem}"),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/governance/grants"),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/governance/policies"),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/governance/members/{mem}/access"),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/governance/person-grants"),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/governance/person-grants"),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/governance/tables/{table}/owner"),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/governance/invitations"),
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/governance/invitations"),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/governance/invitations/{inv}/link"),
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/governance/invitations/{inv}/resend"),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/governance/invitations/{inv}/choices"),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/governance/teams/{team}/invitations/{inv}"),
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/governance/invitations/{inv}/revoke"),
            ),
            (Method::POST, "/v1/invitations/redeem".to_string()),
        ];

        assert_eq!(routes.len(), 26);

        for (method, uri) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            if matches!(method, Method::POST | Method::PUT | Method::DELETE) {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
            }
            let body = if matches!(method, Method::POST | Method::PUT) {
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_ne!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "route {method} {uri} must be mounted"
            );
            assert_ne!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "route {method} {uri} must accept {method}"
            );
        }

        // Mutating governance route must enforce CSRF Origin guard.
        let bad_origin = build_app(test_state())
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/v1/invitations/redeem")
                    .header("origin", "https://evil.example")
                    .header("content-type", "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_origin.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn wave2c1_table_read_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let table = "00000000-0000-4000-8000-000000000002";
        let row = "00000000-0000-4000-8000-000000000003";
        let field = "00000000-0000-4000-8000-000000000004";

        let routes = [
            format!("/v1/workspaces/{ws}/tables"),
            format!("/v1/workspaces/{ws}/tables/{table}"),
            format!("/v1/workspaces/{ws}/tables/{table}/schema-history"),
            format!(
                "/v1/workspaces/{ws}/tables/{table}/rows?revision=0123456789abcdef0123456789abcdef01234567"
            ),
            format!("/v1/workspaces/{ws}/tables/{table}/deleted-rows"),
            format!("/v1/workspaces/{ws}/tables/{table}/rows/{row}/history"),
            format!("/v1/workspaces/{ws}/tables/{table}/rows/{row}/reverse-fields"),
            format!("/v1/workspaces/{ws}/tables/{table}/rows/{row}/reverse/{field}"),
        ];
        assert_eq!(routes.len(), 8);

        for uri in routes {
            let resp = build_app(test_state())
                .oneshot(
                    Request::builder()
                        .method(Method::GET)
                        .uri(&uri)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::SERVICE_UNAVAILABLE,
                "route GET {uri} must be mounted and reach auth/db check"
            );
        }
    }

    #[tokio::test]
    async fn wave2c2_table_query_and_mutation_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let table = "00000000-0000-4000-8000-000000000002";
        let field = "00000000-0000-4000-8000-000000000004";
        let req_id = "00000000-0000-4000-8000-000000000005";

        let routes = [
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tables/{table}/rows/page"),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tables/{table}/query-capabilities"),
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/tables/{table}/query/validate"),
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/tables/{table}/query"),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tables/{table}/query/references?fieldId={field}"),
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/tables/{table}/rows"),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tables/{table}/requests/{req_id}"),
            ),
        ];
        assert_eq!(routes.len(), 7);

        for (method, uri) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if method == Method::POST {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from(
                    r#"{"revision":"0123456789abcdef0123456789abcdef01234567","request":{"rsql":""},"requestId":"00000000-0000-4000-8000-000000000005","mutation":{"kind":"create","revision":"0123456789abcdef0123456789abcdef01234567","values":{}}}"#,
                )
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::SERVICE_UNAVAILABLE,
                "route {method} {uri} must be mounted and reach auth/db check"
            );
        }
    }

    #[tokio::test]
    async fn wave2c3_table_proposal_and_lifecycle_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let chat = "00000000-0000-4000-8000-000000000002";
        let prop = "00000000-0000-4000-8000-000000000003";
        let table = "00000000-0000-4000-8000-000000000004";
        let req_id = "00000000-0000-4000-8000-000000000005";

        let routes = [
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/chats/{chat}/table-proposals"),
                None,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/chats/{chat}/table-proposals/{prop}"),
                Some(r#"{"turnId":"00000000-0000-4000-8000-000000000006","input":{"plans":[]}}"#),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/chats/{chat}/table-proposals/{prop}"),
                None,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/chats/{chat}/table-proposals/{prop}/status"),
                None,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/chats/{chat}/table-proposals/{prop}/outcome"),
                None,
            ),
            (
                Method::GET,
                format!(
                    "/v1/workspaces/{ws}/chats/{chat}/table-proposals/{prop}/tables/{table}/effects"
                ),
                None,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/chats/{chat}/table-proposals/{prop}/decision"),
                Some(
                    r#"{"commandId":"00000000-0000-4000-8000-000000000007","digest":"abc","decision":"approve"}"#,
                ),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/chats/{chat}/table-proposals/{prop}/control"),
                Some(
                    r#"{"commandId":"00000000-0000-4000-8000-000000000008","digest":"abc","operation":"cancel"}"#,
                ),
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/tables/{table}/archive/{req_id}"),
                Some(r#"{"expectedRevision":"0123456789abcdef0123456789abcdef01234567"}"#),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tables/{table}/archive/{req_id}"),
                None,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/tables/{table}/restore/{req_id}"),
                Some(r#"{"expectedRevision":"0123456789abcdef0123456789abcdef01234567"}"#),
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tables/{table}/restore/{req_id}"),
                None,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/tables/{table}/schema-history/{req_id}/revert"),
                Some(r#"{"chatId":"00000000-0000-4000-8000-000000000002"}"#),
            ),
        ];
        assert_eq!(routes.len(), 13);

        for (method, uri, body_opt) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if let Some(b) = body_opt {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from(b)
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::SERVICE_UNAVAILABLE,
                "route {method} {uri} must be mounted and reach auth/db check"
            );
        }
    }

    #[tokio::test]
    async fn wave2d1_secrets_and_requests_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let secret = "00000000-0000-4000-8000-000000000002";
        let task = "00000000-0000-4000-8000-000000000003";
        let req_id = "00000000-0000-4000-8000-000000000004";

        let routes = [
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/secrets/capabilities"),
                false,
            ),
            (Method::GET, format!("/v1/workspaces/{ws}/secrets"), false),
            (Method::POST, format!("/v1/workspaces/{ws}/secrets"), true),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/secrets/{secret}/history"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/secrets/{secret}/replace"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/secrets/{secret}/take-ownership"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/secrets/{secret}/destinations"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/secrets/{secret}/grants"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/secrets/{secret}/expiry"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/secrets/{secret}/names"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/secrets/{secret}/reveals"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/secrets/{secret}/reveals"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/secrets/{secret}/save"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/secrets/{secret}"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/secret-requests"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/secret-requests/{req_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/secret-requests/{req_id}/submit"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/secret-requests/{req_id}/decline"),
                true,
            ),
        ];
        assert_eq!(routes.len(), 18);

        for (method, uri, is_mutating) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if is_mutating {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::SERVICE_UNAVAILABLE,
                "route {method} {uri} must be mounted and reach auth/db check"
            );
            assert_eq!(
                resp.headers()
                    .get("cache-control")
                    .and_then(|v| v.to_str().ok()),
                Some("no-store")
            );
            assert_eq!(
                resp.headers()
                    .get("referrer-policy")
                    .and_then(|v| v.to_str().ok()),
                Some("no-referrer")
            );
        }
    }

    #[tokio::test]
    async fn wave2d2a_personal_memory_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let routes = [
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/personal-memory"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/personal-memory"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/personal-memory"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/personal-memory/undo"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/personal-memory/forget"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/personal-memory/files"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/personal-memory/files/read?path=%2Fprofile.md"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/personal-memory/files"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/personal-memory/files"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/personal-memory/instruct"),
                true,
            ),
        ];
        assert_eq!(routes.len(), 10);
        for (method, uri, has_body) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if has_body {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::SERVICE_UNAVAILABLE,
                "route {method} {uri} must be mounted and reach auth/db check"
            );
        }
    }

    #[tokio::test]
    async fn wave2d2b_files_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let file = "00000000-0000-4000-8000-000000000002";
        let routes = [
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/recent"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/suggestions"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/library"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/usage"),
                false,
            ),
            (Method::GET, format!("/v1/workspaces/{ws}/files"), false),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/summaries?ids={file}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/{file}"),
                false,
            ),
            (
                Method::PATCH,
                format!("/v1/workspaces/{ws}/files/{file}"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/files/{file}/recent-use"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/{file}/details"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/{file}/directory"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/files/{file}/folder"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/files/{file}/content"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/{file}/content"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/{file}/versions"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/{file}/versions/1/content"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/files/{file}/versions/1/restore"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/{file}/sharing"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/files/{file}/sharing"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/files/{file}/move-audience"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/files/{file}/parent"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/files/{file}/deletion"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/files/{file}/delete-forever"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/files/{file}/trash"),
                true,
            ),
        ];
        assert_eq!(routes.len(), 24);
        for (method, uri, has_body) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if has_body {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_ne!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "route {method} {uri} must be mounted"
            );
            assert_ne!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "route {method} {uri} must accept {method}"
            );
        }
    }

    #[tokio::test]
    async fn wave2d3_knowledge_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let doc = "00000000-0000-4000-8000-000000000002";
        let src = "00000000-0000-4000-8000-000000000003";
        let intent = "00000000-0000-4000-8000-000000000004";
        let rev = "00000000-0000-4000-8000-000000000005";
        let routes = [
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/knowledge/search"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/knowledge/search?query=test"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/knowledge/sources/{src}/failures"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/knowledge/settings"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/knowledge/settings"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/knowledge/documents"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/knowledge/documents/{doc}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/knowledge/documents/{doc}"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/knowledge/documents/{doc}/retry"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/knowledge/documents/{doc}/remove"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/knowledge/evidence"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/knowledge/citations/{doc}:0"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/knowledge/documents/{doc}/original?revisionId={rev}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/knowledge/defaults"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/knowledge/defaults/{intent}/manage"),
                true,
            ),
        ];
        assert_eq!(routes.len(), 15);
        for (method, uri, has_body) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if has_body {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_ne!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "route {method} {uri} must be mounted"
            );
            assert_ne!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "route {method} {uri} must accept {method}"
            );
        }
    }

    #[tokio::test]
    async fn wave2e1_skills_lessons_evals_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let skill = "00000000-0000-4000-8000-000000000002";
        let agent = "00000000-0000-4000-8000-000000000003";
        let case_id = "00000000-0000-4000-8000-000000000004";
        let run_id = "00000000-0000-4000-8000-000000000005";
        let routes = [
            // Workspace Skills (9)
            (Method::GET, format!("/v1/workspaces/{ws}/skills"), false),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/skills/{skill}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/skills/{skill}"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/skills/{skill}/sharing"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/skills/{skill}/sharing"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/skills/{skill}/review"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/skills/{skill}/enabled"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/skills/{skill}/lifecycle"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/skills/{skill}/deletion"),
                false,
            ),
            // Agent Lessons (5)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/{agent}/lessons"),
                false,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/agents/{agent}/lessons"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/agents/{agent}/lessons/abcd1234ef56"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/agents/{agent}/lessons/abcd1234ef56"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/agents/{agent}/lessons/suggestions/abcd1234ef56"),
                true,
            ),
            // Agent Evals (10)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/{agent}/evals"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/{agent}/evals/cases"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/agents/{agent}/evals/cases/{case_id}"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/agents/{agent}/evals/cases/{case_id}"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/agents/{agent}/evals/judge"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/{agent}/evals/estimate"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/{agent}/evals/runs"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/{agent}/evals/runs"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/{agent}/evals/runs/{run_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/{agent}/evals/runs/{run_id}/cancel"),
                true,
            ),
        ];
        assert_eq!(routes.len(), 24);
        for (method, uri, has_body) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if has_body {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_ne!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "route {method} {uri} must be mounted"
            );
            assert_ne!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "route {method} {uri} must accept {method}"
            );
        }
    }

    #[tokio::test]
    async fn wave2e2_plans_drafts_imports_tasks_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let chat = "00000000-0000-4000-8000-000000000002";
        let plan = "00000000-0000-4000-8000-000000000003";
        let draft = "00000000-0000-4000-8000-000000000004";
        let skill = "00000000-0000-4000-8000-000000000005";
        let import = "00000000-0000-4000-8000-000000000006";
        let cand = "00000000-0000-4000-8000-000000000007";
        let task = "00000000-0000-4000-8000-000000000008";
        let prop = "00000000-0000-4000-8000-000000000009";
        let att = "00000000-0000-4000-8000-000000000010";
        let rev = "a".repeat(64);
        let routes = [
            // Agent Plans (6)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat}/plans"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-plans/{plan}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agent-plans/{plan}/control"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-plans/{plan}/document/1"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agent-plans/{plan}/document/retry"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agent-plans/{plan}/document/recreate"),
                true,
            ),
            // Authoring Drafts (2)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat}/drafts/{draft}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/conversations/{chat}/drafts/{draft}/decision"),
                true,
            ),
            // Skill Imports (12)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/skills/{skill}/history"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/skills/{skill}/runtime"),
                false,
            ),
            (
                Method::GET,
                format!(
                    "/v1/workspaces/{ws}/skill-imports/{import}/packages/{cand}/file?path=SKILL.md"
                ),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/skills/{skill}/revisions/{rev}/file?path=SKILL.md"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/skills/{skill}/provenance"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/skills/{skill}/updates/{import}"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/skill-imports/{import}/draft"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/skill-imports/{import}"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/skill-imports/{import}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/skill-imports/{import}/selection"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/skill-imports/{import}/cancel"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/skill-imports/{import}/decision"),
                true,
            ),
            // Agent Tasks (16)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-tasks/recent"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/pause"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/proposals"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/proposals"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/proposals/{prop}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/proposals/{prop}/status"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/proposals/{prop}/decision"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/proposals/{prop}/recover"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/proposals/{prop}/execute"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agent-tasks"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/continue"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-tasks"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/history"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/reopen"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-tasks/{task}/attachments/{att}/content"),
                false,
            ),
        ];
        assert_eq!(routes.len(), 36);
        for (method, uri, has_body) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if has_body {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_ne!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "route {method} {uri} must be mounted"
            );
            assert_ne!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "route {method} {uri} must accept {method}"
            );
        }
    }

    #[tokio::test]
    async fn wave2e3_agents_authoring_workflows_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let agent = "00000000-0000-4000-8000-000000000002";
        let cmd = "00000000-0000-4000-8000-000000000003";
        let req_id = "00000000-0000-4000-8000-000000000004";
        let act = "00000000-0000-4000-8000-000000000005";
        let turn = "00000000-0000-4000-8000-000000000006";
        let wf = "00000000-0000-4000-8000-000000000007";
        let table = "00000000-0000-4000-8000-000000000008";
        let integ = "00000000-0000-4000-8000-000000000009";
        let run = "00000000-0000-4000-8000-000000000010";
        let routes = [
            // Agents (38)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/setup-commands/{cmd}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/setup-commands/{cmd}/retry"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/{agent}/linked-workflow"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/{agent}/setup-draft"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/agents/{agent}/setup-draft"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/{agent}/setup"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/recent"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/sharing-candidates"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/model-policy/rules/claude-sonnet"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/model-policy"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/model-policy/availability"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/model-policy/availability"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/model-policy/availability/commands/{req_id}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/model-policy/images"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/model-policy/images"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/model-policy/images/commands/{req_id}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/model-policy/commands/{req_id}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/compaction-policy"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/compaction-policy"),
                true,
            ),
            (Method::GET, format!("/v1/workspaces/{ws}/agents"), false),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/authoring-context"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/commands/{cmd}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/{agent}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/agents/{agent}"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/agents/{agent}"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/{agent}/archive"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/{agent}/restore"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/{agent}/policy"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/agents/{agent}/policy"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/agents/{agent}/enrollment"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/agents/{agent}/data-scope"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/agents/{agent}/activations/{act}"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/{agent}/activations/replace"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/{agent}/activations"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/{agent}/chat"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/agents/{agent}/chat"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agents/{agent}/chat/{turn}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/{agent}/chat/{turn}/retry"),
                true,
            ),
            // Agent Authoring Assistance (2)
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/authoring/improve-instructions"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agents/authoring/test-chat"),
                true,
            ),
            // Workflows (41)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/calendar"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/workflows/{wf}/calendar-follow"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/recent"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/github-repositories"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/using-table/{table}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/sharing-candidates"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/{wf}/grants"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/workflows/{wf}/grants"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/workflows/{wf}/sponsorship"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/provider-integrations/{integ}/grants"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/workflows/provider-integrations/{integ}/grants"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/provider-integrations"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/provider-integrations/test"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/provider-integrations/resources"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/provider-integrations"),
                true,
            ),
            (
                Method::PATCH,
                format!("/v1/workspaces/{ws}/workflows/provider-integrations/{integ}"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/{wf}/provider-status"),
                false,
            ),
            (Method::GET, format!("/v1/workspaces/{ws}/workflows"), false),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/{wf}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/workflows/{wf}"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/activation"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/archive"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/restore"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/row-events/cancel"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/triggers/hook_1/switch"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/runs"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/{wf}/runs"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/{wf}/runs/{run}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/runs/{run}/input"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/runs/{run}/cancel"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/workflows/{wf}/webhook-key"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/webhook-key/revoke-previous"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/{wf}/webhook-deliveries"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/workflows/{wf}/triggers/hook_1/webhook-key"),
                true,
            ),
            (
                Method::POST,
                format!(
                    "/v1/workspaces/{ws}/workflows/{wf}/triggers/hook_1/webhook-key/revoke-previous"
                ),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workflows/{wf}/triggers/hook_1/webhook-deliveries"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/webhook"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/webhook-test"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/triggers/hook_1/webhook"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/triggers/hook_1/webhook-test"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workflows/{wf}/events"),
                true,
            ),
        ];
        assert_eq!(routes.len(), 81);
        for (method, uri, has_body) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if has_body {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_ne!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "route {method} {uri} must be mounted"
            );
            assert_ne!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "route {method} {uri} must accept {method}"
            );
        }
    }

    #[tokio::test]
    async fn wave2f1_conversations_projects_bud_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let chat = "00000000-0000-4000-8000-000000000002";
        let req_id = "00000000-0000-4000-8000-000000000003";
        let resp_id = "00000000-0000-4000-8000-000000000004";
        let comp = "00000000-0000-4000-8000-000000000005";
        let upload = "00000000-0000-4000-8000-000000000006";
        let msg = "00000000-0000-4000-8000-000000000007";
        let turn = "00000000-0000-4000-8000-000000000008";
        let proj = "00000000-0000-4000-8000-000000000009";
        let know = "00000000-0000-4000-8000-000000000010";
        let rev = "00000000-0000-4000-8000-000000000011";
        let fu = "00000000-0000-4000-8000-000000000012";
        let run = "00000000-0000-4000-8000-000000000013";
        let routes = [
            // Conversations (28)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat}/maintenance"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/conversations/{chat}/maintenance"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat}/approvals/{req_id}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/conversations/{chat}/approvals/{req_id}/decision"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat}/compactions/{comp}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat}/requests/{req_id}"),
                false,
            ),
            (
                Method::PUT,
                format!(
                    "/v1/workspaces/{ws}/conversations/{chat}/requests/{req_id}/responses/{resp_id}"
                ),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/{chat}/requests/{req_id}/cancel"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/conversations/{chat}/uploads/{upload}"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat}/uploads/{upload}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/conversations/{chat}/uploads/{upload}/content"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat}/attachments/{upload}/content"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/conversations/{chat}"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/{chat}/move"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/pages"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/{chat}/messages/pages"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/destinations"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/pinned"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/{chat}/file-audience"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat}/events"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat}/messages"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/conversations/{chat}/messages/{msg}"),
                true,
            ),
            (
                Method::PATCH,
                format!("/v1/workspaces/{ws}/conversations/{chat}"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/conversations/{chat}"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/{chat}/turns/{turn}/retry"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/{chat}/turns/{turn}/cancel"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/{chat}/turns/{turn}/subagents/stop"),
                true,
            ),
            // Projects (11)
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/projects/{proj}"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/projects/{proj}"),
                false,
            ),
            (
                Method::PATCH,
                format!("/v1/workspaces/{ws}/projects/{proj}"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/projects/{proj}/members"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/projects/{proj}/knowledge/{know}"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/projects/{proj}/knowledge/{know}/file"),
                true,
            ),
            (
                Method::PATCH,
                format!("/v1/workspaces/{ws}/projects/{proj}/knowledge/{know}"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/projects/{proj}/sources/{rev}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/projects/{proj}/file-audience"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/projects/{proj}/files"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/projects/{proj}/promotions"),
                true,
            ),
            // Bud, Follow-ups, Recommendations, Usage, Credits, Coding Runs, Layouts (12)
            (Method::GET, format!("/v1/workspaces/{ws}/bud"), false),
            (Method::POST, format!("/v1/workspaces/{ws}/bud"), true),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/bud/onboarding"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat}/follow-ups/{fu}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/{chat}/follow-ups/{fu}/cancel"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/recommendations"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/recommendations/events"),
                false,
            ),
            (Method::GET, format!("/v1/workspaces/{ws}/usage"), false),
            (Method::GET, format!("/v1/workspaces/{ws}/credits"), false),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/coding-runs/{run}/decision"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/{chat}/layouts/{msg}/actions"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/{chat}/layouts/{msg}/functions"),
                true,
            ),
        ];
        assert_eq!(routes.len(), 51);
        for (method, uri, has_body) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if has_body {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_ne!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "route {method} {uri} must be mounted"
            );
            assert_ne!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "route {method} {uri} must accept {method}"
            );
        }
    }

    #[tokio::test]
    async fn wave2f2_row_work_onboarding_soul_subscriptions_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let tbl = "00000000-0000-4000-8000-000000000002";
        let row = "00000000-0000-4000-8000-000000000003";
        let item = "00000000-0000-4000-8000-000000000004";
        let att = "00000000-0000-4000-8000-000000000005";
        let rem = "00000000-0000-4000-8000-000000000006";
        let clar = "00000000-0000-4000-8000-000000000007";
        let conn = "00000000-0000-4000-8000-000000000008";
        let routes = [
            // Row Work / Tasks / Inbox (26)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/thread"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/thread/comments"),
                true,
            ),
            (
                Method::PATCH,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/thread/comments/{item}"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/thread/comments/{item}"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/tables/{tbl}/attachments?name=test.txt"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/attachments"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/attachments/{att}/content"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/run-now"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/done"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/done"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/wake"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tasks-table"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tasks/activity"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/reminders"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/reminders"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/reminders/{rem}"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/clarifications"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/tables/{tbl}/rows/{row}/clarifications/{clar}/answer"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tasks/keys"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tasks/TUL-001"),
                false,
            ),
            (Method::GET, format!("/v1/workspaces/{ws}/inbox"), false),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/inbox/{item}/done"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/inbox/slack"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/inbox/slack"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/assignment-limits"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/assignment-limits"),
                true,
            ),
            // Onboarding (4)
            (
                Method::POST,
                "/v1/onboarding/availability".to_string(),
                true,
            ),
            (Method::POST, "/v1/onboarding/drafts".to_string(), true),
            (Method::POST, "/v1/onboarding/resume".to_string(), true),
            (Method::POST, "/v1/onboarding/complete".to_string(), true),
            // Soul Explorer (3)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/soul/snapshot"),
                false,
            ),
            (Method::GET, format!("/v1/workspaces/{ws}/soul/tree"), false),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/soul/file?path=agents/a.json"),
                false,
            ),
            // Subscriptions (4)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/subscriptions"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/subscriptions/{conn}/models"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/subscriptions/{conn}/uses"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/subscriptions/{conn}/grants"),
                true,
            ),
        ];
        assert_eq!(routes.len(), 37);
        for (method, uri, has_body) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if has_body {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_ne!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "route {method} {uri} must be mounted"
            );
            assert_ne!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "route {method} {uri} must accept {method}"
            );
        }
    }

    #[tokio::test]
    async fn wave2g1_apps_public_auth_ops_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let app_id = "00000000-0000-4000-8000-000000000002";
        let build_id = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let op_id = "00000000-0000-4000-8000-000000000003";
        let view_id = "00000000-0000-4000-8000-000000000004";
        let tbl_id = "00000000-0000-4000-8000-000000000005";
        let row_id = "00000000-0000-4000-8000-000000000006";
        let file_id = "00000000-0000-4000-8000-000000000007";
        let agent_id = "00000000-0000-4000-8000-000000000008";
        let task_id = "00000000-0000-4000-8000-000000000009";
        let call_id = "00000000-0000-4000-8000-000000000010";
        let chat_id = "00000000-0000-4000-8000-000000000011";
        let req_id = "00000000-0000-4000-8000-000000000012";
        let inst_id = "00000000-0000-4000-8000-000000000013";

        let routes = [
            // Apps (29)
            (Method::GET, format!("/v1/workspaces/{ws}/apps"), false),
            (Method::POST, format!("/v1/workspaces/{ws}/apps"), true),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/apps/names/my-app"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/apps/{app_id}"),
                false,
            ),
            (
                Method::PATCH,
                format!("/v1/workspaces/{ws}/apps/{app_id}"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/apps/{app_id}"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/chat"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/apps/{app_id}/grants"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/apps/{app_id}/grants/workspace"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/apps/{app_id}/grants/workspace"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/apps/{app_id}/files"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/builds"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/apps/{app_id}/builds/{build_id}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/apps/{app_id}/releases"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/publish"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/rollback"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/apps/{app_id}/operations/{op_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/pause"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/resume"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/disable"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/enable"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/resize"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/apps/{app_id}/name"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/approval-request"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/approval"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/apps/{app_id}/data-views"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/data-views"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/apps/{app_id}/data-views/{view_id}/share"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/apps/{app_id}/data-views/{view_id}/share"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/apps/{app_id}/data-views/{view_id}/approval"),
                true,
            ),
            // App pages (4)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/apps/{app_id}/pages"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/apps/{app_id}/pages/home"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/pages/home/data"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/apps/{app_id}/pages/home/actions/submit"),
                true,
            ),
            // App data views (3)
            (
                Method::POST,
                format!("/v1/app-data/views/{view_id}/list"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/app-data/views/{view_id}/read"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/app-data/views/{view_id}/mutate"),
                true,
            ),
            // Public REST API (16)
            (
                Method::GET,
                format!("/v1/public/workspaces/{ws}/tables"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/public/workspaces/{ws}/tables/{tbl_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/public/workspaces/{ws}/tables/{tbl_id}/rows/query"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/public/workspaces/{ws}/tables/{tbl_id}/rows"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/public/workspaces/{ws}/tables/{tbl_id}/rows"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/public/workspaces/{ws}/tables/{tbl_id}/rows/{row_id}"),
                false,
            ),
            (
                Method::PATCH,
                format!("/v1/public/workspaces/{ws}/tables/{tbl_id}/rows/{row_id}"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/public/workspaces/{ws}/tables/{tbl_id}/rows/{row_id}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/public/workspaces/{ws}/tables/{tbl_id}/requests"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/public/workspaces/{ws}/files"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/public/workspaces/{ws}/files"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/public/workspaces/{ws}/files/{file_id}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/public/workspaces/{ws}/files/{file_id}/content"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/public/workspaces/{ws}/agents"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/public/workspaces/{ws}/agents/{agent_id}/tasks"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/public/workspaces/{ws}/tasks/{task_id}"),
                false,
            ),
            // Public guide (7)
            (Method::GET, "/v1/public/guide/options".to_string(), false),
            (Method::POST, "/v1/public/guide/session".to_string(), true),
            (Method::POST, "/v1/public/guide/messages".to_string(), true),
            (Method::POST, "/v1/public/guide/website".to_string(), true),
            (
                Method::POST,
                "/v1/public/guide/onboarding".to_string(),
                true,
            ),
            (Method::POST, "/v1/public/guide/signup".to_string(), true),
            (Method::GET, "/v1/public/guide/google".to_string(), false),
            // Public MCP (2 checked: POST & DELETE)
            (Method::POST, "/v1/mcp".to_string(), true),
            (Method::DELETE, "/v1/mcp".to_string(), false),
            // Auth options/wildcard (2 checked; dev endpoints intentionally 404 when TULIPFARM_DEV_AUTH unset)
            (Method::GET, "/v1/auth/options".to_string(), false),
            (Method::GET, "/v1/auth/get-session".to_string(), false),
            // Model catalog (1)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/model-catalog"),
                false,
            ),
            // API calls (3)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-tasks/{task_id}/api-calls"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/api-calls/{call_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/api-calls/{call_id}/decision"),
                true,
            ),
            // Execution files (2)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat_id}/execution/files"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat_id}/execution/files/content"),
                false,
            ),
            // Table query translations (2)
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/tables/{tbl_id}/query/translate"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/tables/{tbl_id}/query/translations/{req_id}"),
                false,
            ),
            // System packages (7)
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/system-packages/validate"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/system-package-installations"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/system-package-installations"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/system-package-installations/{inst_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/system-package-installations/{inst_id}/resume"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/system-package-installations/{inst_id}/approve"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/system-package-installations/{inst_id}/review"),
                true,
            ),
        ];
        assert_eq!(routes.len(), 79);
        for (method, uri, has_body) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if has_body {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_ne!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "route {method} {uri} must be mounted"
            );
            assert_ne!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "route {method} {uri} must accept {method}"
            );
        }
    }

    #[tokio::test]
    async fn wave2g2_mcp_code_browser_plans_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let int_id = "00000000-0000-4000-8000-000000000002";
        let orig_id = "00000000-0000-4000-8000-000000000003";
        let agent_id = "00000000-0000-4000-8000-000000000004";
        let act_id = "00000000-0000-4000-8000-000000000005";
        let chat_id = "00000000-0000-4000-8000-000000000006";
        let sess_id = "00000000-0000-4000-8000-000000000007";
        let req_id = "00000000-0000-4000-8000-000000000008";
        let task_id = "00000000-0000-4000-8000-000000000009";
        let login_id = "00000000-0000-4000-8000-000000000010";
        let att_id = "00000000-0000-4000-8000-000000000011";
        let conn_id = "00000000-0000-4000-8000-000000000012";

        let routes = [
            // Workspace MCP (25)
            (
                Method::GET,
                "/.well-known/mcp-client.json".to_string(),
                false,
            ),
            (
                Method::GET,
                "/v1/workspace-mcp/oauth/callback".to_string(),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-mcp/capabilities"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-mcp/catalog"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-mcp/integrations"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workspace-mcp/integrations"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-mcp/integrations/{int_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workspace-mcp/integrations/{int_id}/setup"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workspace-mcp/integrations/{int_id}/discover"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/workspace-mcp/integrations/{int_id}/tools"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workspace-mcp/integrations/{int_id}/descriptor"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/workspace-mcp/integrations/{int_id}/grants"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workspace-mcp/integrations/{int_id}/lifecycle"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-mcp/selections/chat/{orig_id}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/workspace-mcp/selections/chat/{orig_id}"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workspace-mcp/selections/chat/{orig_id}/reserve"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-mcp/agent-permission-choices"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-mcp/agents/{agent_id}/permissions"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/workspace-mcp/agents/{agent_id}/permissions"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-mcp/actions"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/workspace-mcp/actions/{act_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workspace-mcp/actions/{act_id}/decision"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workspace-mcp/actions/{act_id}/cancel"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workspace-mcp/actions/{act_id}/reconciliation"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/workspace-mcp/oauth/complete"),
                true,
            ),
            // Code sessions (14)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/code-mode/availability"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/code-mode/repositories"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/members/me/code-settings"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/members/me/code-settings"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/chats/{chat_id}/turn-mode"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/chats/{chat_id}/turn-mode"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/code-sessions/open-requests"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/code-sessions"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/code-sessions"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/code-sessions/{sess_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/code-sessions/{sess_id}/stop"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/code-sessions/{sess_id}/requests/{req_id}/answer"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/code-sessions/{sess_id}/terminal"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/code-sessions/{sess_id}/terminal/stream"),
                false,
            ),
            // Browser live (4)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/conversations/{chat_id}/browser/live"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/{chat_id}/browser/input"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/agent-tasks/{task_id}/browser/live"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/agent-tasks/{task_id}/browser/input"),
                true,
            ),
            // Browser logins (6)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/browser-logins"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/conversations/{chat_id}/browser/logins"),
                true,
            ),
            (
                Method::PATCH,
                format!("/v1/workspaces/{ws}/browser-logins/{login_id}"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/browser-logins/{login_id}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/browser-logins/{login_id}/grants"),
                true,
            ),
            (
                Method::POST,
                format!(
                    "/v1/workspaces/{ws}/conversations/{chat_id}/browser/logins/{login_id}/load"
                ),
                true,
            ),
            // Claude plan (8)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/claude/connection"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/claude/connection/token"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/claude/connection/begin"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/claude/connection/complete"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/claude/connection/github-account"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/claude/connection/device"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/claude/connection/attempts/{att_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/claude/connection/{conn_id}/disconnect"),
                true,
            ),
            // Copilot plan (8)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/copilot/connection"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/copilot/connection/token"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/copilot/connection/begin"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/copilot/connection/complete"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/copilot/connection/github-account"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/copilot/connection/device"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/copilot/connection/attempts/{att_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/copilot/connection/{conn_id}/disconnect"),
                true,
            ),
            // ChatGPT plan (6)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/chatgpt/connection"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/chatgpt/connection/attempts/{att_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/chatgpt/connection/begin"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/chatgpt/connection/complete"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/chatgpt/connection/{conn_id}/welcome"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/chatgpt/connection/{conn_id}/disconnect"),
                true,
            ),
            // BYOK plans (3)
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/byok-plans/openai/connect"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/byok-plans/openai/refresh"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/byok-plans/openai/connections/{conn_id}"),
                false,
            ),
        ];
        assert_eq!(routes.len(), 74);
        for (method, uri, has_body) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if has_body {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_ne!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "route {method} {uri} must be mounted"
            );
            assert_ne!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "route {method} {uri} must accept {method}"
            );
        }
    }

    #[tokio::test]
    async fn wave2g3_integrations_google_github_atlassian_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let team_id = "00000000-0000-4000-8000-000000000002";
        let int_id = "00000000-0000-4000-8000-000000000003";
        let prop_id = "00000000-0000-4000-8000-000000000004";
        let file_id = "00000000-0000-4000-8000-000000000005";
        let chat_id = "00000000-0000-4000-8000-000000000006";
        let dl_id = "00000000-0000-4000-8000-000000000007";
        let acct_id = "00000000-0000-4000-8000-000000000008";
        let batch_id = "00000000-0000-4000-8000-000000000009";
        let task_id = "00000000-0000-4000-8000-000000000010";
        let src_id = "00000000-0000-4000-8000-000000000011";

        let routes = [
            // Integrations (13)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/integrations/collaborators"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/integrations/creation-context"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/integrations/creation-grants/{team_id}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/integrations/creation-grants"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/integrations"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/integrations"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/integrations/{int_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/integrations/{int_id}/rotate"),
                true,
            ),
            (
                Method::PATCH,
                format!("/v1/workspaces/{ws}/integrations/{int_id}"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/integrations/{int_id}/grants"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/integrations/{int_id}/owner"),
                true,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/integrations/{int_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/integrations/read-issue"),
                true,
            ),
            // Google Workspace (9)
            (
                Method::GET,
                "/v1/google-workspace/availability".to_string(),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/google-workspace"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/google-workspace/accounts"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/google-workspace/begin"),
                true,
            ),
            (
                Method::GET,
                "/v1/google-workspace/callback".to_string(),
                false,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/google-workspace"),
                false,
            ),
            (
                Method::DELETE,
                format!("/v1/workspaces/{ws}/google-workspace/accounts/{int_id}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/google-workspace/accounts/{int_id}/grants"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/google-workspace/accounts/{int_id}/grants"),
                true,
            ),
            // Google Operations (10)
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/google-workspace/operations/files/list"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/google-workspace/operations/files/metadata"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/google-workspace/operations/files/content"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/google-workspace/operations/catalog"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/google-workspace/operations/read"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/google-workspace/operations/proposals"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/google-workspace/operations/proposals"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/google-workspace/operations/proposals/{prop_id}"),
                false,
            ),
            (
                Method::POST,
                format!(
                    "/v1/workspaces/{ws}/google-workspace/operations/proposals/{prop_id}/decision"
                ),
                true,
            ),
            (
                Method::POST,
                format!(
                    "/v1/workspaces/{ws}/google-workspace/operations/proposals/{prop_id}/execute"
                ),
                true,
            ),
            // Google Heartbeat (4)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/google-workspace/heartbeat"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/google-workspace/heartbeat"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/google-workspace/heartbeat/results"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/google-workspace/heartbeat/retry"),
                true,
            ),
            // Files Google Copy (1)
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/files/{file_id}/google-copy"),
                true,
            ),
            // GitHub Accounts (13)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/github/bot-grants"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/github/bot-grants"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/github/bot-grants/remove"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/github/chats/{chat_id}/downloads/{dl_id}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/github/chats/{chat_id}/selection"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/github/chats/{chat_id}/selection"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/github/accounts"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/github/accounts/begin"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/github/accounts/{acct_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/github/accounts/{acct_id}/reconnect"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/github/accounts/{acct_id}/disconnect"),
                true,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/github/accounts/{acct_id}/uses"),
                true,
            ),
            (Method::POST, "/v1/github/oauth/callback".to_string(), true),
            // GitHub Batches (7)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/github/chats/{chat_id}/batches"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/github/chats/{chat_id}/batches/{batch_id}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/github/chats/{chat_id}/batches/{batch_id}/status"),
                false,
            ),
            (
                Method::POST,
                format!(
                    "/v1/workspaces/{ws}/github/chats/{chat_id}/batches/{batch_id}/reconcile-status"
                ),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/github/chats/{chat_id}/batches/{batch_id}/decision"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/github/chats/{chat_id}/batches/{batch_id}/execute"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/github/chats/{chat_id}/batches/{batch_id}/reconcile"),
                true,
            ),
            // GitHub Tasks (8)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/github/tasks/{task_id}/selection"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/github/tasks/{task_id}/selection"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/github/tasks/{task_id}/batches"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/github/tasks/{task_id}/batches/{batch_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/github/tasks/{task_id}/batches/{batch_id}/decision"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/github/tasks/{task_id}/batches/{batch_id}/reconcile"),
                true,
            ),
            (
                Method::POST,
                format!(
                    "/v1/workspaces/{ws}/github/tasks/{task_id}/batches/{batch_id}/reconcile-status"
                ),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/github/tasks/{task_id}/downloads/{dl_id}"),
                false,
            ),
            // Atlassian Accounts (8)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/atlassian/accounts"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/atlassian/accounts/begin"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/atlassian/accounts/{acct_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/atlassian/accounts/{acct_id}/reconnect"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/atlassian/accounts/{acct_id}/disconnect"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/atlassian/accounts/{acct_id}/grants"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/atlassian/accounts/{acct_id}/grants"),
                true,
            ),
            (
                Method::GET,
                "/v1/atlassian/oauth/callback".to_string(),
                false,
            ),
            // Atlassian Operations (9)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/atlassian/sources"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/atlassian/sources"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/atlassian/sources/{src_id}/disable"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/atlassian/sources/{src_id}/qualify"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/atlassian/operations/read"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/atlassian/operations/proposals"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/atlassian/operations/proposals/{prop_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/atlassian/operations/proposals/{prop_id}/decision"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/atlassian/operations/proposals/{prop_id}/execute"),
                true,
            ),
        ];
        assert_eq!(routes.len(), 82);
        for (method, uri, has_body) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if has_body {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_ne!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "route {method} {uri} must be mounted"
            );
            assert_ne!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "route {method} {uri} must accept {method}"
            );
        }
    }

    #[tokio::test]
    async fn wave2g4_slack_social_knowledge_routes_are_mounted() {
        let ws = "00000000-0000-4000-8000-000000000001";
        let evt_id = "00000000-0000-4000-8000-000000000002";
        let task_id = "00000000-0000-4000-8000-000000000003";
        let dest_id = "00000000-0000-4000-8000-000000000004";
        let chat_id = "00000000-0000-4000-8000-000000000005";
        let act_id = "00000000-0000-4000-8000-000000000006";
        let app_id = "00000000-0000-4000-8000-000000000007";
        let acct_id = "00000000-0000-4000-8000-000000000008";
        let chan_id = "00000000-0000-4000-8000-000000000009";
        let post_id = "00000000-0000-4000-8000-000000000010";
        let src_id = "00000000-0000-4000-8000-000000000011";
        let doc_id = "00000000-0000-4000-8000-000000000012";

        let mut routes: Vec<(Method, String, bool)> = vec![
            // Slack (19)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/slack/grants"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/slack/grants"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/slack/channels"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/slack/channels/C123"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/slack/channels/C123"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/slack/channel-settings"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/slack/channel-settings/C123"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/slack/emoji"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/slack/link/{evt_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/slack/link"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/slack/unlink"),
                true,
            ),
            (Method::GET, "/v1/slack/link/identity".to_string(), false),
            (Method::POST, "/v1/slack/link/identity".to_string(), true),
            (Method::GET, "/v1/slack/link/consent".to_string(), false),
            (Method::GET, "/v1/slack/link/complete".to_string(), false),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/slack/status"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/slack/install"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/slack/disconnect"),
                true,
            ),
            (Method::GET, "/v1/slack/oauth/callback".to_string(), false),
            // Slack Actions (9)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/slack/tasks/{task_id}/actions"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/slack/destinations/{dest_id}"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/slack/destinations"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/slack/destinations"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/slack/chats/{chat_id}/sender"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/slack/chats/{chat_id}/sender"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/slack/actions/{act_id}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/slack/actions/{act_id}"),
                true,
            ),
            (Method::POST, "/v1/slack/actions".to_string(), true),
            // Social (21)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/social/availability"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/social/platform-apps"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/social/platform-apps"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/social/platform-apps/{app_id}/replace-secret"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/social/accounts"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/social/accounts/begin"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/social/accounts/{acct_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/social/accounts/{acct_id}/reconnect"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/social/accounts/{acct_id}/disconnect"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/social/accounts/{acct_id}/grants"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/social/accounts/{acct_id}/grants"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/social/accounts/{acct_id}/channels"),
                false,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/social/channels"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/social/channels"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/social/channels/{chan_id}"),
                false,
            ),
            (
                Method::PUT,
                format!("/v1/workspaces/{ws}/social/channels/{chan_id}/grants"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/social/posts"),
                true,
            ),
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/social/posts/{post_id}"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/social/posts/{post_id}/revisions"),
                true,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/social/posts/{post_id}/decision"),
                true,
            ),
            (Method::GET, "/v1/social/oauth/callback".to_string(), false),
            // Knowledge Connectors extra routes (2)
            (
                Method::GET,
                format!("/v1/workspaces/{ws}/knowledge/atlassian/sites"),
                false,
            ),
            (
                Method::POST,
                format!("/v1/workspaces/{ws}/knowledge/github/sources/{src_id}/settings"),
                true,
            ),
        ];
        // Shared 10 routes x 4 providers = 40
        for p in ["atlassian", "github", "google", "slack"] {
            routes.extend([
                (
                    Method::GET,
                    format!("/v1/workspaces/{ws}/knowledge/{p}/members"),
                    false,
                ),
                (
                    Method::GET,
                    format!("/v1/workspaces/{ws}/knowledge/{p}/discover"),
                    false,
                ),
                (
                    Method::GET,
                    format!("/v1/workspaces/{ws}/knowledge/{p}/sources"),
                    false,
                ),
                (
                    Method::POST,
                    format!("/v1/workspaces/{ws}/knowledge/{p}/sources"),
                    true,
                ),
                (
                    Method::GET,
                    format!("/v1/workspaces/{ws}/knowledge/{p}/sources/{src_id}/documents"),
                    false,
                ),
                (
                    Method::POST,
                    format!("/v1/workspaces/{ws}/knowledge/{p}/sources/{src_id}/manage"),
                    true,
                ),
                (
                    Method::POST,
                    format!("/v1/workspaces/{ws}/knowledge/{p}/sources/{src_id}/refresh"),
                    true,
                ),
                (
                    Method::GET,
                    format!("/v1/workspaces/{ws}/knowledge/{p}/documents/{doc_id}"),
                    false,
                ),
                (
                    Method::POST,
                    format!("/v1/workspaces/{ws}/knowledge/{p}/evidence"),
                    true,
                ),
                (
                    Method::GET,
                    format!("/v1/workspaces/{ws}/knowledge/{p}/documents/{doc_id}/original"),
                    false,
                ),
            ]);
        }
        assert_eq!(routes.len(), 91);
        for (method, uri, has_body) in routes {
            let mut req = Request::builder().method(method.clone()).uri(&uri);
            let body = if has_body {
                req = req
                    .header("origin", "http://localhost:5173")
                    .header("content-type", "application/json");
                Body::from("{}")
            } else {
                Body::empty()
            };
            let resp = build_app(test_state())
                .oneshot(req.body(body).unwrap())
                .await
                .unwrap();
            assert_ne!(
                resp.status(),
                StatusCode::NOT_FOUND,
                "route {method} {uri} must be mounted"
            );
            assert_ne!(
                resp.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "route {method} {uri} must accept {method}"
            );
        }
    }

    #[tokio::test]
    async fn unversioned_health_and_jobs_app_work() {
        for uri in ["/health/live", "/v1/health/live"] {
            let resp = build_app(test_state())
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "{uri} must return 200");
        }
        let jobs_live = build_jobs_app(test_state())
            .oneshot(
                Request::builder()
                    .uri("/v1/health/live")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(jobs_live.status(), StatusCode::OK);
        let jobs_viewer = build_jobs_app(test_state())
            .oneshot(
                Request::builder()
                    .uri("/v1/viewer")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(jobs_viewer.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn fallback_returns_404_not_found() {
        let app = build_app(test_state());
        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/v1/does-not-exist")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn catch_panic_middleware_returns_json_500() {
        let app = Router::new()
            .route(
                "/boom-str",
                get(|| async {
                    panic!("simulated column type mismatch");
                }),
            )
            .route(
                "/boom-string",
                get(|| async {
                    panic!("{}", format!("simulated panic {}", 42));
                }),
            )
            .layer(middleware::from_fn(catch_panic_middleware));

        for uri in ["/boom-str", "/boom-string"] {
            let resp = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
            let bytes = resp.into_body().collect().await.unwrap().to_bytes();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["error"], "internal-error");
        }
    }
}
