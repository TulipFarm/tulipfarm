#![forbid(unsafe_code)]

use anyhow::{Result, ensure};
use axum::{
    Json, Router,
    extract::{ConnectInfo, Request, State},
    http::{HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use serde_json::json;
use std::{env, net::SocketAddr, sync::Arc};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
};
use tulipfarm_admission::Admission;
use tulipfarm_workspaces::history_sources::{Authority, Decision, GitHubCheck, HistoryError};
use tulipfarm_workspaces::{ConversationRead, EntryError, Store};
use uuid::Uuid;

struct App {
    store: Store,
    admission: Admission,
    authority: GitHubVerifierClient,
}

struct GitHubVerifierClient(Option<std::path::PathBuf>);

impl GitHubVerifierClient {
    async fn query(&self, request: &GitHubCheck) -> Option<Decision> {
        let data = serde_json::to_vec(request).ok()?;
        if data.len() > 65536 {
            return None;
        }
        let mut socket = UnixStream::connect(self.0.as_ref()?).await.ok()?;
        socket.write_all(&data).await.ok()?;
        socket.shutdown().await.ok()?;
        let mut result = Vec::new();
        socket.take(32).read_to_end(&mut result).await.ok()?;
        if result.len() >= 32 {
            return None;
        }
        serde_json::from_slice(&result).ok()
    }
}

impl Authority for GitHubVerifierClient {
    async fn check(&self, request: &GitHubCheck) -> Decision {
        self.query(request).await.unwrap_or(Decision::Unavailable)
    }
}

fn api_error(code: StatusCode, message: &str) -> Response {
    (code, Json(json!({"error":message}))).into_response()
}

fn failure(e: EntryError, plans: bool) -> Response {
    match e {
        EntryError::Disabled | EntryError::MembershipDenied => {
            api_error(StatusCode::NOT_FOUND, "not-found")
        }
        EntryError::NotFound => api_error(
            StatusCode::NOT_FOUND,
            if plans {
                "plan-not-found"
            } else {
                "conversation-not-found"
            },
        ),
        EntryError::Invalid => api_error(StatusCode::BAD_REQUEST, "invalid-request"),
        EntryError::Temporary => (
            [("retry-after", "1")],
            api_error(StatusCode::SERVICE_UNAVAILABLE, "temporarily-unavailable"),
        )
            .into_response(),
        EntryError::Updating => (
            [("retry-after", "5")],
            api_error(StatusCode::SERVICE_UNAVAILABLE, "workspace-updating"),
        )
            .into_response(),
        _ if plans => api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "plan-operation-unavailable",
        ),
        EntryError::Unavailable => {
            api_error(StatusCode::SERVICE_UNAVAILABLE, "conversations-unavailable")
        }
        EntryError::Internal => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "conversation-operation-failed",
        ),
    }
}

fn route_uuid(raw: &str) -> Option<Uuid> {
    let parsed = Uuid::parse_str(raw).ok()?;
    (parsed.to_string().eq_ignore_ascii_case(raw)
        && (parsed.is_nil()
            || parsed.is_max()
            || (parsed.get_variant() == uuid::Variant::RFC4122
                && (1..=8).contains(&parsed.get_version_num()))))
    .then_some(parsed)
}

