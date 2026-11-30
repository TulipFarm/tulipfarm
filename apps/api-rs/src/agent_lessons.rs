//! Wave 2e-1: Agent Lessons (5 routes).
//!
//! Mirrors `apps/api/src/agent-lessons.ts`, `packages/agents/src/agent-lessons-service.ts`,
//! and `packages/agents/src/agent-lessons.ts`.

use std::sync::LazyLock;

use axum::Json;
use axum::Router;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, put};
use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tulipfarm_access::{
    AccessError, AgentGrantOptions, AgentPermission, LockMode, current_member, lock_authorization,
    require_agent_grant, resolve_human,
};
use tulipfarm_keep::{KEEP_LESSONS_PATH, MemoryReadRequest, MemoryWriteRequest, keep_agent_scope};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

const MAX_LESSONS: usize = 30;
const MAX_LESSON_CHARS: usize = 240;
const MAX_SUGGESTION_CHARS: usize = 240;
const LESSON_BOOK_HEADER: &str = "# Lessons learned from earlier runs";

static META_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^<!-- (lesson|suggestion) (\{.*\}) -->$").unwrap());
static ENTRY_ID_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9]{8,16}$").unwrap());
static LEAK_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        Regex::new(r"[^\s@]+@[^\s@]+\.[^\s@]+").unwrap(),
        Regex::new(r"(?i)\bhttps?://").unwrap(),
        Regex::new(r"(?i)\bwww\.").unwrap(),
        Regex::new(r"(?i)\b[\w-]+\.(?:com|org|net|io|ai|co|dev|app)\b").unwrap(),
        Regex::new(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b")
            .unwrap(),
        Regex::new(r"(?i)\b[0-9a-f]{16,}\b").unwrap(),
        Regex::new(r"\d[\d\s,.-]{4,}\d").unwrap(),
        Regex::new(r"\+\d{6,}").unwrap(),
        Regex::new(r#"["“”«»]|(?:^|\s)'[^']+'"#).unwrap(),
    ]
});

pub fn router() -> Router<AppState> {
    let base = "/v1/workspaces/{workspaceId}/agents/{agentId}/lessons";
    Router::new()
        .route(base, get(get_lessons_handler).delete(clear_lessons_handler))
        .route(
            &format!("{base}/{{entryId}}"),
            put(update_lesson_handler).delete(delete_lesson_handler),
        )
        .route(
            &format!("{base}/suggestions/{{entryId}}"),
            delete(dismiss_suggestion_handler),
        )
}

#[derive(Debug)]
enum LessonError {
    Auth(AuthRejection),
    InvalidRequest,
    NotFound,
    LessonPrivate,
    Unavailable,
}

impl IntoResponse for LessonError {
    fn into_response(self) -> Response {
        if let Self::Auth(r) = self {
            return r.into_response();
        }
        let (status, code) = match self {
            Self::Auth(_) => unreachable!(),
            Self::InvalidRequest => (StatusCode::BAD_REQUEST, "invalid-request"),
            Self::NotFound => (StatusCode::NOT_FOUND, "not-found"),
            Self::LessonPrivate => (StatusCode::UNPROCESSABLE_ENTITY, "lesson-private"),
            Self::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "lessons-unavailable"),
        };
        (status, Json(json!({ "error": code }))).into_response()
    }
}

impl From<AuthRejection> for LessonError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<StorageError> for LessonError {
    fn from(_: StorageError) -> Self {
        Self::Unavailable
    }
}

