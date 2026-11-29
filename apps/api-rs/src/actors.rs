//! Workspace actor directory (`GET /v1/workspaces/{workspaceId}/actors`).
//!
//! Exact parity with `apps/api/src/actors.ts` + `packages/agents/src/actors.ts`
//! + `packages/agents/src/members.ts`.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use serde::Serialize;
use serde_json::json;
use tokio_postgres::GenericClient;
use tulipfarm_access::{
    AccessError, DefinitionKind, LockMode, definition_grant_predicate, lock_authorization,
    qualified_table, quote_ident, relation_installed, resolve_human,
};
use tulipfarm_workspace_storage::{COMMON_COMPATIBILITY, StorageError, WorkspaceAccess};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::authenticate_session;

const UNNAMED_MEMBER: &str = "Unnamed member";

// Physical column names for built-in workspace-members table fields:
// `f_${fieldId.replaceAll('-', '')}`
const COL_NAME: &str = "f_4de907c4859049f19c45694e9fc36101";
const COL_PHOTO: &str = "f_4de907c4859049f19c45694e9fc36102";
const COL_CONTACT_EMAIL: &str = "f_4de907c4859049f19c45694e9fc36103";
const COL_ACCOUNT_EMAIL: &str = "f_4de907c4859049f19c45694e9fc36104";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActorMember {
    membership_id: Uuid,
    name: String,
    email: Option<String>,
    photo: Option<String>,
    current: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActorAgent {
    id: Uuid,
    name: String,
    available: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActorDirectory {
    members: Vec<ActorMember>,
    agents: Vec<ActorAgent>,
}

struct MemberFieldValues {
    name: Option<String>,
    photo: Option<String>,
    contact_email: Option<String>,
    account_email: Option<String>,
}

fn non_empty_trimmed(opt: Option<String>) -> Option<String> {
    opt.and_then(|s| {
        let t = s.trim();
        if t.is_empty() {
            None
        } else {
            Some(t.to_owned())
        }
    })
}

async fn read_member_field_values<C: GenericClient>(
    client: &C,
    schema: &str,
    member_ids: &[Uuid],
) -> Result<HashMap<Uuid, MemberFieldValues>, tokio_postgres::Error> {
    let mut values = HashMap::new();
    if member_ids.is_empty() {
        return Ok(values);
    }

    let sys_tables = qualified_table(schema, "tf_system_tables");
    if !relation_installed(client, &sys_tables)
        .await
        .unwrap_or(false)
    {
        return Ok(values);
    }
    let Some(reg_row) = client
        .query_opt(
            &format!(
                "SELECT (core_definition->>'id')::uuid AS table_id FROM {sys_tables} WHERE kind = 'workspace-members'"
            ),
            &[],
        )
        .await?
    else {
        return Ok(values);
    };
    let table_id: Uuid = reg_row.get("table_id");

    let generations = qualified_table(schema, "tf_table_generations");
    let catalog = qualified_table(schema, "tf_table_catalog");
    let Some(gen_row) = client
        .query_opt(
            &format!(
                "SELECT g.physical_table FROM {generations} g \
                 JOIN {catalog} c ON c.id = g.table_id \
                 WHERE g.table_id = $1 AND g.state = 'active' AND c.archived_at IS NULL"
            ),
            &[&table_id],
        )
        .await?
    else {
        return Ok(values);
    };
    let physical_table: String = gen_row.get("physical_table");
    let phys_rel = qualified_table(schema, &physical_table);

    let query = format!(
        "SELECT id, {}::text AS name, {}::text AS photo, {}::text AS contact_email, {}::text AS account_email \
         FROM {phys_rel} WHERE id = ANY($1::uuid[]) ORDER BY id",
        quote_ident(COL_NAME),
        quote_ident(COL_PHOTO),
        quote_ident(COL_CONTACT_EMAIL),
        quote_ident(COL_ACCOUNT_EMAIL),
    );
    for chunk in member_ids.chunks(1000) {
        let chunk_vec = chunk.to_vec();
        let rows = client.query(&query, &[&chunk_vec]).await?;
        for row in rows {
            let id: Uuid = row.get("id");
            values.insert(
                id,
                MemberFieldValues {
                    name: non_empty_trimmed(row.get("name")),
                    photo: non_empty_trimmed(row.get("photo")),
                    contact_email: non_empty_trimmed(row.get("contact_email")),
                    account_email: non_empty_trimmed(row.get("account_email")),
                },
            );
        }
    }
    Ok(values)
}

#[derive(Debug)]
enum ActorsError {
    AccessDenied,
    WorkspaceUnavailable,
    Unavailable,
}

impl IntoResponse for ActorsError {
    fn into_response(self) -> Response {
        match self {
            Self::AccessDenied => {
                (StatusCode::NOT_FOUND, Json(json!({ "error": "not-found" }))).into_response()
            }
            Self::WorkspaceUnavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "workspace-unavailable" })),
            )
                .into_response(),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "actors-unavailable" })),
            )
                .into_response(),
        }
    }
}

