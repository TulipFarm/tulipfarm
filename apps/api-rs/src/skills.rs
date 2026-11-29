//! Wave 2e-1: Workspace Skills (9 routes).
//!
//! Mirrors `apps/api/src/skills.ts` and `packages/agents/src/workspace-skills.ts`.

use axum::Json;
use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, AgentGrantOptions, AgentPermission, DefinitionKind, HumanActor, LockMode,
    SkillPermission, can_manage_skill, current_member, definition_grant_predicate,
    lock_authorization, require_agent_grant, require_skill_grant, require_team_assignment,
    resolve_human,
};
use tulipfarm_workspace_storage::{
    COMMON_COMPATIBILITY, StorageError, WorkspaceAccess, WorkspaceTx, qualified,
};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{AuthRejection, extract_user};

const SKILL_PACKAGE_MIN_VERSION: i32 = 30;
const DEFAULT_PAGE_LIMIT: i64 = 50;
const MAX_PAGE_LIMIT: i64 = 100;

pub fn router() -> Router<AppState> {
    let base = "/v1/workspaces/{workspaceId}/skills";
    Router::new()
        .route(base, get(list_skills_handler))
        .route(
            &format!("{base}/{{skillId}}"),
            get(read_skill_handler).put(retired_save_skill_handler),
        )
        .route(
            &format!("{base}/{{skillId}}/sharing"),
            get(read_skill_sharing_handler).put(update_skill_sharing_handler),
        )
        .route(
            &format!("{base}/{{skillId}}/review"),
            post(review_skill_handler),
        )
        .route(
            &format!("{base}/{{skillId}}/enabled"),
            put(enable_skill_handler),
        )
        .route(
            &format!("{base}/{{skillId}}/lifecycle"),
            put(set_skill_lifecycle_handler),
        )
        .route(
            &format!("{base}/{{skillId}}/deletion"),
            get(preview_skill_deletion_handler),
        )
}

#[derive(Debug)]
enum SkillError {
    Auth(AuthRejection),
    InvalidRequest,
    NotFound,
    Conflict(&'static str),
    Unavailable,
    Internal(String),
}

impl IntoResponse for SkillError {
    fn into_response(self) -> Response {
        if let Self::Auth(r) = self {
            return r.into_response();
        }
        let (status, code) = match self {
            Self::Auth(_) => unreachable!(),
            Self::InvalidRequest => (StatusCode::BAD_REQUEST, "invalid-request"),
            Self::NotFound => (StatusCode::NOT_FOUND, "skill-not-found"),
            Self::Conflict(code) => (StatusCode::CONFLICT, code),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "skill-operation-unavailable",
            ),
            Self::Internal(msg) => {
                tracing::error!(error = %msg, "skill operation failed");
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "skill-operation-unavailable",
                )
            }
        };
        (status, Json(json!({ "error": code }))).into_response()
    }
}

impl From<AuthRejection> for SkillError {
    fn from(err: AuthRejection) -> Self {
        Self::Auth(err)
    }
}

impl From<StorageError> for SkillError {
    fn from(err: StorageError) -> Self {
        tracing::warn!(error = %err, "workspace storage unavailable for skills");
        Self::Unavailable
    }
}

impl From<AccessError> for SkillError {
    fn from(err: AccessError) -> Self {
        if err.is_denied() {
            Self::NotFound
        } else {
            Self::Internal(err.to_string())
        }
    }
}

