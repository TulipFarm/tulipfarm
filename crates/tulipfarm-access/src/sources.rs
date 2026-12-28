use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio_postgres::{Transaction, types::Type};
use tulipfarm_workspace_storage::qualified;
use uuid::Uuid;

use crate::{
    AccessError, HumanActor, LockMode, TablePermission, current_member, lock_authorization,
    require_table_creation, table_access,
};

pub type SourceDependency = Value;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ImportReference {
    File {
        #[serde(rename = "attachmentId")]
        attachment_id: Uuid,
        #[serde(rename = "contentDigest")]
        content_digest: String,
    },
    StoredFile {
        #[serde(rename = "fileId")]
        file_id: Uuid,
        #[serde(rename = "contentDigest")]
        content_digest: String,
    },
    #[serde(rename = "integration", alias = "result")]
    Result {
        #[serde(rename = "resultId")]
        result_id: Uuid,
    },
}

pub async fn require_no_mcp_derived(
    _tx: &Transaction<'_>,
    sources: &[SourceDependency],
) -> Result<(), AccessError> {
    for src in sources {
        if let Some(kind) = src.get("kind").and_then(Value::as_str)
            && kind == "mcp-integration"
            && !src.get("catalog").and_then(Value::as_bool).unwrap_or(false)
        {
            return Err(AccessError::McpEgressDenied);
        }
    }
    Ok(())
}

fn uuid_field(source: &Value, key: &str) -> Result<Uuid, AccessError> {
    source
        .get(key)
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or(AccessError::Denied)
}

fn str_field<'a>(source: &'a Value, key: &str) -> Result<&'a str, AccessError> {
    source
        .get(key)
        .and_then(Value::as_str)
        .ok_or(AccessError::Denied)
}

async fn relation_installed(
    tx: &Transaction<'_>,
    schema: &str,
    name: &str,
) -> Result<bool, AccessError> {
    let rel = qualified(schema, name);
    let present = tx
        .query_one("SELECT to_regclass($1)::text AS relation", &[&rel])
        .await?
        .try_get::<_, Option<String>>("relation")?
        .is_some();
    Ok(present)
}

pub async fn chat_erased(
    tx: &Transaction<'_>,
    schema: &str,
    conversation_id: Uuid,
    membership_id: Uuid,
    personal: bool,
) -> Result<bool, AccessError> {
    let conversations = qualified(schema, "tf_conversations");
    let row = tx
        .query_opt(
            &format!(
                "SELECT 1 FROM {conversations} c \
                 WHERE c.id = $1 AND to_jsonb(c)->>'erased_at' IS NOT NULL \
                   AND c.owner_membership_id = $2 AND (NOT $3 OR c.project_id IS NULL)"
            ),
            &[&conversation_id, &membership_id, &personal],
        )
        .await?;
    Ok(row.is_some())
}

async fn role_reads(
    tx: &Transaction<'_>,
    schema: &str,
    tables: &'static [&'static str],
    known: &mut HashMap<&'static [&'static str], bool>,
) -> Result<bool, AccessError> {
    if let Some(allowed) = known.get(tables) {
        return Ok(*allowed);
    }
    let relations: Vec<String> = tables.iter().map(|name| qualified(schema, name)).collect();
    let allowed: bool = tx
        .query_one(
            "SELECT bool_and(has_table_privilege(name,'SELECT')) AS allowed FROM unnest($1::text[]) AS name",
            &[&relations],
        )
        .await?
        .try_get("allowed")?;
    known.insert(tables, allowed);
    Ok(allowed)
}

async fn require_sources_allowed(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    sources: &[SourceDependency],
) -> Result<(), AccessError> {
    if sources.is_empty() {
        return Ok(());
    }
    let source_fn = qualified(schema, "tf_table_source_allowed");
    let allowed: Option<bool> = tx
        .query_one(
            &format!(
                "SELECT bool_and(coalesce({source_fn}($1,$2,source),false)) AS allowed FROM unnest($3::jsonb[]) AS source"
            ),
            &[&actor.membership_id, &actor.user_id, &sources],
        )
        .await?
        .try_get("allowed")?;
    (allowed == Some(true))
        .then_some(())
        .ok_or(AccessError::Denied)
}

async fn require_attached_files(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    attached: Vec<SourceDependency>,
    library: &mut Vec<SourceDependency>,
    checked_by_function: &mut Vec<SourceDependency>,
) -> Result<(), AccessError> {
    if attached.is_empty() {
        return Ok(());
    }
    let parts = qualified(schema, "tf_conversation_parts");
    let reads_chats: bool = tx
        .query_one(
            "SELECT has_column_privilege($1::text,'file_id','SELECT') AS allowed",
            &[&parts],
        )
        .await?
        .try_get("allowed")?;
    if !reads_chats {
        checked_by_function.extend(attached);
        return Ok(());
    }
    let mut chats = Vec::with_capacity(attached.len());
    let mut files = Vec::with_capacity(attached.len());
    for source in &attached {
        chats.push(uuid_field(source, "conversationId")?);
        files.push(uuid_field(source, "fileId")?);
    }
    let messages = qualified(schema, "tf_conversation_messages");
    let missing = tx
        .query(
            &format!(
                "SELECT DISTINCT f.conversation_id FROM unnest($1::uuid[],$2::uuid[]) AS f(conversation_id,file_id) \
                 WHERE NOT EXISTS (SELECT 1 FROM {parts} p \
                   JOIN {messages} m ON m.id = p.message_id AND m.conversation_id = p.conversation_id \
                   WHERE p.conversation_id = f.conversation_id AND p.kind = 'file' AND p.file_id = f.file_id \
                     AND m.author_kind = 'human' AND m.membership_id = $3)"
            ),
            &[&chats, &files, &actor.membership_id],
        )
        .await?
        .iter()
        .map(|row| row.try_get("conversation_id"))
        .collect::<Result<Vec<Uuid>, _>>()?;
    if !missing.is_empty() {
        let conversations = qualified(schema, "tf_conversations");
        let erased: i64 = tx
            .query_one(
                &format!(
                    "SELECT count(*) AS erased FROM {conversations} c \
                     WHERE c.id = ANY($1) AND to_jsonb(c)->>'erased_at' IS NOT NULL AND c.owner_membership_id = $2"
                ),
                &[&missing, &actor.membership_id],
            )
            .await?
            .try_get("erased")?;
        if usize::try_from(erased).ok() != Some(missing.len()) {
            return Err(AccessError::Denied);
        }
    }
    library.extend(attached);
    Ok(())
}