pub async fn get_workspace_actors_handler(
    State(state): State<AppState>,
    Path(workspace_id_raw): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> Response {
    let session = match authenticate_session(&state, &method, &headers, false).await {
        Ok(s) => s,
        Err(err) => return err.into_response(),
    };
    let Ok(workspace_id) = Uuid::parse_str(&workspace_id_raw) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid-request" })),
        )
            .into_response();
    };
    let Some(runtime) = &state.workspace_runtime else {
        return ActorsError::WorkspaceUnavailable.into_response();
    };

    let user_id = session.user.id.clone();
    let res = runtime
        .transaction(
            &workspace_id.to_string(),
            COMMON_COMPATIBILITY,
            WorkspaceAccess::Shared,
            move |tx| {
                Box::pin(async move {
                    let schema = tx.schema.clone();
                    if let Err(err) =
                        lock_authorization(&*tx.tx, &schema, LockMode::Read, true, None).await
                    {
                        return Ok(Err(match err {
                            AccessError::Denied => ActorsError::AccessDenied,
                            _ => ActorsError::Unavailable,
                        }));
                    }
                    let actor = match resolve_human(&*tx.tx, &schema, &user_id).await {
                        Ok(a) => a,
                        Err(AccessError::Denied) => return Ok(Err(ActorsError::AccessDenied)),
                        Err(_) => return Ok(Err(ActorsError::Unavailable)),
                    };

                    let memberships_rel = qualified_table(&schema, "tf_memberships");
                    let accounts_rel = qualified_table(&schema, "tf_workspace_member_accounts");
                    let member_rows = match tx
                        .tx
                        .query(
                            &format!(
                                "SELECT m.id AS membership_id, a.member_id \
                                 FROM {memberships_rel} m \
                                 LEFT JOIN {accounts_rel} a ON a.membership_id = m.id \
                                 WHERE m.removed_at IS NULL \
                                 ORDER BY m.created_at, m.id"
                            ),
                            &[],
                        )
                        .await
                    {
                        Ok(r) => r,
                        Err(_) => return Ok(Err(ActorsError::Unavailable)),
                    };

                    let member_ids: Vec<Uuid> = member_rows
                        .iter()
                        .filter_map(|r| r.get::<_, Option<Uuid>>("member_id"))
                        .collect();
                    let field_values = match read_member_field_values(&*tx.tx, &schema, &member_ids).await
                    {
                        Ok(v) => v,
                        Err(_) => return Ok(Err(ActorsError::Unavailable)),
                    };

                    let members: Vec<ActorMember> = member_rows
                        .iter()
                        .map(|row| {
                            let membership_id: Uuid = row.get("membership_id");
                            let member_id: Option<Uuid> = row.get("member_id");
                            let rec = member_id.and_then(|id| field_values.get(&id));
                            let email = rec
                                .and_then(|r| r.contact_email.clone().or_else(|| r.account_email.clone()));
                            let name = rec
                                .and_then(|r| r.name.clone())
                                .or_else(|| email.clone())
                                .unwrap_or_else(|| UNNAMED_MEMBER.to_owned());
                            let photo = rec.and_then(|r| r.photo.clone());
                            ActorMember {
                                membership_id,
                                name,
                                email,
                                photo,
                                current: true,
                            }
                        })
                        .collect();

                    let agents_rel = qualified_table(&schema, "tf_agents");
                    let grant_pred = definition_grant_predicate(
                        &schema,
                        DefinitionKind::Agent,
                        "a.id",
                        "$1::uuid",
                        "'invoke'",
                    );
                    let agent_rows = match tx
                        .tx
                        .query(
                            &format!(
                                "SELECT a.id, a.display_name AS name, {grant_pred} AS available \
                                 FROM {agents_rel} a \
                                 WHERE a.saved_revision IS NOT NULL AND a.deleted_at IS NULL AND a.enabled \
                                 ORDER BY lower(a.display_name), a.id"
                            ),
                            &[&actor.membership_id],
                        )
                        .await
                    {
                        Ok(r) => r,
                        Err(_) => return Ok(Err(ActorsError::Unavailable)),
                    };
                    let agents: Vec<ActorAgent> = agent_rows
                        .iter()
                        .map(|r| ActorAgent {
                            id: r.get("id"),
                            name: r.get("name"),
                            available: r.get("available"),
                        })
                        .collect();

                    Ok(Ok(ActorDirectory { members, agents }))
                })
            },
        )
        .await;

    match res {
        Ok(Ok(dir)) => (StatusCode::OK, Json(dir)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(StorageError::Unavailable(_)) => ActorsError::WorkspaceUnavailable.into_response(),
        Err(_) => ActorsError::Unavailable.into_response(),
    }
}