impl From<tokio_postgres::Error> for SkillError {
    fn from(err: tokio_postgres::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

fn require_runtime(
    state: &AppState,
) -> Result<&tulipfarm_workspace_storage::WorkspaceRuntime, SkillError> {
    state
        .workspace_runtime
        .as_deref()
        .ok_or(SkillError::Unavailable)
}

fn parse_uuid(raw: &str) -> Result<Uuid, SkillError> {
    Uuid::parse_str(raw).map_err(|_| SkillError::InvalidRequest)
}

async fn lock_and_resolve<C: GenericClient>(
    client: &C,
    schema: &str,
    user_id: &str,
    mode: LockMode,
) -> Result<HumanActor, AccessError> {
    lock_authorization(client, schema, mode, true, None).await?;
    let actor = resolve_human(client, schema, user_id).await?;
    current_member(client, schema, &actor).await?;
    Ok(actor)
}

struct SkillRow {
    id: Uuid,
    version: i32,
    saved_revision: String,
    active_revision: Option<String>,
    enabled: bool,
    lifecycle: String,
}

impl SkillRow {
    fn to_receipt(&self) -> Value {
        let mut map = serde_json::Map::new();
        map.insert("id".into(), json!(self.id));
        map.insert("version".into(), json!(self.version));
        map.insert("savedRevision".into(), json!(self.saved_revision));
        map.insert("activeRevision".into(), json!(self.active_revision));
        map.insert("enabled".into(), json!(self.enabled));
        if self.lifecycle != "active" {
            map.insert("lifecycle".into(), json!(self.lifecycle));
        }
        Value::Object(map)
    }
}

async fn load_skill(tx: &WorkspaceTx<'_>, skill_id: Uuid) -> Result<Option<SkillRow>, SkillError> {
    let t_skills = qualified(&tx.schema, "tf_workspace_skills");
    let row = tx
        .tx
        .client()
        .query_opt(
            &format!(
                "SELECT id, version, saved_revision, active_revision, enabled, \
                        CASE WHEN deleted_at IS NOT NULL THEN 'deleted' \
                             WHEN archived_at IS NOT NULL THEN 'archived' \
                             ELSE 'active' END AS lifecycle \
                 FROM {t_skills} WHERE id = $1"
            ),
            &[&skill_id],
        )
        .await?;
    Ok(row.map(|r| SkillRow {
        id: r.get("id"),
        version: r.get("version"),
        saved_revision: r.get("saved_revision"),
        active_revision: r.get("active_revision"),
        enabled: r.get("enabled"),
        lifecycle: r.get("lifecycle"),
    }))
}

async fn load_public_definition(
    tx: &WorkspaceTx<'_>,
    skill_id: Uuid,
    revision: &str,
) -> Result<Value, SkillError> {
    let t_revs = qualified(&tx.schema, "tf_workspace_skill_revisions");
    let row = tx
        .tx
        .client()
        .query_opt(
            &format!("SELECT definition FROM {t_revs} WHERE skill_id = $1 AND revision = $2"),
            &[&skill_id, &revision],
        )
        .await?
        .ok_or(SkillError::NotFound)?;
    let mut def: Value = row.get("definition");
    if let Some(obj) = def.as_object_mut() {
        obj.remove("sources");
    }
    Ok(def)
}

async fn load_pins(
    tx: &WorkspaceTx<'_>,
    skill_id: Uuid,
) -> Result<Vec<(Uuid, Option<String>, Vec<String>)>, SkillError> {
    let t_agents = qualified(&tx.schema, "tf_agents");
    let t_defs = qualified(&tx.schema, "tf_agent_definitions");
    let t_saved = qualified(&tx.schema, "tf_agent_saved_revisions");
    let t_acts = qualified(&tx.schema, "tf_agent_activations");
    let t_runs = qualified(&tx.schema, "tf_agent_runs");
    let t_tasks = qualified(&tx.schema, "tf_agent_tasks");
    let needle = json!([{ "id": skill_id }]);

    let rows = tx
        .tx
        .client()
        .query(
            &format!(
                "WITH pinned AS ( \
                   SELECT a.id AS agent_id, 'saved-definition' AS use \
                   FROM {t_agents} a \
                   JOIN {t_saved} s ON s.agent_id = a.id AND s.soul_revision = a.saved_revision \
                   JOIN {t_defs} d ON d.agent_id = s.agent_id AND d.revision = s.definition_revision \
                   WHERE d.definition->'skills' @> $1::jsonb \
                   UNION ALL \
                   SELECT v.agent_id, 'active-revision' \
                   FROM {t_acts} v \
                   JOIN {t_defs} d ON d.agent_id = v.agent_id AND d.revision = v.definition_revision \
                   WHERE v.revoked_at IS NULL AND d.definition->'skills' @> $1::jsonb \
                   UNION ALL \
                   SELECT r.agent_id, 'open-run' \
                   FROM {t_runs} r \
                   JOIN {t_defs} d ON d.agent_id = r.agent_id AND d.revision = r.definition_revision \
                   WHERE r.status IN ('ready', 'running', 'waiting') AND d.definition->'skills' @> $1::jsonb \
                   UNION ALL \
                   SELECT t.agent_id, 'open-task' \
                   FROM {t_tasks} t \
                   WHERE t.status IN ('pending', 'waiting-clarification', 'waiting-approval', 'paused') \
                     AND t.skills @> $1::jsonb \
                 ) \
                 SELECT p.agent_id, a.display_name, array_agg(DISTINCT p.use ORDER BY p.use) AS uses \
                 FROM pinned p \
                 JOIN {t_agents} a ON a.id = p.agent_id \
                 WHERE a.deleted_at IS NULL \
                 GROUP BY p.agent_id, a.display_name \
                 ORDER BY a.display_name, p.agent_id"
            ),
            &[&needle],
        )
        .await?;

    Ok(rows
        .iter()
        .map(|r| {
            (
                r.get("agent_id"),
                r.get("display_name"),
                r.get::<_, Vec<String>>("uses"),
            )
        })
        .collect())
}

// ---------------------------------------------------------------------------
// 1. GET /skills
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListSkillsQuery {
    view: Option<String>,
    search: Option<String>,
    cursor: Option<Uuid>,
    limit: Option<i64>,
}

async fn list_skills_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(workspace_id_raw): Path<String>,
    Query(query): Query<ListSkillsQuery>,
) -> Result<Json<Value>, SkillError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let view = query.view.as_deref().unwrap_or("all");
    if !matches!(view, "all" | "reviewed" | "archived") {
        return Err(SkillError::InvalidRequest);
    }
    let limit = query.limit.unwrap_or(DEFAULT_PAGE_LIMIT);
    if !(1..=MAX_PAGE_LIMIT).contains(&limit) {
        return Err(SkillError::InvalidRequest);
    }
    let search = query.search.unwrap_or_default();
    let reviewed_only = view == "reviewed";
    let lifecycle_filter = if view == "archived" {
        "archived"
    } else {
        "active"
    };
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    let manages = definition_grant_predicate(
                        &tx.schema,
                        DefinitionKind::Skill,
                        "s.id",
                        "$1",
                        "'manage'",
                    );
                    let read_perm = if reviewed_only { "'use'" } else { "'read'" };
                    let reads = definition_grant_predicate(
                        &tx.schema,
                        DefinitionKind::Skill,
                        "s.id",
                        "$1",
                        read_perm,
                    );
                    let t_skills = qualified(&tx.schema, "tf_workspace_skills");
                    let t_revs = qualified(&tx.schema, "tf_workspace_skill_revisions");
                    let source_expr = if tx.common_version >= SKILL_PACKAGE_MIN_VERSION {
                        let t_prov = qualified(&tx.schema, "tf_skill_package_provenance");
                        format!(
                            "COALESCE((SELECT CASE \
                               WHEN p.provenance->'source'->>'submittedUrl' = 'chat' THEN 'Created in chat' \
                               WHEN p.provenance->'source'->>'submittedUrl' = 'manual' THEN 'Written by you' \
                               ELSE p.provenance->'source'->>'canonicalUrl' END \
                             FROM {t_prov} p WHERE p.skill_id = s.id AND p.revision = r.revision), 'Legacy skill')"
                        )
                    } else {
                        "'Legacy skill'".to_string()
                    };
                    let lifecycle_col = "CASE WHEN s.deleted_at IS NOT NULL THEN 'deleted' WHEN s.archived_at IS NOT NULL THEN 'archived' ELSE 'active' END";
                    let limit_plus_one = limit + 1;

