//! Workspace-member linking, profile projection, access refresh, and recommendation
//! change/expiry helpers used by Governance & Invitations.
//!
//! Mirrors:
//! - `packages/workspaces/src/member-links.ts`
//! - `packages/tables/src/store.ts` (`refreshWorkspaceMemberAccess`, `projectWorkspaceMemberProfile`)
//! - `packages/workspace-storage/src/recommendations.ts`

use crate::governance_email::{canonical_email, canonical_email_sql};
use chrono::{DateTime, Utc};
use rand::RngCore;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio_postgres::GenericClient;
use tulipfarm_access::{LockMode, lock_authorization, qualified_table, quote_ident};
use uuid::Uuid;

// Built-in Workspace Members field & option IDs (packages/tables/src/workspace-members.ts)
pub const FIELD_NAME: &str = "4de907c4-8590-49f1-9c45-694e9fc36101";
pub const FIELD_PHOTO: &str = "4de907c4-8590-49f1-9c45-694e9fc36102";
pub const FIELD_CONTACT_EMAIL: &str = "4de907c4-8590-49f1-9c45-694e9fc36103";
pub const FIELD_ACCOUNT_EMAIL: &str = "4de907c4-8590-49f1-9c45-694e9fc36104";
pub const FIELD_ACTIVE: &str = "4de907c4-8590-49f1-9c45-694e9fc36105";
pub const FIELD_ACCESS: &str = "4de907c4-8590-49f1-9c45-694e9fc36106";

pub const ACCESS_NONE: &str = "9670894c-cb62-45ab-8171-4e118c5cce01";
pub const ACCESS_INVITED: &str = "9670894c-cb62-45ab-8171-4e118c5cce02";
pub const ACCESS_ACTIVE: &str = "9670894c-cb62-45ab-8171-4e118c5cce03";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemberLinkError {
    MemberUnavailable,
    MemberLinkConflict,
    MemberSelectionRequired,
    MemberTableProtected,
}

impl MemberLinkError {
    pub fn status_and_code(self) -> (u16, &'static str) {
        match self {
            Self::MemberUnavailable => (409, "member-unavailable"),
            Self::MemberLinkConflict => (409, "member-link-conflict"),
            Self::MemberSelectionRequired => (409, "member-selection-required"),
            Self::MemberTableProtected => (409, "member-table-protected"),
        }
    }
}

#[derive(Debug)]
pub enum LinkOpError {
    Domain(MemberLinkError),
    Db(tokio_postgres::Error),
}

impl From<tokio_postgres::Error> for LinkOpError {
    fn from(e: tokio_postgres::Error) -> Self {
        Self::Db(e)
    }
}

impl From<MemberLinkError> for LinkOpError {
    fn from(e: MemberLinkError) -> Self {
        Self::Domain(e)
    }
}

static LAST_HISTORY_ORDER: AtomicU64 = AtomicU64::new(0);

/// Monotonic UUIDv7 matching `historyId()` in `packages/tables/src/store.ts`.
pub fn history_id() -> Uuid {
    let now_ms = Utc::now().timestamp_millis().max(0) as u64;
    let now_order = now_ms << 12;
    let order = loop {
        let prev = LAST_HISTORY_ORDER.load(Ordering::Relaxed);
        let next = if now_order > prev {
            now_order
        } else {
            prev.saturating_add(1)
        };
        if LAST_HISTORY_ORDER
            .compare_exchange(prev, next, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            break next;
        }
    };
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    let ts_ms = order >> 12;
    bytes[0] = ((ts_ms >> 40) & 0xff) as u8;
    bytes[1] = ((ts_ms >> 32) & 0xff) as u8;
    bytes[2] = ((ts_ms >> 24) & 0xff) as u8;
    bytes[3] = ((ts_ms >> 16) & 0xff) as u8;
    bytes[4] = ((ts_ms >> 8) & 0xff) as u8;
    bytes[5] = (ts_ms & 0xff) as u8;
    bytes[6] = 0x70 | (((order >> 8) & 0x0f) as u8);
    bytes[7] = (order & 0xff) as u8;
    bytes[8] = 0x80 | (bytes[8] & 0x3f);
    Uuid::from_bytes(bytes)
}