async fn read_conversation(
    app: &App,
    peer: SocketAddr,
    req: Request,
) -> Result<Response, Response> {
    let path = req.uri().path().split('/').collect::<Vec<_>>();
    let [
        "",
        "v1",
        "workspaces",
        workspace,
        "conversations",
        chat,
        tail @ ..,
    ] = path.as_slice()
    else {
        return Err(api_error(StatusCode::NOT_FOUND, "not-found"));
    };
    if !matches!(*req.method(), Method::GET | Method::HEAD)
        || !matches!(tail, [] | ["plans"] | ["messages"])
        || workspace.is_empty()
        || chat.is_empty()
    {
        return Err(api_error(StatusCode::NOT_FOUND, "not-found"));
    }
    let workspace = percent_decode_str(workspace)
        .decode_utf8()
        .map_err(|_| api_error(StatusCode::BAD_REQUEST, "invalid-request"))?;
    let user = app
        .admission
        .workspace_session(peer.ip(), req.method(), req.headers(), &workspace)
        .await
        .map_err(IntoResponse::into_response)?;
    let workspace =
        route_uuid(&workspace).ok_or_else(|| api_error(StatusCode::NOT_FOUND, "not-found"))?;
    let user = user.to_string();
    let chat = route_uuid(chat);
    let before = if tail == ["messages"] {
        cursor(req.uri().query())
    } else {
        Some(None)
    };
    let (Some(chat), Some(before)) = (chat, before) else {
        let denial = app
            .store
            .invalid_conversation_request(user, workspace)
            .await;
        return Err(failure(denial, false));
    };
    if tail == ["messages"] {
        let body = app
            .store
            .history_page(&user, workspace, chat, before, &app.authority)
            .await
            .map_err(|e| match e {
                HistoryError::Entry(e) => failure(e, false),
                HistoryError::Unavailable => (
                    [("retry-after", "5")],
                    api_error(StatusCode::SERVICE_UNAVAILABLE, "conversations-unavailable"),
                )
                    .into_response(),
            })?;
        return Ok(body.into_response());
    }
    let plans = tail == ["plans"];
    let projection = if plans {
        ConversationRead::Plans
    } else {
        ConversationRead::Detail
    };
    let value = app
        .store
        .read_conversation(&user, workspace, chat, projection)
        .await
        .map_err(|e| failure(e, plans))?;
    Ok(Json(value).into_response())
}

fn cursor(query: Option<&str>) -> Option<Option<i32>> {
    let mut before = None;
    for (key, v) in url::form_urlencoded::parse(query.unwrap_or_default().as_bytes()) {
        if key != "before"
            || before.is_some()
            || v.starts_with('0')
            || !v.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        before = Some(v.parse().ok()?);
    }
    Some(before)
}

async fn handle(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    req: Request,
) -> Response {
    let mut response = read_conversation(&app, peer, req)
        .await
        .unwrap_or_else(|r| r);
    let headers = response.headers_mut();
    headers.extend(tulipfarm_api::response_headers(
        app.admission.origin.clone(),
    ));
    headers.insert(
        "content-type",
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    ensure!(
        env::var("NODE_ENV")? == "test"
            && env::var("API_PROXY_MODE").unwrap_or_else(|_| "direct".into()) == "direct"
            && env::var("BETTER_AUTH_URL")? == "http://localhost:3001"
            && env::var("TULIPFARM_EXTENSIONS")?.is_empty()
    );
    let db = url::Url::parse(&env::var("DATABASE_URL")?)?;
    ensure!(
        matches!(db.host_str(), Some("127.0.0.1" | "localhost"))
            && db.path().starts_with("/storage_test_")
            && db.username().starts_with("entry_")
            && db.query().is_none()
            && env::var_os("DATABASE_URL_FILE").is_none()
    );
    let max = env::var("API_RATE_LIMIT_PER_MINUTE")
        .unwrap_or_else(|_| "300".into())
        .parse()?;
    let key = env::var("BETTER_AUTH_SECRET")?.into_bytes();
    ensure!((1..=100000).contains(&max) && key.len() >= 32);
    let state = Arc::new(App {
        authority: GitHubVerifierClient(env::var_os("GITHUB_VERIFIER_SOCKET").map(Into::into)),
        store: Store::configured()?,
        admission: Admission::new(
            tulipfarm_db::build_pool(db.as_str(), 4, None)?,
            key,
            url::Url::parse(&env::var("WEB_ORIGIN")?)?
                .origin()
                .ascii_serialization()
                .parse()?,
            max,
        ),
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    println!("http://{}", listener.local_addr()?);
    axum::serve(
        listener,
        Router::new()
            .fallback(handle)
            .with_state(state)
            .into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}