                    let rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT s.id, r.revision, r.definition->>'name' AS name, \
                                        left(COALESCE(r.definition#>>'{{package,manifest,metadata,description}}', r.definition->>'description', 'Workspace procedure.'), 1024) AS description, \
                                        {source_expr} AS source, \
                                        CASE WHEN s.archived_at IS NOT NULL THEN 'archived' \
                                             WHEN r.revision IS DISTINCT FROM s.active_revision THEN 'needs-review' \
                                             WHEN NOT s.enabled THEN 'disabled' \
                                             ELSE 'enabled' END AS status \
                                 FROM {t_skills} s \
                                 JOIN {t_revs} r ON r.skill_id = s.id \
                                   AND r.revision = CASE WHEN NOT $4 AND {manages} THEN s.saved_revision ELSE s.active_revision END \
                                 WHERE {reads} AND ({lifecycle_col}) = $6::text \
                                   AND (s.enabled OR (NOT $4 AND {manages})) \
                                   AND ($2::uuid IS NULL OR s.id > $2) \
                                   AND strpos(lower(r.definition->>'name'), lower($5)) > 0 \
                                 ORDER BY s.id LIMIT $3"
                            ),
                            &[
                                &actor.membership_id,
                                &query.cursor,
                                &limit_plus_one,
                                &reviewed_only,
                                &search,
                                &lifecycle_filter,
                            ],
                        )
                        .await?;