/// Returns the built-in `workspace-members` table ID if registered in `tf_system_tables`.
pub async fn workspace_members_table_id<C: GenericClient>(
    client: &C,
    schema: &str,
) -> Result<Option<Uuid>, tokio_postgres::Error> {
    let sys = qualified_table(schema, "tf_system_tables");
    let exists = client
        .query_one("SELECT to_regclass($1)::text AS rel", &[&sys])
        .await?;
    let rel: Option<String> = exists.get("rel");
    if rel.is_none() {
        return Ok(None);
    }
    let row = client
        .query_opt(
            &format!("SELECT table_id FROM {sys} WHERE kind = 'workspace-members'"),
            &[],
        )
        .await?;
    Ok(row.map(|r| r.get("table_id")))
}

async fn lock_catalog_share<C: GenericClient>(
    client: &C,
    schema: &str,
    table_id: Uuid,
) -> Result<(), tokio_postgres::Error> {
    let cat = qualified_table(schema, "tf_table_catalog");
    client
        .query(
            &format!("SELECT id FROM {cat} WHERE id = $1 FOR SHARE"),
            &[&table_id],
        )
        .await?;
    Ok(())
}

async fn lock_identity_update<C: GenericClient>(
    client: &C,
    schema: &str,
    table_id: Uuid,
    record_id: Uuid,
) -> Result<(), tokio_postgres::Error> {
    let ids = qualified_table(schema, "tf_table_identities");
    client
        .query(
            &format!(
                "SELECT table_id, row_id FROM {ids} WHERE table_id = $1 AND row_id = $2 FOR UPDATE"
            ),
            &[&table_id, &record_id],
        )
        .await?;
    Ok(())
}

struct ActiveGeneration {
    id: Uuid,
    table_id: Uuid,
    physical_table: String,
    definition: Value,
}

async fn active_generation<C: GenericClient>(
    client: &C,
    schema: &str,
    table_id: Uuid,
) -> Result<Option<ActiveGeneration>, tokio_postgres::Error> {
    let gens = qualified_table(schema, "tf_table_generations");
    let row = client
        .query_opt(
            &format!(
                "SELECT id, table_id, physical_table, definition FROM {gens} \
                 WHERE table_id = $1 AND state = 'active' LIMIT 1"
            ),
            &[&table_id],
        )
        .await?;
    Ok(row.map(|r| ActiveGeneration {
        id: r.get("id"),
        table_id: r.get("table_id"),
        physical_table: r.get("physical_table"),
        definition: r.get("definition"),
    }))
}

fn field_column(field_id: &str) -> String {
    format!("f_{}", field_id.replace('-', ""))
}

async fn read_member_record<C: GenericClient>(
    client: &C,
    schema: &str,
    generation: &ActiveGeneration,
    record_id: Uuid,
) -> Result<Option<Map<String, Value>>, tokio_postgres::Error> {
    let phys = qualified_table(schema, &generation.physical_table);
    let ids = qualified_table(schema, "tf_table_identities");
    let Some(fields) = generation
        .definition
        .get("fields")
        .and_then(|v| v.as_array())
    else {
        return Ok(None);
    };
    let mut select_cols = vec!["r.id".to_string()];
    let mut field_meta: Vec<(String, String)> = Vec::new();
    for f in fields {
        let Some(fid) = f.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let kind = f
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or("text")
            .to_string();
        let col = quote_ident(&field_column(fid));
        select_cols.push(format!("to_jsonb(r.{col}) AS {col}"));
        field_meta.push((fid.to_string(), kind));
    }
    let sql = format!(
        "SELECT {} FROM {phys} r JOIN {ids} i ON i.table_id = $1 AND i.row_id = r.id AND i.live \
         WHERE r.id = $2",
        select_cols.join(", ")
    );
    let Some(row) = client
        .query_opt(&sql, &[&generation.table_id, &record_id])
        .await?
    else {
        return Ok(None);
    };
    let mut out = Map::new();
    for (idx, (fid, kind)) in field_meta.into_iter().enumerate() {
        let raw: Option<Value> = row.get(idx + 1);
        let wrapped = match raw {
            None | Some(Value::Null) => Value::Null,
            Some(v) => match kind.as_str() {
                "text" => json!({ "kind": "text", "value": v }),
                "boolean" => json!({ "kind": "boolean", "value": v }),
                "single-select" => json!({ "kind": "single-select", "optionId": v }),
                "number" => json!({ "kind": "number", "value": v }),
                "date" => json!({ "kind": "date", "value": v }),
                "datetime" => json!({ "kind": "datetime", "value": v }),
                "multi-select" => json!({ "kind": "multi-select", "optionIds": v }),
                "link" => json!({ "kind": "link", "recordIds": v }),
                _ => v,
            },
        };
        out.insert(fid, wrapped);
    }
    Ok(Some(out))
}