impl From<AccessError> for LessonError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound
        } else {
            Self::Unavailable
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LessonEntry {
    id: String,
    kind: String,
    text: String,
    run: Option<Uuid>,
    at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SuggestionEntry {
    id: String,
    area: String,
    text: String,
    run: Option<Uuid>,
    at: String,
}

#[derive(Debug, Default)]
struct LessonBook {
    lessons: Vec<LessonEntry>,
    suggestions: Vec<SuggestionEntry>,
}

fn clean_lesson_text(value: &str) -> String {
    let collapsed: String = value.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.trim_start_matches('#').trim_start().to_string()
}

fn lesson_leak(text: &str) -> bool {
    LEAK_PATTERNS.iter().any(|re| re.is_match(text))
}

fn parse_lesson_book(text: &str) -> LessonBook {
    let mut book = LessonBook::default();
    let mut sections = Vec::new();
    let mut current = String::new();
    let mut started = false;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("## ") {
            if started {
                sections.push(current);
            }
            started = true;
            current = format!("{rest}\n");
        } else if started {
            current.push_str(line);
            current.push('\n');
        }
    }
    if started {
        sections.push(current);
    }

    for section in sections {
        let mut lines = section.lines();
        let id = lines.next().unwrap_or("").trim().to_string();
        if !ENTRY_ID_RE.is_match(&id) {
            continue;
        }
        let meta_line = lines.next().unwrap_or("").trim();
        let Some(caps) = META_RE.captures(meta_line) else {
            continue;
        };
        let entry_type = &caps[1];
        let Ok(meta) = serde_json::from_str::<Value>(&caps[2]) else {
            continue;
        };
        let body_text = clean_lesson_text(&lines.collect::<Vec<_>>().join(" "));
        if body_text.is_empty() {
            continue;
        }
        let at = meta
            .get("at")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let run = meta
            .get("run")
            .and_then(Value::as_str)
            .and_then(|s| Uuid::parse_str(s).ok());
        if entry_type == "lesson" {
            if body_text.chars().count() > MAX_LESSON_CHARS {
                continue;
            }
            let Some(kind) = meta.get("kind").and_then(Value::as_str) else {
                continue;
            };
            book.lessons.push(LessonEntry {
                id,
                kind: kind.to_string(),
                text: body_text,
                run,
                at,
            });
        } else {
            if body_text.chars().count() > MAX_SUGGESTION_CHARS {
                continue;
            }
            let Some(area) = meta.get("area").and_then(Value::as_str) else {
                continue;
            };
            book.suggestions.push(SuggestionEntry {
                id,
                area: area.to_string(),
                text: body_text,
                run,
                at,
            });
        }
    }
    book
}

fn render_lesson_book(book: &LessonBook) -> String {
    let mut parts = vec![LESSON_BOOK_HEADER.to_string(), String::new()];
    for item in &book.lessons {
        let meta = json!({ "kind": item.kind, "run": item.run, "at": item.at });
        parts.push(format!(
            "## {}\n<!-- lesson {} -->\n{}\n",
            item.id,
            meta,
            clean_lesson_text(&item.text)
        ));
    }
    for item in &book.suggestions {
        let meta = json!({ "area": item.area, "run": item.run, "at": item.at });
        parts.push(format!(
            "## {}\n<!-- suggestion {} -->\n{}\n",
            item.id,
            meta,
            clean_lesson_text(&item.text)
        ));
    }
    parts.join("\n")
}

fn view_book(book: &LessonBook) -> Value {
    let lessons: Vec<Value> = book
        .lessons
        .iter()
        .map(|l| {
            json!({
                "id": l.id,
                "kind": l.kind,
                "text": l.text,
                "confirmedAt": l.at,
            })
        })
        .collect();
    let suggestions: Vec<Value> = book
        .suggestions
        .iter()
        .map(|s| {
            json!({
                "id": s.id,
                "area": s.area,
                "text": s.text,
                "suggestedAt": s.at,
            })
        })
        .collect();
    json!({
        "lessons": lessons,
        "suggestions": suggestions,
        "limits": {
            "lessons": MAX_LESSONS,
            "lessonCharacters": MAX_LESSON_CHARS,
        },
    })
}

async fn require_editable_agent(
    state: &AppState,
    workspace_id: Uuid,
    user_id: &str,
    agent_id: Uuid,
) -> Result<(), LessonError> {
    let runtime = state
        .workspace_runtime
        .as_deref()
        .ok_or(LessonError::Unavailable)?;
    let user_id_owned = user_id.to_string();
    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    lock_authorization(tx.tx.client(), &tx.schema, LockMode::Read, true, None)
                        .await?;
                    let actor = resolve_human(tx.tx.client(), &tx.schema, &user_id_owned).await?;
                    current_member(tx.tx.client(), &tx.schema, &actor).await?;
                    require_agent_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        agent_id,
                        AgentPermission::Edit,
                        AgentGrantOptions::default(),
                    )
                    .await?;
                    Ok::<_, LessonError>(())
                })
            },
        )
        .await
}

async fn read_book_from_keep(
    state: &AppState,
    workspace_id: Uuid,
    agent_id: Uuid,
) -> Result<(LessonBook, Option<String>), LessonError> {
    let keep = state.keep.as_deref().ok_or(LessonError::Unavailable)?;
    let scope = keep_agent_scope(workspace_id, agent_id);
    match keep
        .scope(scope)
        .memory()
        .read(MemoryReadRequest::path(KEEP_LESSONS_PATH))
        .await
    {
        Ok(file) => Ok((parse_lesson_book(&file.text), Some(file.revision_id))),
        Err(err) if err.is_not_found() => Ok((LessonBook::default(), None)),
        Err(_) => Err(LessonError::Unavailable),
    }
}