                    let has_more = rows.len() as i64 > limit;
                    let page_rows = &rows[..rows.len().min(limit as usize)];
                    let items: Vec<Value> = page_rows
                        .iter()
                        .map(|r| {
                            json!({
                                "id": r.get::<_, Uuid>("id"),
                                "revision": r.get::<_, String>("revision"),
                                "name": r.get::<_, String>("name"),
                                "description": r.get::<_, String>("description"),
                                "source": r.get::<_, String>("source"),
                                "status": r.get::<_, String>("status"),
                            })
                        })
                        .collect();
                    let next_cursor = if has_more {
                        page_rows.last().map(|r| r.get::<_, Uuid>("id"))
                    } else {
                        None
                    };
                    Ok::<_, SkillError>(json!({
                        "workspace": items,
                        "nextCursor": next_cursor,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 2. GET /skills/{skillId}
// ---------------------------------------------------------------------------

async fn read_skill_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, SkillError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let skill_id = parse_uuid(&skill_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let row = load_skill(tx, skill_id)
                        .await?
                        .ok_or(SkillError::NotFound)?;
                    if row.lifecycle == "deleted" {
                        return Err(SkillError::NotFound);
                    }
                    require_skill_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        skill_id,
                        SkillPermission::Read,
                    )
                    .await?;
                    let editor =
                        can_manage_skill(tx.tx.client(), &tx.schema, &actor, skill_id).await?;
                    let revision = if editor {
                        row.saved_revision.clone()
                    } else if row.enabled {
                        row.active_revision.clone().ok_or(SkillError::NotFound)?
                    } else {
                        return Err(SkillError::NotFound);
                    };
                    let definition = load_public_definition(tx, skill_id, &revision).await?;
                    let reviewed_definition = if editor {
                        if let Some(ref active) = row.active_revision {
                            Some(load_public_definition(tx, skill_id, active).await?)
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    Ok::<_, SkillError>(json!({
                        "id": row.id,
                        "revision": revision,
                        "definition": definition,
                        "reviewedDefinition": reviewed_definition,
                        "source": "workspace",
                        "management": if editor { Some(row.to_receipt()) } else { None },
                        "canReview": editor,
                        "lifecycle": row.lifecycle,
                        "canManageLifecycle": editor,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// 3 & 4. GET & PUT /skills/{skillId}/sharing
// ---------------------------------------------------------------------------

async fn read_skill_sharing_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, SkillError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let skill_id = parse_uuid(&skill_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor =
                        lock_and_resolve(tx.tx.client(), &tx.schema, &user_id_owned, LockMode::Read)
                            .await?;
                    require_skill_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        skill_id,
                        SkillPermission::Manage,
                    )
                    .await?;
                    let row = load_skill(tx, skill_id).await?.ok_or(SkillError::NotFound)?;
                    if row.lifecycle == "deleted" {
                        return Err(SkillError::NotFound);
                    }
                    let t_person = qualified(&tx.schema, "tf_skill_person_grants");
                    let t_team = qualified(&tx.schema, "tf_skill_team_grants");

                    let person_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT membership_id, array_agg(permission ORDER BY permission) AS permissions \
                                 FROM {t_person} WHERE skill_id = $1 GROUP BY membership_id"
                            ),
                            &[&skill_id],
                        )
                        .await?;
                    let team_rows = tx
                        .tx
                        .client()
                        .query(
                            &format!(
                                "SELECT team_id, array_agg(permission ORDER BY permission) AS permissions \
                                 FROM {t_team} WHERE skill_id = $1 GROUP BY team_id"
                            ),
                            &[&skill_id],
                        )
                        .await?;

                    let person_grants: Vec<Value> = person_rows
                        .iter()
                        .map(|r| {
                            json!({
                                "membershipId": r.get::<_, Uuid>("membership_id"),
                                "permissions": r.get::<_, Vec<String>>("permissions"),
                            })
                        })
                        .collect();
                    let grants: Vec<Value> = team_rows
                        .iter()
                        .map(|r| {
                            json!({
                                "teamId": r.get::<_, Uuid>("team_id"),
                                "permissions": r.get::<_, Vec<String>>("permissions"),
                            })
                        })
                        .collect();

                    Ok::<_, SkillError>(json!({
                        "version": row.version,
                        "grants": grants,
                        "personGrants": person_grants,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TeamSkillGrant {
    team_id: Uuid,
    permissions: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PersonSkillGrant {
    membership_id: Uuid,
    permissions: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateSkillSharingBody {
    version: i32,
    grants: Vec<TeamSkillGrant>,
    person_grants: Vec<PersonSkillGrant>,
}

async fn update_skill_sharing_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw)): Path<(String, String)>,
    Json(body): Json<UpdateSkillSharingBody>,
) -> Result<Json<Value>, SkillError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let skill_id = parse_uuid(&skill_id_raw)?;
    for g in &body.grants {
        for p in &g.permissions {
            if !matches!(p.as_str(), "read" | "use" | "manage") {
                return Err(SkillError::InvalidRequest);
            }
        }
    }
    for g in &body.person_grants {
        for p in &g.permissions {
            if !matches!(p.as_str(), "read" | "use" | "manage") {
                return Err(SkillError::InvalidRequest);
            }
        }
    }
    let has_manager = body
        .grants
        .iter()
        .any(|g| g.permissions.iter().any(|p| p == "manage"))
        || body
            .person_grants
            .iter()
            .any(|g| g.permissions.iter().any(|p| p == "manage"));
    if !has_manager {
        return Err(SkillError::NotFound);
    }

    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    require_skill_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        skill_id,
                        SkillPermission::Manage,
                    )
                    .await?;
                    let row = load_skill(tx, skill_id).await?.ok_or(SkillError::NotFound)?;
                    if row.lifecycle == "deleted" {
                        return Err(SkillError::NotFound);
                    }
                    if row.version != body.version {
                        return Err(SkillError::Conflict("version-conflict"));
                    }

                    let t_team = qualified(&tx.schema, "tf_skill_team_grants");
                    let t_person = qualified(&tx.schema, "tf_skill_person_grants");
                    let t_skills = qualified(&tx.schema, "tf_workspace_skills");

                    for g in &body.grants {
                        let prev = tx
                            .tx
                            .client()
                            .query(
                                &format!(
                                    "SELECT permission FROM {t_team} WHERE skill_id = $1 AND team_id = $2"
                                ),
                                &[&skill_id, &g.team_id],
                            )
                            .await?;
                        let prev_perms: Vec<String> =
                            prev.iter().map(|r| r.get("permission")).collect();
                        if g.permissions.iter().any(|p| !prev_perms.contains(p)) {
                            require_team_assignment(tx.tx.client(), &tx.schema, &actor, g.team_id)
                                .await?;
                        }
                    }

                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_team} WHERE skill_id = $1"),
                            &[&skill_id],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(
                            &format!("DELETE FROM {t_person} WHERE skill_id = $1"),
                            &[&skill_id],
                        )
                        .await?;

                    for g in &body.grants {
                        for p in &g.permissions {
                            tx.tx
                                .client()
                                .execute(
                                    &format!(
                                        "INSERT INTO {t_team} (skill_id, team_id, permission) \
                                         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                                    ),
                                    &[&skill_id, &g.team_id, p],
                                )
                                .await?;
                        }
                    }
                    for g in &body.person_grants {
                        for p in &g.permissions {
                            tx.tx
                                .client()
                                .execute(
                                    &format!(
                                        "INSERT INTO {t_person} (skill_id, membership_id, permission) \
                                         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                                    ),
                                    &[&skill_id, &g.membership_id, p],
                                )
                                .await?;
                        }
                    }

                    tx.tx
                        .client()
                        .execute(
                            &format!("UPDATE {t_skills} SET version = version + 1 WHERE id = $1"),
                            &[&skill_id],
                        )
                        .await?;

                    Ok::<_, SkillError>(())
                })
            },
        )
        .await?;

    Ok(Json(json!({ "saved": true })))
}

// ---------------------------------------------------------------------------
// 5. PUT /skills/{skillId} (retired -> 410)
// ---------------------------------------------------------------------------

async fn retired_save_skill_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw)): Path<(String, String)>,
) -> Result<Response, SkillError> {
    let _user = extract_user(&state, &headers).await?;
    let _ws = parse_uuid(&workspace_id_raw)?;
    let _skill = parse_uuid(&skill_id_raw)?;
    Ok((
        StatusCode::GONE,
        Json(json!({ "error": "skill-authoring-chat-only" })),
    )
        .into_response())
}

// ---------------------------------------------------------------------------
// 6, 7, 8. Review, Enable, Lifecycle mutations (idempotent via tf_workspace_skill_commands)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewSkillBody {
    request_id: Uuid,
    expected_version: i32,
    revision: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EnableSkillBody {
    request_id: Uuid,
    expected_version: i32,
    enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LifecycleSkillBody {
    request_id: Uuid,
    expected_version: i32,
    lifecycle: String,
}

async fn review_skill_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw)): Path<(String, String)>,
    Json(body): Json<ReviewSkillBody>,
) -> Result<Json<Value>, SkillError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let skill_id = parse_uuid(&skill_id_raw)?;
    let command = json!({
        "action": "review",
        "id": skill_id,
        "requestId": body.request_id,
        "expectedVersion": body.expected_version,
        "revision": body.revision,
    });
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let receipt = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let current = load_skill(tx, skill_id).await?.ok_or(SkillError::NotFound)?;
                    require_skill_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        skill_id,
                        SkillPermission::Manage,
                    )
                    .await?;
                    let t_cmds = qualified(&tx.schema, "tf_workspace_skill_commands");
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT input, receipt FROM {t_cmds} WHERE membership_id = $1 AND request_id = $2"
                            ),
                            &[&actor.membership_id, &body.request_id],
                        )
                        .await?
                    {
                        let prev_input: Value = prev.get("input");
                        if prev_input == command {
                            return Ok::<_, SkillError>(prev.get("receipt"));
                        }
                        if current.lifecycle == "deleted" {
                            return Err(SkillError::NotFound);
                        }
                        return Err(SkillError::Conflict("idempotency-conflict"));
                    }
                    if current.lifecycle == "deleted" {
                        return Err(SkillError::NotFound);
                    }
                    if current.lifecycle != "active" {
                        return Err(SkillError::Conflict("skill-archived"));
                    }
                    if current.version != body.expected_version
                        || current.saved_revision != body.revision
                    {
                        return Err(SkillError::Conflict("version-conflict"));
                    }

                    let t_reviews = qualified(&tx.schema, "tf_workspace_skill_reviews");
                    let t_skills = qualified(&tx.schema, "tf_workspace_skills");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_reviews} (skill_id, revision, reviewer_id) \
                                 VALUES ($1, $2, $3) ON CONFLICT DO NOTHING"
                            ),
                            &[&skill_id, &body.revision, &actor.membership_id],
                        )
                        .await?;
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_skills} SET active_revision = $2, enabled = true, version = version + 1 \
                                 WHERE id = $1"
                            ),
                            &[&skill_id, &body.revision],
                        )
                        .await?;
                    let updated = load_skill(tx, skill_id).await?.ok_or(SkillError::NotFound)?;
                    let receipt = updated.to_receipt();
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_cmds} (membership_id, request_id, input, receipt) \
                                 VALUES ($1, $2, $3, $4)"
                            ),
                            &[&actor.membership_id, &body.request_id, &command, &receipt],
                        )
                        .await?;
                    Ok(receipt)
                })
            },
        )
        .await?;

    Ok(Json(receipt))
}