async fn require_library_files(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    sources: &[SourceDependency],
) -> Result<(), AccessError> {
    if sources.is_empty() {
        return Ok(());
    }
    let files = sources
        .iter()
        .map(|source| uuid_field(source, "fileId"))
        .collect::<Result<Vec<Uuid>, _>>()?;
    let file_fn = qualified(schema, "tf_table_file_allowed");
    let source_fn = qualified(schema, "tf_table_source_allowed");
    let allowed: Option<bool> = tx
        .query_one(
            &format!(
                "SELECT bool_and(coalesce({file_fn}($1,$2,f.id) OR {source_fn}($1,$2,f.source),false)) AS allowed \
                 FROM unnest($3::uuid[],$4::jsonb[]) AS f(id,source)"
            ),
            &[&actor.membership_id, &actor.user_id, &files, &sources],
        )
        .await?
        .try_get("allowed")?;
    (allowed == Some(true))
        .then_some(())
        .ok_or(AccessError::Denied)
}

async fn knowledge_sources(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    documents: &[SourceDependency],
) -> Result<Vec<Option<Value>>, AccessError> {
    if documents.is_empty() {
        return Ok(Vec::new());
    }
    let knowledge_fn = qualified(schema, "tf_table_knowledge_sources");
    tx.query(
        &format!(
            "SELECT {knowledge_fn}($1,$2,d.source) AS sources \
             FROM unnest($3::jsonb[]) WITH ORDINALITY AS d(source,position) ORDER BY d.position"
        ),
        &[&actor.membership_id, &actor.user_id, &documents],
    )
    .await?
    .iter()
    .map(|row| row.try_get("sources").map_err(AccessError::from))
    .collect()
}

fn checked_dependency(source: &Value) -> Option<Value> {
    match source.get("kind").and_then(Value::as_str) {
        Some("file" | "google-drive-file") => None,
        Some("attachment") => Some(json!({
            "kind": "private-conversation", "conversationId": source.get("conversationId"),
        })),
        Some("row-attachment") => Some(json!({"kind": "table", "tableId": source.get("tableId")})),
        Some("task") => Some(json!({"kind": "private-task", "taskId": source.get("taskId")})),
        _ => Some(source.clone()),
    }
}

fn kind_of(source: &Value) -> Option<&str> {
    source.get("kind").and_then(Value::as_str)
}

pub async fn skill_file_sources(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    sources: &[SourceDependency],
) -> Result<Vec<SourceDependency>, AccessError> {
    let skill_sources = qualified(schema, "tf_file_skill_sources");
    let mut checked = Vec::new();
    let mut known: HashSet<Value> = sources.iter().cloned().collect();
    let mut visited = HashSet::new();
    let mut pending: Vec<Value> = sources.to_vec();
    while !pending.is_empty() {
        let mut files = Vec::new();
        let mut documents = Vec::new();
        for source in std::mem::take(&mut pending) {
            if !visited.insert(source.clone()) {
                continue;
            }
            if visited.len() > 1000 {
                return Err(AccessError::Denied);
            }
            match kind_of(&source) {
                Some("file" | "tulipfarm-file" | "library-file") => {
                    files.push(uuid_field(&source, "fileId")?);
                }
                Some("knowledge-document") => documents.push(source),
                _ => {}
            }
        }
        if !files.is_empty() {
            let rows = tx
                .query(
                    &format!("SELECT sources FROM {skill_sources} WHERE file_id = ANY($1)"),
                    &[&files],
                )
                .await?;
            for row in rows {
                let Value::Array(dependencies) = row.try_get("sources")? else {
                    return Err(AccessError::Denied);
                };
                for dependency in dependencies {
                    if let Some(source) = checked_dependency(&dependency)
                        && known.insert(source.clone())
                    {
                        checked.push(source);
                    }
                    pending.push(dependency);
                }
            }
        }
        for nested in knowledge_sources(tx, schema, actor, &documents).await? {
            if let Some(Value::Array(items)) = nested {
                pending.extend(items);
            }
        }
    }
    Ok(checked)
}