/// Checks that `member_id` exists and is live in the Workspace Members table.
pub async fn require_workspace_member<C: GenericClient>(
    client: &C,
    schema: &str,
    member_id: Uuid,
) -> Result<Uuid, LinkOpError> {
    let Some(table_id) = workspace_members_table_id(client, schema).await? else {
        return Err(LinkOpError::Domain(MemberLinkError::MemberUnavailable));
    };
    lock_catalog_share(client, schema, table_id).await?;
    lock_identity_update(client, schema, table_id, member_id).await?;
    let Some(generation) = active_generation(client, schema, table_id).await? else {
        return Err(LinkOpError::Domain(MemberLinkError::MemberUnavailable));
    };
    let row = read_member_record(client, schema, &generation, member_id).await?;
    if row.is_none() {
        return Err(LinkOpError::Domain(MemberLinkError::MemberUnavailable));
    }
    Ok(table_id)
}

/// Mirrors `requireWorkspaceMemberInvitation` in `packages/workspaces/src/member-links.ts`.
pub async fn require_workspace_member_invitation<C: GenericClient>(
    client: &C,
    schema: &str,
    member_id: Uuid,
    email: &str,
    recipient_user_ids: &[String],
) -> Result<(), LinkOpError> {
    require_workspace_member(client, schema, member_id).await?;
    let accounts = qualified_table(schema, "tf_workspace_member_accounts");
    let invitations = qualified_table(schema, "tf_invitations");
    let conflict_acct = client
        .query_opt(
            &format!(
                "SELECT 1 FROM {accounts} WHERE member_id = $1 AND NOT (user_id = ANY($2::text[]))"
            ),
            &[&member_id, &recipient_user_ids],
        )
        .await?;
    if conflict_acct.is_some() {
        return Err(LinkOpError::Domain(MemberLinkError::MemberLinkConflict));
    }
    let canon = canonical_email(email);
    let canon_sql = canonical_email_sql("email");
    let conflict_inv = client
        .query_opt(
            &format!(
                "SELECT 1 FROM {invitations} WHERE workspace_member_id = $1 \
                 AND revoked_at IS NULL AND consumed_membership_id IS NULL \
                 AND expires_at > clock_timestamp() AND {canon_sql} <> $2 LIMIT 1"
            ),
            &[&member_id, &canon],
        )
        .await?;
    if conflict_inv.is_some() {
        return Err(LinkOpError::Domain(MemberLinkError::MemberLinkConflict));
    }
    Ok(())
}