async fn update_book_in_keep<F>(
    state: &AppState,
    workspace_id: Uuid,
    agent_id: Uuid,
    mut update: F,
) -> Result<LessonBook, LessonError>
where
    F: FnMut(&mut LessonBook) -> Result<(), LessonError>,
{
    let keep = state.keep.as_deref().ok_or(LessonError::Unavailable)?;
    let scope = keep_agent_scope(workspace_id, agent_id);
    for _ in 0..3 {
        let (mut book, rev) = read_book_from_keep(state, workspace_id, agent_id).await?;
        update(&mut book)?;
        let rendered = render_lesson_book(&book);
        let mut req = MemoryWriteRequest::text(KEEP_LESSONS_PATH, rendered)
            .description("Lessons learned from earlier runs");
        if let Some(ref rev) = rev {
            req = req.expected_revision_id(rev);
        }
        match keep.scope(scope.clone()).memory().write(req).await {
            Ok(_) => return Ok(book),
            Err(err) if err.is_conflict() => continue,
            Err(_) => return Err(LessonError::Unavailable),
        }
    }
    Err(LessonError::Unavailable)
}

fn parse_uuid(raw: &str) -> Result<Uuid, LessonError> {
    Uuid::parse_str(raw).map_err(|_| LessonError::NotFound)
}

async fn get_lessons_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, LessonError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
    require_editable_agent(&state, workspace_id, &user.id, agent_id).await?;
    let (book, _) = read_book_from_keep(&state, workspace_id, agent_id).await?;
    Ok(Json(view_book(&book)))
}

async fn clear_lessons_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, LessonError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
    require_editable_agent(&state, workspace_id, &user.id, agent_id).await?;
    let book = update_book_in_keep(&state, workspace_id, agent_id, |b| {
        b.lessons.clear();
        Ok(())
    })
    .await?;
    Ok(Json(view_book(&book)))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct EditLessonBody {
    text: String,
}

async fn update_lesson_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw, entry_id)): Path<(String, String, String)>,
    Json(body): Json<EditLessonBody>,
) -> Result<Json<Value>, LessonError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
    if !ENTRY_ID_RE.is_match(&entry_id) {
        return Err(LessonError::NotFound);
    }
    let text = clean_lesson_text(&body.text);
    if text.is_empty() || text.chars().count() > MAX_LESSON_CHARS {
        return Err(LessonError::InvalidRequest);
    }
    if lesson_leak(&text) {
        return Err(LessonError::LessonPrivate);
    }
    require_editable_agent(&state, workspace_id, &user.id, agent_id).await?;
    let now = Utc::now().to_rfc3339();
    let book = update_book_in_keep(&state, workspace_id, agent_id, |b| {
        let Some(lesson) = b.lessons.iter_mut().find(|l| l.id == entry_id) else {
            return Err(LessonError::NotFound);
        };
        lesson.text = text.clone();
        lesson.at = now.clone();
        Ok(())
    })
    .await?;
    Ok(Json(view_book(&book)))
}

async fn delete_lesson_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw, entry_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, LessonError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
    if !ENTRY_ID_RE.is_match(&entry_id) {
        return Err(LessonError::NotFound);
    }
    require_editable_agent(&state, workspace_id, &user.id, agent_id).await?;
    let book = update_book_in_keep(&state, workspace_id, agent_id, |b| {
        b.lessons.retain(|l| l.id != entry_id);
        Ok(())
    })
    .await?;
    Ok(Json(view_book(&book)))
}

async fn dismiss_suggestion_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, agent_id_raw, entry_id)): Path<(String, String, String)>,
) -> Result<Json<Value>, LessonError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let agent_id = parse_uuid(&agent_id_raw)?;
    if !ENTRY_ID_RE.is_match(&entry_id) {
        return Err(LessonError::NotFound);
    }
    require_editable_agent(&state, workspace_id, &user.id, agent_id).await?;
    let book = update_book_in_keep(&state, workspace_id, agent_id, |b| {
        b.suggestions.retain(|s| s.id != entry_id);
        Ok(())
    })
    .await?;
    Ok(Json(view_book(&book)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_lesson_book_markdown() {
        let mut book = LessonBook::default();
        book.lessons.push(LessonEntry {
            id: "abcd1234ef56".into(),
            kind: "behavior".into(),
            text: "Always summarize totals before listing rows.".into(),
            run: None,
            at: "2026-11-28T00:00:00Z".into(),
        });
        let md = render_lesson_book(&book);
        let parsed = parse_lesson_book(&md);
        assert_eq!(parsed.lessons.len(), 1);
        assert_eq!(parsed.lessons[0].id, "abcd1234ef56");
        assert_eq!(
            parsed.lessons[0].text,
            "Always summarize totals before listing rows."
        );
    }

    #[test]
    fn detects_private_identifier_leaks() {
        assert!(lesson_leak("Email alice@example.com for approval"));
        assert!(lesson_leak("See https://internal.example/doc"));
        assert!(!lesson_leak("Always confirm dates before booking."));
    }
}