pub async fn require_skill_file_sources(
    tx: &Transaction<'_>,
    schema: &str,
    workspace_id: Uuid,
    actor: &HumanActor,
    sources: &[SourceDependency],
) -> Result<(), AccessError> {
    let (own_rule, table_rule): (Vec<Value>, Vec<Value>) =
        sources.iter().cloned().partition(|source| {
            match source.get("kind").and_then(Value::as_str) {
                Some("private-task" | "github-personal") => true,
                Some("github-source") => source.get("investigation").is_some(),
                _ => false,
            }
        });
    require_table_sources(tx, schema, workspace_id, actor, &table_rule).await?;
    let behind_files: Vec<Value> = own_rule
        .into_iter()
        .map(|source| json!({"kind": "skill-file-source", "source": source}))
        .collect();
    require_sources_allowed(tx, schema, actor, &behind_files).await
}

pub type SourceRevision = (Uuid, String);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SkillAccess {
    pub usable: bool,
    pub deleted: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SourceAccess {
    pub agents: HashSet<SourceRevision>,
    pub skills: HashMap<SourceRevision, SkillAccess>,
}

pub async fn source_access(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    agents: &[SourceRevision],
    skills: &[SourceRevision],
) -> Result<SourceAccess, AccessError> {
    lock_authorization(tx, schema, LockMode::Read, true).await?;
    let (agents, skills) = tokio::try_join!(
        agent_access(tx, schema, actor, agents),
        skill_access(tx, schema, actor, skills, true),
    )?;
    Ok(SourceAccess { agents, skills })
}

fn split_revisions(sources: &[SourceRevision]) -> (Vec<Uuid>, Vec<&str>) {
    sources
        .iter()
        .map(|(id, revision)| (*id, revision.as_str()))
        .unzip()
}

async fn agent_access(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    agents: &[SourceRevision],
) -> Result<HashSet<SourceRevision>, AccessError> {
    if agents.is_empty() {
        return Ok(HashSet::new());
    }
    let (ids, revisions) = split_revisions(agents);
    tx.query_typed(
        &format!(
            "SELECT s.id, s.revision FROM unnest($3::uuid[], $4::text[]) s(id, revision) \
             JOIN {} a ON a.id = s.id \
             WHERE a.saved_revision IS NOT NULL \
               AND EXISTS (SELECT 1 FROM {} WHERE id = $1 AND user_id = $2 AND removed_at IS NULL) \
               AND (EXISTS (SELECT 1 FROM {} gp WHERE gp.agent_id = a.id AND gp.membership_id = $1 \
                     AND gp.permission IN ('read', 'manage')) \
                 OR EXISTS (SELECT 1 FROM {} gt JOIN {} gm ON gm.team_id = gt.team_id \
                     WHERE gt.agent_id = a.id AND gm.membership_id = $1 \
                     AND gt.permission IN ('read', 'manage'))) \
               AND EXISTS (SELECT 1 FROM {} r WHERE r.agent_id = a.id \
                     AND (r.soul_revision = s.revision OR r.definition_revision = s.revision))",
            qualified(schema, "tf_agents"),
            qualified(schema, "tf_memberships"),
            qualified(schema, "tf_agent_person_grants"),
            qualified(schema, "tf_agent_grants"),
            qualified(schema, "tf_member_teams"),
            qualified(schema, "tf_agent_saved_revisions"),
        ),
        &[
            (&actor.membership_id, Type::UUID),
            (&actor.user_id, Type::TEXT),
            (&ids, Type::UUID_ARRAY),
            (&revisions, Type::TEXT_ARRAY),
        ],
    )
    .await?
    .iter()
    .map(|row| Ok((row.try_get(0)?, row.try_get(1)?)))
    .collect()
}

async fn skill_access(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    skills: &[SourceRevision],
    reads_deleted: bool,
) -> Result<HashMap<SourceRevision, SkillAccess>, AccessError> {
    if skills.is_empty() {
        return Ok(HashMap::new());
    }
    let (ids, revisions) = split_revisions(skills);
    let deleted = if reads_deleted {
        "s.deleted_at IS NOT NULL"
    } else {
        "false"
    };
    tx.query_typed(
        &format!(
            "SELECT r.id, r.revision, s.enabled AND EXISTS ( \
                 SELECT 1 FROM {} v WHERE v.skill_id = s.id AND v.revision = r.revision), {deleted} \
             FROM unnest($3::uuid[], $4::text[]) r(id, revision) \
             JOIN {} s ON s.id = r.id \
             WHERE EXISTS (SELECT 1 FROM {} WHERE id = $1 AND user_id = $2 AND removed_at IS NULL) \
               AND (EXISTS (SELECT 1 FROM {} gp WHERE gp.skill_id = s.id AND gp.membership_id = $1 \
                     AND gp.permission IN ('read', 'manage')) \
                 OR EXISTS (SELECT 1 FROM {} gt JOIN {} gm ON gm.team_id = gt.team_id \
                     WHERE gt.skill_id = s.id AND gm.membership_id = $1 \
                     AND gt.permission IN ('read', 'manage')))",
            qualified(schema, "tf_workspace_skill_reviews"),
            qualified(schema, "tf_workspace_skills"),
            qualified(schema, "tf_memberships"),
            qualified(schema, "tf_skill_person_grants"),
            qualified(schema, "tf_skill_team_grants"),
            qualified(schema, "tf_member_teams"),
        ),
        &[
            (&actor.membership_id, Type::UUID),
            (&actor.user_id, Type::TEXT),
            (&ids, Type::UUID_ARRAY),
            (&revisions, Type::TEXT_ARRAY),
        ],
    )
    .await?
    .iter()
    .map(|row| {
        Ok((
            (row.try_get(0)?, row.try_get(1)?),
            SkillAccess {
                usable: row.try_get(2)?,
                deleted: row.try_get(3)?,
            },
        ))
    })
    .collect()
}

pub async fn require_table_sources(
    tx: &Transaction<'_>,
    schema: &str,
    workspace_id: Uuid,
    actor: &HumanActor,
    sources: &[SourceDependency],
) -> Result<(), AccessError> {
    lock_authorization(tx, schema, LockMode::Read, true).await?;
    require_no_mcp_derived(tx, sources).await?;

    let workflow_fn = qualified(schema, "tf_table_workflow_source");
    let ws_str = workspace_id.hyphenated().to_string().to_lowercase();

    let mut tables = Vec::new();
    let mut agents = Vec::new();
    let mut skills = Vec::new();
    let mut projects = Vec::new();
    let mut private_tasks = Vec::new();
    let mut attached = Vec::new();
    let mut library = Vec::new();
    let mut documents = Vec::new();
    let mut checked_by_function = Vec::new();
    let mut readable = HashMap::new();
    for source in sources {
        let Some(kind) = source.get("kind").and_then(Value::as_str) else {
            return Err(AccessError::Denied);
        };
        match kind {
            "github-personal" | "shared-slack-turn" | "skill-file-source" | "unknown"
            | "unavailable" => {
                return Err(AccessError::Denied);
            }
            "public-web" => {}
            "personal-memory" => {
                if uuid_field(source, "membershipId")? != actor.membership_id {
                    return Err(AccessError::Denied);
                }
                current_member(tx, schema, actor).await?;
            }
            "creation-team" => {
                let team_id = uuid_field(source, "teamId")?;
                let authority = source.get("authority").and_then(Value::as_str);
                if authority == Some("agent") {
                    current_member(tx, schema, actor).await?;
                    let member_teams = qualified(schema, "tf_member_teams");
                    let row = tx
                        .query_opt(
                            &format!(
                                "SELECT 1 FROM {member_teams} WHERE team_id = $1 AND membership_id = $2"
                            ),
                            &[&team_id, &actor.membership_id],
                        )
                        .await?;
                    if row.is_none() {
                        return Err(AccessError::Denied);
                    }
                } else {
                    require_table_creation(tx, schema, actor, team_id).await?;
                }
            }
            "table" | "table-rows" | "table-schema" => {
                tables.push((uuid_field(source, "tableId")?, kind == "table-schema"));
            }
            "project" => {
                if !role_reads(tx, schema, &["tf_project_members"], &mut readable).await? {
                    checked_by_function.push(source.clone());
                    continue;
                }
                projects.push(uuid_field(source, "projectId")?);
            }
            "agent-definition" => {
                agents.push((
                    uuid_field(source, "agentId")?,
                    str_field(source, "revision")?.to_owned(),
                ));
            }
            "workspace-skill" => {
                skills.push((
                    uuid_field(source, "skillId")?,
                    str_field(source, "revision")?.to_owned(),
                ));
            }
            "private-task" => {
                if !role_reads(tx, schema, &["tf_agent_tasks"], &mut readable).await? {
                    checked_by_function.push(source.clone());
                    continue;
                }
                private_tasks.push(uuid_field(source, "taskId")?);
            }
            "tulipfarm-file" => {
                if uuid_field(source, "membershipId")? != actor.membership_id {
                    return Err(AccessError::Denied);
                }
                attached.push(source.clone());
            }
            "library-file" => {
                if uuid_field(source, "membershipId")? != actor.membership_id {
                    return Err(AccessError::Denied);
                }
                library.push(source.clone());
            }
            "google-file" => {
                if uuid_field(source, "membershipId")? != actor.membership_id {
                    return Err(AccessError::Denied);
                }
                if !role_reads(
                    tx,
                    schema,
                    &["tf_conversation_parts", "tf_google_integrations"],
                    &mut readable,
                )
                .await?
                {
                    checked_by_function.push(source.clone());
                    continue;
                }
                let conversation_id = uuid_field(source, "conversationId")?;
                let file_id = str_field(source, "fileId")?;
                let integration_id = uuid_field(source, "integrationId")?;
                let account_id = str_field(source, "accountId")?;
                let generation: i32 = source
                    .get("generation")
                    .and_then(Value::as_i64)
                    .and_then(|v| i32::try_from(v).ok())
                    .ok_or(AccessError::Denied)?;
                let integration_id_str = integration_id.hyphenated().to_string();
                let parts = qualified(schema, "tf_conversation_parts");
                let messages = qualified(schema, "tf_conversation_messages");
                let conversations = qualified(schema, "tf_conversations");
                let part_row = tx
                    .query_opt(
                        &format!(
                            "SELECT 1 FROM {parts} p \
                             JOIN {messages} m ON m.id = p.message_id AND m.conversation_id = p.conversation_id \
                             JOIN {conversations} c ON c.id = p.conversation_id \
                             WHERE p.conversation_id = $1 AND p.kind = 'google-file' \
                               AND m.author_kind = 'human' AND m.membership_id = $2 AND c.project_id IS NULL \
                               AND p.google_file @> jsonb_build_object('fileId',$3::text,'integrationId',$4::text,'accountId',$5::text,'generation',$6::integer)"
                        ),
                        &[
                            &conversation_id,
                            &actor.membership_id,
                            &file_id,
                            &integration_id_str,
                            &account_id,
                            &generation,
                        ],
                    )
                    .await?;
                if part_row.is_none()
                    && !chat_erased(tx, schema, conversation_id, actor.membership_id, true).await?
                {
                    return Err(AccessError::Denied);
                }
                let gi = qualified(schema, "tf_google_integrations");
                let gg = qualified(schema, "tf_google_grants");
                let mt = qualified(schema, "tf_member_teams");
                tx.execute(
                    &format!("SELECT id FROM {gi} WHERE id = $1 FOR SHARE"),
                    &[&integration_id],
                )
                .await?;
                let scope_row = tx
                    .query_opt(
                        &format!(
                            "SELECT i.scopes FROM {gi} i \
                             WHERE i.id = $1 AND i.account_id = $2 AND i.generation = $3 AND i.status = 'connected' \
                               AND ((i.ownership = 'personal' AND i.membership_id = $4 AND i.user_id = $5) \
                                 OR (i.ownership = 'shared' AND EXISTS ( \
                                   SELECT 1 FROM {gg} g WHERE g.integration_id = i.id \
                                     AND (g.grantee = 'workspace' OR g.membership_id = $4 \
                                       OR EXISTS (SELECT 1 FROM {mt} mt WHERE mt.team_id = g.team_id AND mt.membership_id = $4)))))"
                        ),
                        &[
                            &integration_id,
                            &account_id,
                            &generation,
                            &actor.membership_id,
                            &actor.user_id,
                        ],
                    )
                    .await?;
                let Some(scope_row) = scope_row else {
                    return Err(AccessError::Denied);
                };
                let scopes: Vec<String> = scope_row.try_get("scopes")?;
                if !scopes
                    .iter()
                    .any(|s| s == "https://www.googleapis.com/auth/drive")
                {
                    return Err(AccessError::Denied);
                }
            }
            "mcp-integration" => {
                let integration_id = uuid_field(source, "integrationId")?;
                let auth_epoch: i32 = source
                    .get("authorizationEpoch")
                    .and_then(Value::as_i64)
                    .and_then(|v| i32::try_from(v).ok())
                    .ok_or(AccessError::Denied)?;
                current_member(tx, schema, actor).await?;
                if !relation_installed(tx, schema, "tf_mcp_integrations").await? {
                    return Err(AccessError::Denied);
                }
                if !role_reads(tx, schema, &["tf_mcp_integrations"], &mut readable).await? {
                    checked_by_function.push(source.clone());
                    continue;
                }
                let mcp = qualified(schema, "tf_mcp_integrations");
                let mg = qualified(schema, "tf_mcp_member_grants");
                let tg = qualified(schema, "tf_mcp_team_grants");
                let mt = qualified(schema, "tf_member_teams");
                let row = tx
                    .query_opt(
                        &format!(
                            "SELECT c.id FROM {mcp} c \
                             WHERE c.id = $1 AND c.authorization_epoch = $2 AND c.lifecycle = 'active' AND c.credential IS NOT NULL \
                               AND ((c.ownership = 'personal' AND c.owner_membership_id = $3) \
                                 OR (c.ownership = 'shared' AND (c.shared_with_workspace \
                                   OR EXISTS (SELECT 1 FROM {mg} g WHERE g.integration_id = c.id AND g.membership_id = $3) \
                                   OR EXISTS (SELECT 1 FROM {tg} g JOIN {mt} m ON m.team_id = g.team_id WHERE g.integration_id = c.id AND m.membership_id = $3)))) \
                             FOR SHARE OF c"
                        ),
                        &[&integration_id, &auth_epoch, &actor.membership_id],
                    )
                    .await?;
                if row.is_none() {
                    return Err(AccessError::Denied);
                }
            }
            "knowledge-document" => {
                if source.get("workspaceId").and_then(Value::as_str) != Some(ws_str.as_str()) {
                    return Err(AccessError::Denied);
                }
                documents.push(source.clone());
            }
            "workflow-definition" | "workflow-provider" => {
                let row = tx
                    .query_one(
                        &format!("SELECT {workflow_fn}($1,$2,$3) AS targets"),
                        &[&actor.membership_id, &actor.user_id, source],
                    )
                    .await?;
                let targets: Option<Value> = row.try_get("targets")?;
                let Some(ids) = targets
                    .as_ref()
                    .and_then(|v| v.get("tableIds"))
                    .and_then(Value::as_array)
                else {
                    return Err(AccessError::Denied);
                };
                for id_val in ids {
                    let tid = id_val
                        .as_str()
                        .and_then(|s| Uuid::parse_str(s).ok())
                        .ok_or(AccessError::Denied)?;
                    tables.push((tid, false));
                }
            }
            _ => checked_by_function.push(source.clone()),
        }
    }
    for nested in knowledge_sources(tx, schema, actor, &documents).await? {
        let Some(Value::Array(items)) = nested else {
            return Err(AccessError::Denied);
        };
        checked_by_function.extend(
            items
                .into_iter()
                .filter(|item| kind_of(item) != Some("knowledge-document")),
        );
    }
    require_attached_files(
        tx,
        schema,
        actor,
        attached,
        &mut library,
        &mut checked_by_function,
    )
    .await?;
    require_library_files(tx, schema, actor, &library).await?;
    require_sources_allowed(tx, schema, actor, &checked_by_function).await?;
    require_projects(tx, schema, actor, &projects).await?;
    require_private_tasks(tx, schema, actor, &private_tasks).await?;
    require_tables(tx, schema, actor, &tables).await?;
    let readable = agent_access(tx, schema, actor, &agents).await?;
    let usable = skill_access(tx, schema, actor, &skills, false).await?;
    if agents.iter().all(|agent| readable.contains(agent))
        && skills
            .iter()
            .all(|skill| usable.get(skill).is_some_and(|access| access.usable))
    {
        Ok(())
    } else {
        Err(AccessError::Denied)
    }
}

async fn require_tables(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    tables: &[(Uuid, bool)],
) -> Result<(), AccessError> {
    if tables.is_empty() {
        return Ok(());
    }
    let mut ids: Vec<Uuid> = tables.iter().map(|(id, _)| *id).collect();
    ids.sort_unstable();
    ids.dedup();
    let access = table_access(tx, schema, actor, &ids).await?;
    let readable = tables.iter().all(|(id, schema_only)| {
        access.get(id).is_some_and(|table| {
            table.permissions.contains(&TablePermission::RowRead)
                || (*schema_only && table.permissions.contains(&TablePermission::SchemaManage))
        })
    });
    if readable {
        Ok(())
    } else {
        Err(AccessError::Denied)
    }
}

async fn require_projects(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    projects: &[Uuid],
) -> Result<(), AccessError> {
    if projects.is_empty() {
        return Ok(());
    }
    current_member(tx, schema, actor).await?;
    let readable: bool = tx
        .query_one(
            &format!(
                "SELECT bool_and(EXISTS (SELECT 1 FROM {} p WHERE p.project_id = w.id AND p.membership_id = $1 AND p.removed_at IS NULL)) \
                 FROM unnest($2::uuid[]) AS w(id)",
                qualified(schema, "tf_project_members"),
            ),
            &[&actor.membership_id, &projects],
        )
        .await?
        .try_get(0)?;
    if readable {
        Ok(())
    } else {
        Err(AccessError::Denied)
    }
}

async fn require_private_tasks(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    tasks: &[Uuid],
) -> Result<(), AccessError> {
    if tasks.is_empty() {
        return Ok(());
    }
    current_member(tx, schema, actor).await?;
    let readable: bool = tx
        .query_one(
            &format!(
                "SELECT bool_and(EXISTS (SELECT 1 FROM {} t WHERE t.id = w.id AND t.owner_user_id = $1 AND t.owner_membership_id = $2)) \
                 FROM unnest($3::uuid[]) AS w(id)",
                qualified(schema, "tf_agent_tasks"),
            ),
            &[&actor.user_id, &actor.membership_id, &tasks],
        )
        .await?
        .try_get(0)?;
    if readable {
        Ok(())
    } else {
        Err(AccessError::Denied)
    }
}

pub async fn current_table_sources(
    tx: &Transaction<'_>,
    schema: &str,
    sources: &[SourceDependency],
) -> Result<Vec<SourceDependency>, AccessError> {
    let mut ids: Vec<Uuid> = Vec::new();
    for s in sources {
        if matches!(
            s.get("kind").and_then(Value::as_str),
            Some("table-rows" | "table-schema")
        ) && let Some(tid) = s
            .get("tableId")
            .and_then(Value::as_str)
            .and_then(|v| Uuid::parse_str(v).ok())
        {
            ids.push(tid);
        }
    }
    ids.sort();
    ids.dedup();
    if ids.is_empty() {
        return Ok(sources.to_vec());
    }
    let rows = tx
        .query(
            &format!(
                "SELECT id, applied_revision AS applied, target_revision AS target \
                 FROM {} WHERE id = ANY($1::uuid[])",
                qualified(schema, "tf_table_catalog")
            ),
            &[&ids],
        )
        .await?;
    let mut map: HashMap<Uuid, (Option<String>, String)> = HashMap::new();
    for row in rows {
        let id: Uuid = row.try_get("id")?;
        let applied: Option<String> = row.try_get("applied")?;
        let target: String = row.try_get("target")?;
        map.insert(id, (applied, target));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(sources.len());
    for source in sources {
        let mut updated = source.clone();
        if let Some(kind) = updated.get("kind").and_then(Value::as_str)
            && matches!(kind, "table-rows" | "table-schema")
            && let Some(tid) = updated
                .get("tableId")
                .and_then(Value::as_str)
                .and_then(|v| Uuid::parse_str(v).ok())
            && let Some((applied, target)) = map.get(&tid)
        {
            let rev = if kind == "table-schema" {
                Some(target.clone())
            } else {
                applied.clone()
            };
            if let (Some(r), Some(obj)) = (rev, updated.as_object_mut()) {
                obj.insert("revision".to_owned(), Value::String(r));
            }
        }
        let key = serde_json::to_string(&updated).unwrap_or_default();
        if seen.insert(key) {
            out.push(updated);
        }
    }
    Ok(out)
}

pub async fn require_table_files(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    file_ids: &[Uuid],
) -> Result<(), AccessError> {
    if file_ids.is_empty() {
        return Ok(());
    }
    if file_ids.len() > 256 {
        return Err(AccessError::Denied);
    }
    lock_authorization(tx, schema, LockMode::Read, true).await?;
    let mut unique = file_ids.to_vec();
    unique.sort();
    unique.dedup();
    let file_fn = qualified(schema, "tf_table_file_allowed");
    let rows = tx
        .query(
            &format!("SELECT id FROM unnest($3::uuid[]) AS id WHERE {file_fn}($1,$2,id)"),
            &[&actor.membership_id, &actor.user_id, &unique],
        )
        .await?;
    let mut readable = HashSet::with_capacity(rows.len());
    for row in rows {
        readable.insert(row.try_get::<_, Uuid>("id")?);
    }
    if unique.iter().any(|id| !readable.contains(id)) {
        return Err(AccessError::Denied);
    }
    Ok(())
}

pub async fn require_table_import_reference(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    conversation_id: Uuid,
    reference: &ImportReference,
) -> Result<(), AccessError> {
    lock_authorization(tx, schema, LockMode::Read, true).await?;
    let allowed: bool = match reference {
        ImportReference::File {
            attachment_id,
            content_digest,
        } => {
            if content_digest.len() != 64
                || !content_digest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                return Err(AccessError::Denied);
            }
            let att_fn = qualified(schema, "tf_table_attachment_allowed");
            tx.query_one(
                &format!("SELECT {att_fn}($1,$2,$3,$4,$5) AS allowed"),
                &[
                    &actor.membership_id,
                    &actor.user_id,
                    &conversation_id,
                    attachment_id,
                    content_digest,
                ],
            )
            .await?
            .try_get("allowed")?
        }
        ImportReference::StoredFile { file_id, .. } => {
            return require_table_files(tx, schema, actor, &[*file_id]).await;
        }
        ImportReference::Result { result_id } => {
            let res_fn = qualified(schema, "tf_table_import_result_allowed");
            tx.query_one(
                &format!("SELECT {res_fn}($1,$2,$3,$4) AS allowed"),
                &[
                    &actor.membership_id,
                    &actor.user_id,
                    &conversation_id,
                    result_id,
                ],
            )
            .await?
            .try_get("allowed")?
        }
    };
    if !allowed {
        return Err(AccessError::Denied);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio_postgres::NoTls;

    async fn connect_admin() -> Result<Option<tokio_postgres::Client>, Box<dyn std::error::Error>> {
        let Ok(url) = std::env::var("TEST_ADMIN_DATABASE_URL") else {
            return Ok(None);
        };
        let (client, connection) = tokio_postgres::connect(&url, NoTls).await?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        Ok(Some(client))
    }

    async fn catalog_scans(
        tx: &Transaction<'_>,
        schema: &str,
    ) -> Result<i64, tokio_postgres::Error> {
        tx.query_one(
            "SELECT seq_scan + COALESCE(idx_scan, 0) AS scans FROM pg_stat_xact_all_tables WHERE schemaname=$1 AND relname='tf_table_catalog'",
            &[&schema],
        )
        .await?
        .try_get("scans")
    }

    #[tokio::test]
    async fn require_table_sources_handles_creation_team_personal_memory_and_public_web()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(mut client) = connect_admin().await? else {
            return Ok(());
        };
        let suffix = Uuid::new_v4().simple().to_string();
        let schema = format!("ws_access_src_{}", &suffix[..12]);
        client
            .batch_execute(&format!(
                r#"
                CREATE SCHEMA "{schema}";
                CREATE TABLE "{schema}".tf_authorization_lock (
                    id integer PRIMARY KEY
                );
                INSERT INTO "{schema}".tf_authorization_lock (id) VALUES (1);
                CREATE TABLE "{schema}".tf_memberships (
                    id uuid PRIMARY KEY,
                    user_id text NOT NULL,
                    role text NOT NULL,
                    removed_at timestamptz
                );
                CREATE TABLE "{schema}".tf_teams (
                    id uuid PRIMARY KEY,
                    name text NOT NULL DEFAULT 'team'
                );
                CREATE TABLE "{schema}".tf_member_teams (
                    membership_id uuid NOT NULL,
                    team_id uuid NOT NULL,
                    role text NOT NULL DEFAULT 'member'
                );
                CREATE TABLE "{schema}".tf_grants (
                    team_id uuid NOT NULL,
                    asset_id uuid NOT NULL,
                    permission text NOT NULL
                );
                CREATE TABLE "{schema}".tf_table_catalog (
                    id uuid PRIMARY KEY,
                    owning_team_id uuid NOT NULL,
                    applied_revision text,
                    target_revision text NOT NULL DEFAULT ''
                );
                CREATE TABLE "{schema}".tf_projects (
                    id uuid PRIMARY KEY,
                    visibility text NOT NULL,
                    archived_at timestamptz
                );
                CREATE TABLE "{schema}".tf_project_members (
                    project_id uuid NOT NULL,
                    membership_id uuid NOT NULL,
                    removed_at timestamptz
                );
                CREATE OR REPLACE FUNCTION "{schema}".tf_table_source_allowed(uuid, text, jsonb)
                RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
                "#
            ))
            .await?;

        let workspace_id = Uuid::new_v4();
        let member_id = Uuid::new_v4();
        let other_member_id = Uuid::new_v4();
        let user_id = Uuid::new_v4().to_string();
        let team_id = Uuid::new_v4();
        let other_team_id = Uuid::new_v4();
        let table_id = Uuid::new_v4();
        let project_id = Uuid::new_v4();

        client
            .execute(
                &format!(
                    r#"INSERT INTO "{schema}".tf_memberships (id, user_id, role) VALUES ($1, $2, 'member')"#
                ),
                &[&member_id, &user_id],
            )
            .await?;
        client
            .execute(
                &format!(r#"INSERT INTO "{schema}".tf_teams (id) VALUES ($1), ($2)"#),
                &[&team_id, &other_team_id],
            )
            .await?;
        client
            .execute(
                &format!(r#"INSERT INTO "{schema}".tf_member_teams (membership_id, team_id) VALUES ($1, $2)"#),
                &[&member_id, &team_id],
            )
            .await?;
        client
            .execute(
                &format!(
                    r#"INSERT INTO "{schema}".tf_grants (team_id, asset_id, permission) VALUES ($1, $1, 'table.create'), ($1, $2, 'table.schema.manage')"#
                ),
                &[&team_id, &table_id],
            )
            .await?;
        client
            .execute(
                &format!(
                    r#"INSERT INTO "{schema}".tf_table_catalog (id, owning_team_id) VALUES ($1, $2)"#
                ),
                &[&table_id, &team_id],
            )
            .await?;
        client
            .execute(
                &format!(
                    r#"INSERT INTO "{schema}".tf_projects (id, visibility) VALUES ($1, 'private')"#
                ),
                &[&project_id],
            )
            .await?;
        client
            .execute(
                &format!(
                    r#"INSERT INTO "{schema}".tf_project_members (project_id, membership_id) VALUES ($1, $2)"#
                ),
                &[&project_id, &member_id],
            )
            .await?;

        let actor = HumanActor {
            membership_id: member_id,
            user_id,
        };

        let tx = client.transaction().await?;
        let allowed = vec![
            json!({ "kind": "public-web" }),
            json!({ "kind": "personal-memory", "membershipId": member_id }),
            json!({ "kind": "creation-team", "teamId": team_id, "authority": "table" }),
            json!({ "kind": "creation-team", "teamId": team_id, "authority": "agent" }),
            json!({ "kind": "table-schema", "tableId": table_id }),
            json!({ "kind": "project", "projectId": project_id }),
        ];
        require_table_sources(&tx, &schema, workspace_id, &actor, &allowed).await?;

        for denied_source in [
            json!({ "kind": "creation-team", "teamId": other_team_id, "authority": "table" }),
            json!({ "kind": "creation-team", "teamId": other_team_id, "authority": "agent" }),
            json!({ "kind": "personal-memory", "membershipId": other_member_id }),
            json!({ "kind": "shared-slack-turn", "conversationId": Uuid::new_v4() }),
            json!({ "kind": "github-personal", "installationId": "1" }),
        ] {
            let res = require_table_sources(
                &tx,
                &schema,
                workspace_id,
                &actor,
                std::slice::from_ref(&denied_source),
            )
            .await;
            assert!(matches!(res, Err(AccessError::Denied)));
        }
        let readable: Vec<Uuid> = (0..40).map(|_| Uuid::new_v4()).collect();
        let unreadable = Uuid::new_v4();
        tx.execute(
            &format!(
                r#"INSERT INTO "{schema}".tf_table_catalog (id, owning_team_id) SELECT id, $2 FROM unnest($1::uuid[]) id"#
            ),
            &[&readable, &team_id],
        )
        .await?;
        tx.execute(
            &format!(
                r#"INSERT INTO "{schema}".tf_grants (team_id, asset_id, permission) SELECT $2, id, 'table.row.read' FROM unnest($1::uuid[]) id"#
            ),
            &[&readable, &team_id],
        )
        .await?;
        tx.execute(
            &format!(
                r#"INSERT INTO "{schema}".tf_table_catalog (id, owning_team_id) VALUES ($1, $2)"#
            ),
            &[&unreadable, &other_team_id],
        )
        .await?;
        let rows = |ids: &[Uuid]| {
            ids.iter()
                .map(|id| json!({ "kind": "table-rows", "tableId": id }))
                .collect::<Vec<_>>()
        };
        let before = catalog_scans(&tx, &schema).await?;
        require_table_sources(&tx, &schema, workspace_id, &actor, &rows(&readable[..2])).await?;
        let two = catalog_scans(&tx, &schema).await?;
        require_table_sources(&tx, &schema, workspace_id, &actor, &rows(&readable)).await?;
        let forty = catalog_scans(&tx, &schema).await?;
        assert_eq!(forty - two, two - before);

        let mut manageable = rows(&readable);
        manageable.push(json!({ "kind": "table-schema", "tableId": table_id }));
        require_table_sources(&tx, &schema, workspace_id, &actor, &manageable).await?;
        for denied in [
            json!({ "kind": "table-rows", "tableId": table_id }),
            json!({ "kind": "table-rows", "tableId": unreadable }),
            json!({ "kind": "table-schema", "tableId": unreadable }),
            json!({ "kind": "table-rows", "tableId": Uuid::new_v4() }),
            json!({ "kind": "table-rows", "tableId": team_id }),
            json!({ "kind": "table-rows" }),
        ] {
            let mut sources = rows(&readable);
            sources.push(denied);
            let res = require_table_sources(&tx, &schema, workspace_id, &actor, &sources).await;
            assert!(matches!(res, Err(AccessError::Denied)));
        }
        tx.rollback().await?;
        client
            .batch_execute(&format!(r#"DROP SCHEMA "{schema}" CASCADE"#))
            .await?;
        Ok(())
    }
}