/// Mirrors `bindWorkspaceMemberAccount` in `packages/workspaces/src/member-links.ts`.
pub async fn bind_workspace_member_account<C: GenericClient>(
    client: &C,
    schema: &str,
    member_id: Uuid,
    user_id: &str,
    membership_id: Uuid,
) -> Result<(), LinkOpError> {
    let _ = lock_authorization(client, schema, LockMode::Write, true, None).await;
    let table_id = require_workspace_member(client, schema, member_id).await?;
    let accounts = qualified_table(schema, "tf_workspace_member_accounts");
    let conflicts = client
        .query_opt(
            &format!(
                "SELECT 1 FROM {accounts} \
                 WHERE (member_id = $1 AND user_id <> $2) OR (user_id = $2 AND member_id <> $1) LIMIT 1"
            ),
            &[&member_id, &user_id],
        )
        .await?;
    if conflicts.is_some() {
        return Err(LinkOpError::Domain(MemberLinkError::MemberLinkConflict));
    }
    let bound = client
        .query_opt(
            &format!(
                "INSERT INTO {accounts} AS a (member_id, table_id, user_id, membership_id) \
                 VALUES ($1, $2, $3, $4) \
                 ON CONFLICT (user_id) DO UPDATE SET membership_id = EXCLUDED.membership_id, \
                   profile_status = 'pending', profile_error = NULL, next_attempt_at = clock_timestamp() \
                 WHERE a.member_id = EXCLUDED.member_id RETURNING member_id"
            ),
            &[&member_id, &table_id, &user_id, &membership_id],
        )
        .await?;
    if bound.is_none() {
        return Err(LinkOpError::Domain(MemberLinkError::MemberLinkConflict));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn write_member_system_update<C: GenericClient>(
    client: &C,
    schema: &str,
    generation: &ActiveGeneration,
    member_id: Uuid,
    before: &Map<String, Value>,
    after: &Map<String, Value>,
    written_field_ids: &[String],
    actor_json: Value,
) -> Result<(), tokio_postgres::Error> {
    let token = Uuid::new_v4();
    let mut versions = Map::new();
    for fid in written_field_ids {
        versions.insert(fid.clone(), Value::String(token.to_string()));
    }
    let ids = qualified_table(schema, "tf_table_identities");
    let gen_versions = qualified_table(schema, "tf_table_generation_versions");
    client
        .execute(
            &format!(
                "INSERT INTO {ids} AS i (table_id, row_id, token, live, incarnation, field_versions) \
                 VALUES ($1, $2, $3, true, $3, $4) \
                 ON CONFLICT (table_id, row_id) DO UPDATE SET \
                   token = EXCLUDED.token, live = true, \
                   incarnation = CASE WHEN i.live THEN i.incarnation ELSE EXCLUDED.incarnation END, \
                   field_versions = COALESCE((SELECT v.field_versions FROM {gen_versions} v \
                     WHERE v.generation_id = $5 AND v.row_id = i.row_id AND v.base_token = i.token), i.field_versions) || EXCLUDED.field_versions, \
                   updated_at = clock_timestamp()"
            ),
            &[
                &generation.table_id,
                &member_id,
                &token,
                &Value::Object(versions),
                &generation.id,
            ],
        )
        .await?;

    // Update only the written built-in scalar columns in the physical table.
    let phys = qualified_table(schema, &generation.physical_table);
    let mut sets = vec!["token = $2".to_string()];
    let mut text_params: Vec<Option<String>> = Vec::new();
    let mut bool_params: Vec<Option<bool>> = Vec::new();
    enum ParamKind {
        Text(usize),
        Bool(usize),
    }
    let mut col_bindings: Vec<(String, ParamKind)> = Vec::new();
    for fid in written_field_ids {
        let col = quote_ident(&field_column(fid));
        let val = after.get(fid).unwrap_or(&Value::Null);
        match fid.as_str() {
            FIELD_NAME | FIELD_PHOTO | FIELD_CONTACT_EMAIL | FIELD_ACCOUNT_EMAIL => {
                let s = val
                    .get("value")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string);
                let idx = text_params.len();
                text_params.push(s);
                col_bindings.push((col, ParamKind::Text(idx)));
            }
            FIELD_ACCESS => {
                let s = val
                    .get("optionId")
                    .and_then(|v| v.as_str())
                    .map(ToString::to_string);
                let idx = text_params.len();
                text_params.push(s);
                col_bindings.push((col, ParamKind::Text(idx)));
            }
            FIELD_ACTIVE => {
                let b = val.get("value").and_then(|v| v.as_bool());
                let idx = bool_params.len();
                bool_params.push(b);
                col_bindings.push((col, ParamKind::Bool(idx)));
            }
            _ => {}
        }
    }

    let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = vec![&member_id, &token];
    for (col, kind) in &col_bindings {
        let p_idx = params.len() + 1;
        sets.push(format!("{col} = ${p_idx}"));
        match kind {
            ParamKind::Text(i) => params.push(&text_params[*i]),
            ParamKind::Bool(i) => params.push(&bool_params[*i]),
        }
    }
    client
        .execute(
            &format!("UPDATE {phys} SET {} WHERE id = $1", sets.join(", ")),
            &params,
        )
        .await?;

    let history = qualified_table(schema, "tf_table_row_history_data");
    let hid = history_id();
    let actor_str = actor_json.to_string();
    let after_str = Value::Object(after.clone()).to_string();
    let before_str = Value::Object(before.clone()).to_string();
    client
        .execute(
            &format!(
                "INSERT INTO {history} (id, table_id, row_id, generation_id, token, actor, operation, field_ids, values, before_values) \
                 VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'update', $7, $8::jsonb, $9::jsonb)"
            ),
            &[
                &hid,
                &generation.table_id,
                &member_id,
                &generation.id,
                &token,
                &actor_str,
                &written_field_ids,
                &after_str,
                &before_str,
            ],
        )
        .await?;
    Ok(())
}

/// Mirrors `refreshWorkspaceMemberAccess` in `packages/tables/src/store.ts`.
pub async fn refresh_workspace_member_access<C: GenericClient>(
    client: &C,
    schema: &str,
    member_id: Uuid,
) -> Result<&'static str, LinkOpError> {
    let _ = lock_authorization(client, schema, LockMode::Write, true, None).await;
    let Some(table_id) = workspace_members_table_id(client, schema).await? else {
        return Err(LinkOpError::Domain(MemberLinkError::MemberUnavailable));
    };
    lock_catalog_share(client, schema, table_id).await?;
    lock_identity_update(client, schema, table_id, member_id).await?;
    let Some(generation) = active_generation(client, schema, table_id).await? else {
        return Ok("not-materialized");
    };
    let Some(before) = read_member_record(client, schema, &generation, member_id).await? else {
        return Ok("not-materialized");
    };

    let accounts = qualified_table(schema, "tf_workspace_member_accounts");
    let memberships = qualified_table(schema, "tf_memberships");
    let active = client
        .query_opt(
            &format!(
                "SELECT 1 FROM {accounts} a \
                 JOIN {memberships} m ON m.id = a.membership_id AND m.user_id = a.user_id AND m.removed_at IS NULL \
                 WHERE a.member_id = $1"
            ),
            &[&member_id],
        )
        .await?
        .is_some();

    let invited = if active {
        false
    } else {
        let invitations = qualified_table(schema, "tf_invitations");
        client
            .query_opt(
                &format!(
                    "SELECT 1 FROM {invitations} \
                     WHERE workspace_member_id = $1 AND revoked_at IS NULL AND consumed_membership_id IS NULL \
                       AND expires_at > clock_timestamp() LIMIT 1"
                ),
                &[&member_id],
            )
            .await?
            .is_some()
    };

    let mut after = before.clone();
    if !active {
        after.insert(FIELD_ACCOUNT_EMAIL.to_string(), Value::Null);
    }
    let opt = if active {
        ACCESS_ACTIVE
    } else if invited {
        ACCESS_INVITED
    } else {
        ACCESS_NONE
    };
    after.insert(
        FIELD_ACCESS.to_string(),
        json!({ "kind": "single-select", "optionId": opt }),
    );

    let mut written = Vec::new();
    for fid in [FIELD_ACCOUNT_EMAIL, FIELD_ACCESS] {
        if before.get(fid) != after.get(fid) {
            written.push(fid.to_string());
        }
    }
    if written.is_empty() {
        return Ok("unchanged");
    }

    write_member_system_update(
        client,
        schema,
        &generation,
        member_id,
        &before,
        &after,
        &written,
        json!({ "kind": "system", "operation": "workspace-member-access" }),
    )
    .await?;
    Ok("applied")
}