async fn enable_skill_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw)): Path<(String, String)>,
    Json(body): Json<EnableSkillBody>,
) -> Result<Json<Value>, SkillError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let skill_id = parse_uuid(&skill_id_raw)?;
    let command = json!({
        "action": "enable",
        "id": skill_id,
        "requestId": body.request_id,
        "expectedVersion": body.expected_version,
        "enabled": body.enabled,
    });
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let receipt = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let current = load_skill(tx, skill_id).await?.ok_or(SkillError::NotFound)?;
                    require_skill_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        skill_id,
                        SkillPermission::Manage,
                    )
                    .await?;
                    let t_cmds = qualified(&tx.schema, "tf_workspace_skill_commands");
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT input, receipt FROM {t_cmds} WHERE membership_id = $1 AND request_id = $2"
                            ),
                            &[&actor.membership_id, &body.request_id],
                        )
                        .await?
                    {
                        let prev_input: Value = prev.get("input");
                        if prev_input == command {
                            return Ok::<_, SkillError>(prev.get("receipt"));
                        }
                        if current.lifecycle == "deleted" {
                            return Err(SkillError::NotFound);
                        }
                        return Err(SkillError::Conflict("idempotency-conflict"));
                    }
                    if current.lifecycle == "deleted" {
                        return Err(SkillError::NotFound);
                    }
                    if current.version != body.expected_version {
                        return Err(SkillError::Conflict("version-conflict"));
                    }
                    if current.active_revision.is_none() {
                        return Err(SkillError::Conflict("review-required"));
                    }

                    let t_skills = qualified(&tx.schema, "tf_workspace_skills");
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "UPDATE {t_skills} SET enabled = $2, version = version + 1 WHERE id = $1"
                            ),
                            &[&skill_id, &body.enabled],
                        )
                        .await?;
                    if !body.enabled {
                        let t_runs = qualified(&tx.schema, "tf_agent_runs");
                        let t_defs = qualified(&tx.schema, "tf_agent_definitions");
                        let needle = json!([{ "id": skill_id }]);
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_runs} r SET status = 'blocked' \
                                     FROM {t_defs} d \
                                     WHERE d.agent_id = r.agent_id AND d.revision = r.definition_revision \
                                       AND r.status IN ('ready', 'running', 'waiting') \
                                       AND d.definition->'skills' @> $1::jsonb"
                                ),
                                &[&needle],
                            )
                            .await?;
                    }
                    let updated = load_skill(tx, skill_id).await?.ok_or(SkillError::NotFound)?;
                    let receipt = updated.to_receipt();
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_cmds} (membership_id, request_id, input, receipt) \
                                 VALUES ($1, $2, $3, $4)"
                            ),
                            &[&actor.membership_id, &body.request_id, &command, &receipt],
                        )
                        .await?;
                    Ok(receipt)
                })
            },
        )
        .await?;

    Ok(Json(receipt))
}

async fn set_skill_lifecycle_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw)): Path<(String, String)>,
    Json(body): Json<LifecycleSkillBody>,
) -> Result<Json<Value>, SkillError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let skill_id = parse_uuid(&skill_id_raw)?;
    if !matches!(body.lifecycle.as_str(), "active" | "archived" | "deleted") {
        return Err(SkillError::InvalidRequest);
    }
    let command = json!({
        "action": "lifecycle",
        "id": skill_id,
        "requestId": body.request_id,
        "expectedVersion": body.expected_version,
        "lifecycle": body.lifecycle,
    });
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let receipt = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Write,
                    )
                    .await?;
                    let current = load_skill(tx, skill_id).await?.ok_or(SkillError::NotFound)?;
                    require_skill_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        skill_id,
                        SkillPermission::Manage,
                    )
                    .await?;
                    let t_cmds = qualified(&tx.schema, "tf_workspace_skill_commands");
                    if let Some(prev) = tx
                        .tx
                        .client()
                        .query_opt(
                            &format!(
                                "SELECT input, receipt FROM {t_cmds} WHERE membership_id = $1 AND request_id = $2"
                            ),
                            &[&actor.membership_id, &body.request_id],
                        )
                        .await?
                    {
                        let prev_input: Value = prev.get("input");
                        if prev_input == command {
                            return Ok::<_, SkillError>(prev.get("receipt"));
                        }
                        if current.lifecycle == "deleted" {
                            return Err(SkillError::NotFound);
                        }
                        return Err(SkillError::Conflict("idempotency-conflict"));
                    }
                    if current.lifecycle == "deleted" {
                        return Err(SkillError::NotFound);
                    }
                    if current.version != body.expected_version {
                        return Err(SkillError::Conflict("version-conflict"));
                    }

                    if current.lifecycle != body.lifecycle {
                        if body.lifecycle == "deleted" && !load_pins(tx, skill_id).await?.is_empty()
                        {
                            return Err(SkillError::Conflict("skill-in-use"));
                        }
                        let assignment = match body.lifecycle.as_str() {
                            "active" => "archived_at = NULL",
                            "archived" => "archived_at = clock_timestamp()",
                            "deleted" => "deleted_at = clock_timestamp(), enabled = false",
                            _ => unreachable!(),
                        };
                        let t_skills = qualified(&tx.schema, "tf_workspace_skills");
                        tx.tx
                            .client()
                            .execute(
                                &format!(
                                    "UPDATE {t_skills} SET {assignment}, version = version + 1 WHERE id = $1"
                                ),
                                &[&skill_id],
                            )
                            .await?;
                    }
                    let updated = load_skill(tx, skill_id).await?.ok_or(SkillError::NotFound)?;
                    let receipt = updated.to_receipt();
                    tx.tx
                        .client()
                        .execute(
                            &format!(
                                "INSERT INTO {t_cmds} (membership_id, request_id, input, receipt) \
                                 VALUES ($1, $2, $3, $4)"
                            ),
                            &[&actor.membership_id, &body.request_id, &command, &receipt],
                        )
                        .await?;
                    Ok(receipt)
                })
            },
        )
        .await?;

    Ok(Json(receipt))
}