pub struct MemberProfileInput<'a> {
    pub user_id: &'a str,
    pub revision: &'a str,
    pub name: &'a str,
    pub email: &'a str,
    pub image: Option<&'a str>,
}

/// Mirrors `projectWorkspaceMemberProfile` in `packages/tables/src/store.ts`.
pub async fn project_workspace_member_profile<C: GenericClient>(
    client: &C,
    schema: &str,
    workspace_id: Uuid,
    member_id: Uuid,
    membership_id: Uuid,
    profile: MemberProfileInput<'_>,
) -> Result<&'static str, LinkOpError> {
    let _ = lock_authorization(client, schema, LockMode::Write, true, None).await;
    let Some(table_id) = workspace_members_table_id(client, schema).await? else {
        return Err(LinkOpError::Domain(MemberLinkError::MemberUnavailable));
    };
    lock_catalog_share(client, schema, table_id).await?;
    let accounts = qualified_table(schema, "tf_workspace_member_accounts");
    let memberships = qualified_table(schema, "tf_memberships");
    let Some(link) = client
        .query_opt(
            &format!(
                "SELECT a.profile_revision::text, a.requested_revision::text, a.profile_status \
                 FROM {accounts} a \
                 JOIN {memberships} m ON m.id = a.membership_id AND m.user_id = a.user_id AND m.removed_at IS NULL \
                 WHERE a.member_id = $1 AND a.membership_id = $2 AND a.user_id = $3 FOR UPDATE OF a"
            ),
            &[&member_id, &membership_id, &profile.user_id],
        )
        .await?
    else {
        return Ok("detached");
    };
    let profile_rev: String = link.get("profile_revision");
    let requested_rev: String = link.get("requested_revision");
    let status: String = link.get("profile_status");
    let cur_rev: i64 = profile_rev.parse().unwrap_or(0);
    let req_rev: i64 = requested_rev.parse().unwrap_or(0);
    let in_rev: i64 = profile.revision.parse().unwrap_or(0);
    if cur_rev > in_rev || req_rev > in_rev {
        return Ok("stale");
    }
    if profile_rev == profile.revision && status == "current" {
        client
            .execute(
                &format!(
                    "UPDATE {accounts} SET next_attempt_at = clock_timestamp() + interval '5 minutes' \
                     WHERE member_id = $1"
                ),
                &[&member_id],
            )
            .await?;
        return Ok("unchanged");
    }

    lock_identity_update(client, schema, table_id, member_id).await?;
    let Some(generation) = active_generation(client, schema, table_id).await? else {
        return Err(LinkOpError::Domain(MemberLinkError::MemberUnavailable));
    };
    let Some(before) = read_member_record(client, schema, &generation, member_id).await? else {
        return Err(LinkOpError::Domain(MemberLinkError::MemberUnavailable));
    };

    let photo_value = if let Some(img) = profile.image {
        let digest = hex::encode(Sha256::digest(img.as_bytes()));
        let images = qualified_table(schema, "tf_workspace_member_images");
        client
            .execute(
                &format!(
                    "INSERT INTO {images} (member_id, table_id, digest, image) \
                     VALUES ($1, $2, $3, $4) ON CONFLICT (member_id, digest) DO NOTHING"
                ),
                &[&member_id, &table_id, &digest, &img],
            )
            .await?;
        json!({
            "kind": "text",
            "value": format!("/v1/workspaces/{workspace_id}/workspace-members/{member_id}/photos/{digest}")
        })
    } else {
        Value::Null
    };

    let mut after = before.clone();
    if after.get(FIELD_CONTACT_EMAIL).is_none_or(Value::is_null) {
        after.insert(
            FIELD_CONTACT_EMAIL.to_string(),
            json!({ "kind": "text", "value": profile.email }),
        );
    }
    if after.get(FIELD_ACTIVE).is_none_or(Value::is_null) {
        after.insert(
            FIELD_ACTIVE.to_string(),
            json!({ "kind": "boolean", "value": true }),
        );
    }
    after.insert(
        FIELD_NAME.to_string(),
        json!({ "kind": "text", "value": profile.name }),
    );
    after.insert(FIELD_PHOTO.to_string(), photo_value);
    after.insert(
        FIELD_ACCOUNT_EMAIL.to_string(),
        json!({ "kind": "text", "value": profile.email }),
    );
    after.insert(
        FIELD_ACCESS.to_string(),
        json!({ "kind": "single-select", "optionId": ACCESS_ACTIVE }),
    );

    let mut written = Vec::new();
    for fid in [
        FIELD_NAME,
        FIELD_PHOTO,
        FIELD_CONTACT_EMAIL,
        FIELD_ACCOUNT_EMAIL,
        FIELD_ACTIVE,
        FIELD_ACCESS,
    ] {
        if before.get(fid) != after.get(fid) {
            written.push(fid.to_string());
        }
    }

    if !written.is_empty() {
        write_member_system_update(
            client,
            schema,
            &generation,
            member_id,
            &before,
            &after,
            &written,
            json!({
                "kind": "system",
                "operation": "workspace-member-profile",
                "membershipId": membership_id,
                "revision": profile.revision,
            }),
        )
        .await?;
    }

    client
        .execute(
            &format!(
                "UPDATE {accounts} \
                 SET profile_revision = $2, profile_status = 'current', profile_error = NULL, \
                     projected_at = clock_timestamp(), next_attempt_at = clock_timestamp() + interval '5 minutes' \
                 WHERE member_id = $1"
            ),
            &[&member_id, &in_rev],
        )
        .await?;

    Ok(if written.is_empty() {
        "unchanged"
    } else {
        "applied"
    })
}