// ---------------------------------------------------------------------------
// 9. GET /skills/{skillId}/deletion
// ---------------------------------------------------------------------------

async fn preview_skill_deletion_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((workspace_id_raw, skill_id_raw)): Path<(String, String)>,
) -> Result<Json<Value>, SkillError> {
    let user = extract_user(&state, &headers).await?;
    let workspace_id = parse_uuid(&workspace_id_raw)?;
    let skill_id = parse_uuid(&skill_id_raw)?;
    let runtime = require_runtime(&state)?;
    let user_id_owned = user.id.clone();

    let result = runtime
        .transaction_try(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            |tx| {
                Box::pin(async move {
                    let actor = lock_and_resolve(
                        tx.tx.client(),
                        &tx.schema,
                        &user_id_owned,
                        LockMode::Read,
                    )
                    .await?;
                    let row = load_skill(tx, skill_id)
                        .await?
                        .ok_or(SkillError::NotFound)?;
                    if row.lifecycle == "deleted" {
                        return Err(SkillError::NotFound);
                    }
                    require_skill_grant(
                        tx.tx.client(),
                        &tx.schema,
                        &actor,
                        skill_id,
                        SkillPermission::Manage,
                    )
                    .await?;
                    let def = load_public_definition(tx, skill_id, &row.saved_revision).await?;
                    let name = def
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let pins = load_pins(tx, skill_id).await?;
                    let blocker_count = pins.len();
                    let mut blockers = Vec::new();
                    let mut hidden_agents = 0usize;
                    for (agent_id, agent_name, uses) in pins {
                        match require_agent_grant(
                            tx.tx.client(),
                            &tx.schema,
                            &actor,
                            agent_id,
                            AgentPermission::Read,
                            AgentGrantOptions::default(),
                        )
                        .await
                        {
                            Ok(()) => {
                                if blockers.len() < 20 {
                                    blockers.push(json!({
                                        "agentId": agent_id,
                                        "name": agent_name,
                                        "uses": uses,
                                    }));
                                }
                            }
                            Err(e) if e.is_denied() => {
                                hidden_agents += 1;
                            }
                            Err(e) => return Err(e.into()),
                        }
                    }
                    Ok::<_, SkillError>(json!({
                        "id": skill_id,
                        "name": name,
                        "version": row.version,
                        "lifecycle": row.lifecycle,
                        "blockers": blockers,
                        "hiddenAgents": hidden_agents,
                        "blockerCount": blocker_count,
                    }))
                })
            },
        )
        .await?;

    Ok(Json(result))
}