/// Mirrors `recordRecommendationChange` in `packages/workspace-storage/src/recommendations.ts`.
pub async fn record_recommendation_change<C: GenericClient>(
    client: &C,
    schema: &str,
    common_version: i32,
    kind: &str,
    source_id: &str,
    membership_ids: &[Uuid],
    invalidate: bool,
) -> Result<(), tokio_postgres::Error> {
    if common_version < 1 {
        return Ok(());
    }
    let fn_name = qualified_table(schema, "record_recommendation_change");
    let unique: Vec<Uuid> = membership_ids
        .iter()
        .copied()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let id = Uuid::new_v4();
    client
        .query_one(
            &format!("SELECT {fn_name}($1, $2, $3, $4, $5) AS recorded"),
            &[&id, &kind, &source_id, &unique, &invalidate],
        )
        .await?;
    Ok(())
}

/// Mirrors `activeRecommendationMembers` in `packages/workspace-storage/src/recommendations.ts`.
pub async fn active_recommendation_members<C: GenericClient>(
    client: &C,
    schema: &str,
) -> Result<Vec<Uuid>, tokio_postgres::Error> {
    let memberships = qualified_table(schema, "tf_memberships");
    let rows = client
        .query(
            &format!("SELECT id FROM {memberships} WHERE removed_at IS NULL ORDER BY id"),
            &[],
        )
        .await?;
    Ok(rows.iter().map(|r| r.get("id")).collect())
}

/// Mirrors `scheduleRecommendationExpiry` in `packages/workspace-storage/src/recommendations.ts`.
pub async fn schedule_recommendation_expiry<C: GenericClient>(
    client: &C,
    schema: &str,
    common_version: i32,
    invitation_id: Uuid,
    expires_at: DateTime<Utc>,
) -> Result<(), tokio_postgres::Error> {
    if common_version < 1 {
        return Ok(());
    }
    let expiries = qualified_table(schema, "tf_recommendation_expiries");
    client
        .execute(
            &format!(
                "INSERT INTO {expiries} (invitation_id, expires_at) VALUES ($1, $2) \
                 ON CONFLICT (invitation_id) DO UPDATE SET expires_at = EXCLUDED.expires_at, delivered_at = NULL \
                 WHERE {expiries}.expires_at <> EXCLUDED.expires_at"
            ),
            &[&invitation_id, &expires_at],
        )
        .await?;
    Ok(())
}
