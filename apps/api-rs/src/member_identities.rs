//! Member external identities (verified OAuth/webhook links + manual handles).
//!
//! Exact parity with `packages/integrations/src/member-identities.ts`.

use std::collections::HashSet;
use std::sync::LazyLock;

use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use regex::Regex;
use serde::Serialize;
use tokio_postgres::GenericClient;
use tulipfarm_access::qualified_table;
use uuid::Uuid;

pub const MEMBER_IDENTITIES_VERSION: i32 = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemberIdentityErrorCode {
    ProviderInvalid,
    ScopeInvalid,
    HandleInvalid,
    ExternalIdInvalid,
    DisplayNameInvalid,
    ManualNotAllowed,
    IdentityIncomplete,
    IdentityClaimed,
    IdentityNotFound,
    MemberNotFound,
    Unsupported,
}

impl MemberIdentityErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ProviderInvalid => "provider-invalid",
            Self::ScopeInvalid => "scope-invalid",
            Self::HandleInvalid => "handle-invalid",
            Self::ExternalIdInvalid => "external-id-invalid",
            Self::DisplayNameInvalid => "display-name-invalid",
            Self::ManualNotAllowed => "manual-not-allowed",
            Self::IdentityIncomplete => "identity-incomplete",
            Self::IdentityClaimed => "identity-claimed",
            Self::IdentityNotFound => "identity-not-found",
            Self::MemberNotFound => "member-not-found",
            Self::Unsupported => "unsupported",
        }
    }

    pub fn status(self) -> StatusCode {
        match self {
            Self::ProviderInvalid
            | Self::ScopeInvalid
            | Self::HandleInvalid
            | Self::ExternalIdInvalid
            | Self::DisplayNameInvalid
            | Self::ManualNotAllowed
            | Self::IdentityIncomplete => StatusCode::BAD_REQUEST,
            Self::IdentityClaimed => StatusCode::CONFLICT,
            Self::IdentityNotFound | Self::MemberNotFound => StatusCode::NOT_FOUND,
            Self::Unsupported => StatusCode::SERVICE_UNAVAILABLE,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum MemberIdentityError {
    #[error("Member identity {}", .0.as_str())]
    Domain(MemberIdentityErrorCode),
    #[error("database error: {0}")]
    Db(#[from] tokio_postgres::Error),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityProviderInfo {
    pub id: &'static str,
    pub label: &'static str,
    pub default_scope: Option<&'static str>,
    pub handle_prefix: Option<&'static str>,
    pub supports_manual: bool,
}

pub const IDENTITY_PROVIDER_LIST: &[IdentityProviderInfo] = &[
    IdentityProviderInfo {
        id: "github",
        label: "GitHub",
        default_scope: Some("github.com"),
        handle_prefix: Some("@"),
        supports_manual: true,
    },
    IdentityProviderInfo {
        id: "slack",
        label: "Slack",
        default_scope: None,
        handle_prefix: Some("@"),
        supports_manual: true,
    },
    IdentityProviderInfo {
        id: "google",
        label: "Google",
        default_scope: Some("accounts.google.com"),
        handle_prefix: None,
        supports_manual: false,
    },
    IdentityProviderInfo {
        id: "atlassian",
        label: "Atlassian",
        default_scope: Some("atlassian.com"),
        handle_prefix: None,
        supports_manual: true,
    },
    IdentityProviderInfo {
        id: "trello",
        label: "Trello",
        default_scope: Some("trello.com"),
        handle_prefix: Some("@"),
        supports_manual: true,
    },
    IdentityProviderInfo {
        id: "discord",
        label: "Discord",
        default_scope: Some("discord.com"),
        handle_prefix: Some("@"),
        supports_manual: true,
    },
    IdentityProviderInfo {
        id: "telegram",
        label: "Telegram",
        default_scope: Some("telegram.org"),
        handle_prefix: Some("@"),
        supports_manual: true,
    },
    IdentityProviderInfo {
        id: "teams",
        label: "Microsoft Teams",
        default_scope: Some("teams.microsoft.com"),
        handle_prefix: None,
        supports_manual: true,
    },
    IdentityProviderInfo {
        id: "linear",
        label: "Linear",
        default_scope: Some("linear.app"),
        handle_prefix: Some("@"),
        supports_manual: true,
    },
    IdentityProviderInfo {
        id: "x",
        label: "X",
        default_scope: Some("x.com"),
        handle_prefix: Some("@"),
        supports_manual: true,
    },
    IdentityProviderInfo {
        id: "linkedin",
        label: "LinkedIn",
        default_scope: Some("linkedin.com"),
        handle_prefix: None,
        supports_manual: true,
    },
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberIdentity {
    pub id: Option<Uuid>,
    pub member_id: Uuid,
    pub membership_id: Option<Uuid>,
    pub provider: String,
    pub provider_label: String,
    pub scope: String,
    pub external_id: Option<String>,
    pub handle: Option<String>,
    pub display_name: Option<String>,
    pub aliases: Vec<String>,
    pub trust: String,
    pub conflict: Option<&'static str>,
    pub profile_url: Option<String>,
    pub mention: Option<String>,
    pub updated_at: Option<String>,
}

static PROVIDER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9-]{0,31}$").expect("valid regex"));
static SCOPE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$").expect("valid regex"));
static EXTERNAL_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\x21-\x7e]{1,128}$").expect("valid regex"));

fn has_control_char(s: &str) -> bool {
    s.chars().any(|c| c.is_control())
}

fn is_valid_handle(handle: &str) -> bool {
    let count = handle.chars().count();
    if count == 0 || count > 128 {
        return false;
    }
    let mut chars = handle.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if first == '@' || first.is_whitespace() || first.is_control() {
        return false;
    }
    !chars.any(|c| c.is_whitespace() || c.is_control())
}

fn encode_uri_component(input: &str) -> String {
    // Matches JS `encodeURIComponent` unescaped set: A-Z a-z 0-9 - _ . ! ~ * ' ( )
    const JS_URI_COMPONENT: &percent_encoding::AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    utf8_percent_encode(input, JS_URI_COMPONENT).to_string()
}

fn provider_label(provider: &str) -> String {
    if let Some(known) = IDENTITY_PROVIDER_LIST.iter().find(|p| p.id == provider) {
        return known.label.to_owned();
    }
    provider
        .split('-')
        .filter(|w| !w.is_empty())
        .map(|w| {
            let mut chars = w.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn provider_default_scope(provider: &str) -> Option<&'static str> {
    if let Some(known) = IDENTITY_PROVIDER_LIST.iter().find(|p| p.id == provider) {
        known.default_scope
    } else {
        None
    }
}

fn provider_supports_manual(provider: &str) -> bool {
    IDENTITY_PROVIDER_LIST
        .iter()
        .find(|p| p.id == provider)
        .map(|p| p.supports_manual)
        .unwrap_or(true)
}

pub fn format_external_mention(
    provider: &str,
    external_id: Option<&str>,
    handle: Option<&str>,
) -> Option<String> {
    let at = |h: Option<&str>| h.map(|v| format!("@{v}"));
    let user_mention = || {
        external_id
            .map(|id| format!("<@{id}>"))
            .or_else(|| at(handle))
    };
    match provider {
        "github" | "atlassian" | "trello" | "telegram" | "teams" | "linear" | "x" => at(handle),
        "slack" | "discord" => user_mention(),
        "google" => handle.map(ToOwned::to_owned),
        "linkedin" => None,
        _ => handle.map(ToOwned::to_owned),
    }
}

pub fn external_profile_url(provider: &str, handle: Option<&str>) -> Option<String> {
    let h = handle?;
    let base = match provider {
        "github" => "https://github.com/",
        "trello" => "https://trello.com/",
        "telegram" => "https://t.me/",
        "x" => "https://x.com/",
        "linkedin" => "https://www.linkedin.com/in/",
        _ => return None,
    };
    Some(format!("{base}{}", encode_uri_component(h)))
}

pub fn normalize_external_provider(raw: &str) -> Result<String, MemberIdentityError> {
    let provider = raw.trim().to_ascii_lowercase();
    if !PROVIDER_RE.is_match(&provider) {
        return Err(MemberIdentityError::Domain(
            MemberIdentityErrorCode::ProviderInvalid,
        ));
    }
    Ok(provider)
}

pub fn normalize_external_scope(
    provider: &str,
    raw: Option<&str>,
    workspace_scope: Option<&str>,
) -> Result<String, MemberIdentityError> {
    let scope = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| provider_default_scope(provider))
        .or_else(|| workspace_scope.map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or(provider);
    if !SCOPE_RE.is_match(scope) {
        return Err(MemberIdentityError::Domain(
            MemberIdentityErrorCode::ScopeInvalid,
        ));
    }
    Ok(scope.to_owned())
}

pub fn normalize_external_handle(provider: &str, raw: &str) -> Result<String, MemberIdentityError> {
    let _ = normalize_external_provider(provider)?;
    let trimmed = raw.trim();
    let handle = trimmed.strip_prefix('@').unwrap_or(trimmed);
    if !is_valid_handle(handle) {
        return Err(MemberIdentityError::Domain(
            MemberIdentityErrorCode::HandleInvalid,
        ));
    }
    Ok(handle.to_owned())
}

pub fn normalize_external_id(raw: &str) -> Result<String, MemberIdentityError> {
    let external_id = raw.trim();
    if !EXTERNAL_ID_RE.is_match(external_id) {
        return Err(MemberIdentityError::Domain(
            MemberIdentityErrorCode::ExternalIdInvalid,
        ));
    }
    Ok(external_id.to_owned())
}

fn normalize_display_name(raw: &str) -> Result<String, MemberIdentityError> {
    let name = raw.trim();
    if name.chars().count() > 200 || has_control_char(name) {
        return Err(MemberIdentityError::Domain(
            MemberIdentityErrorCode::DisplayNameInvalid,
        ));
    }
    Ok(name.to_owned())
}

fn parsed_opt<F>(value: Option<&str>, parse: F) -> Result<Option<String>, MemberIdentityError>
where
    F: FnOnce(&str) -> Result<String, MemberIdentityError>,
{
    match value.map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => Ok(Some(parse(v)?)),
        None => Ok(None),
    }
}

pub fn has_member_identities(common_version: i32) -> bool {
    common_version >= MEMBER_IDENTITIES_VERSION
}

fn require_member_identities(common_version: i32) -> Result<(), MemberIdentityError> {
    if !has_member_identities(common_version) {
        return Err(MemberIdentityError::Domain(
            MemberIdentityErrorCode::Unsupported,
        ));
    }
    Ok(())
}

fn live_manual_sql(schema: &str) -> String {
    let handles = qualified_table(schema, "tf_member_external_handles");
    let identities = qualified_table(schema, "tf_table_identities");
    let accounts = qualified_table(schema, "tf_workspace_member_accounts");
    let memberships = qualified_table(schema, "tf_memberships");
    format!(
        "{handles} h \
         JOIN {identities} ti ON ti.table_id = h.table_id AND ti.row_id = h.member_id AND ti.live \
         LEFT JOIN ({accounts} a JOIN {memberships} m ON m.id = a.membership_id AND m.user_id = a.user_id \
           AND m.removed_at IS NULL) ON a.member_id = h.member_id"
    )
}

fn identity_rows_sql(schema: &str, filter: &str, tail: &str) -> String {
    let links = qualified_table(schema, "tf_member_verified_links");
    let observations = qualified_table(schema, "tf_member_external_handle_observations");
    let live_manual = live_manual_sql(schema);
    format!(
        "WITH verified AS ( \
           SELECT DISTINCT ON (v.member_id, v.provider, v.scope, v.external_id, v.handle) \
             NULL::uuid AS id, v.member_id, v.membership_id, v.provider, v.scope, v.external_id, v.handle, v.display_name, \
             'verified'::text AS trust, false AS verified_elsewhere, NULL::timestamptz AS updated_at, \
             ARRAY( \
               SELECT seen.handle FROM ( \
                 SELECT DISTINCT ON (lower(s.handle)) s.handle, s.observed_at FROM ( \
                   SELECT o.handle, o.observed_at FROM {observations} o \
                   WHERE o.provider = v.provider AND o.scope = v.scope AND o.external_id = v.external_id \
                   UNION ALL \
                   SELECT v.fallback_handle, '-infinity'::timestamptz WHERE v.fallback_handle IS NOT NULL \
                 ) s \
                 WHERE lower(s.handle) IS DISTINCT FROM lower(v.handle) \
                 ORDER BY lower(s.handle), s.observed_at DESC \
               ) seen ORDER BY seen.observed_at DESC, seen.handle \
             ) AS aliases \
           FROM {links} v \
           ORDER BY v.member_id, v.provider, v.scope, v.external_id, v.handle, v.membership_id \
         ), manual AS ( \
           SELECT h.id, h.member_id, m.id AS membership_id, h.provider, h.scope, h.external_id, h.handle, h.display_name, \
             'manual'::text AS trust, \
             EXISTS (SELECT 1 FROM {links} v WHERE v.provider = h.provider AND v.scope = h.scope \
               AND v.external_id = h.external_id AND v.member_id <> h.member_id) AS verified_elsewhere, \
             h.updated_at, '{{}}'::text[] AS aliases \
           FROM {live_manual} \
         ), identities AS ( \
           SELECT * FROM verified UNION ALL SELECT * FROM manual \
         ) \
         SELECT i.* FROM identities i WHERE {filter} {tail}"
    )
}

const LIST_ORDER: &str = "i.member_id, i.provider, i.trust DESC, i.scope, lower(i.handle) NULLS LAST, i.external_id NULLS LAST, i.id";

fn row_to_identity(row: &tokio_postgres::Row) -> MemberIdentity {
    let provider: String = row.get("provider");
    let external_id: Option<String> = row.get("external_id");
    let handle: Option<String> = row.get("handle");
    let verified_elsewhere: bool = row.get("verified_elsewhere");
    let updated_at: Option<DateTime<Utc>> = row.get("updated_at");
    MemberIdentity {
        id: row.get("id"),
        member_id: row.get("member_id"),
        membership_id: row.get("membership_id"),
        provider_label: provider_label(&provider),
        profile_url: external_profile_url(&provider, handle.as_deref()),
        mention: format_external_mention(&provider, external_id.as_deref(), handle.as_deref()),
        provider,
        scope: row.get("scope"),
        external_id,
        handle,
        display_name: row.get("display_name"),
        aliases: row.get("aliases"),
        trust: row.get("trust"),
        conflict: if verified_elsewhere {
            Some("verified-elsewhere")
        } else {
            None
        },
        updated_at: updated_at.map(|ts| ts.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
    }
}

pub async fn list_member_identities<C: GenericClient>(
    client: &C,
    schema: &str,
    common_version: i32,
    member_id: Uuid,
) -> Result<Vec<MemberIdentity>, MemberIdentityError> {
    if !has_member_identities(common_version) {
        return Ok(Vec::new());
    }
    let ids = vec![member_id];
    let sql = identity_rows_sql(
        schema,
        "i.member_id = ANY($1::uuid[])",
        &format!("ORDER BY {LIST_ORDER}"),
    );
    let rows = client.query(&sql, &[&ids]).await?;
    Ok(rows.iter().map(row_to_identity).collect())
}

pub async fn search_member_identities<C: GenericClient>(
    client: &C,
    schema: &str,
    common_version: i32,
    needle: &str,
    provider_filter: Option<&str>,
    limit: i64,
) -> Result<Vec<MemberIdentity>, MemberIdentityError> {
    let term = needle.trim().strip_prefix('@').unwrap_or(needle.trim());
    if !has_member_identities(common_version) || term.is_empty() {
        return Ok(Vec::new());
    }
    let provider = match provider_filter {
        Some(p) => Some(normalize_external_provider(p)?),
        None => None,
    };
    let clamped_limit = limit.clamp(1, 100);
    let escaped = term
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    let pattern = format!("%{escaped}%");
    let like = |col: &str| format!("lower({col}) LIKE lower($1) ESCAPE '\\'");
    let filter = format!(
        "($2::text IS NULL OR i.provider = $2) AND ({} OR {} OR {} OR EXISTS (SELECT 1 FROM unnest(i.aliases) alias WHERE {}))",
        like("i.handle"),
        like("i.external_id"),
        like("i.display_name"),
        like("alias"),
    );
    let tail = format!(
        "ORDER BY (lower(i.handle) = lower($3) OR lower(i.external_id) = lower($3)) DESC, {LIST_ORDER} LIMIT $4"
    );
    let sql = identity_rows_sql(schema, &filter, &tail);
    let rows = client
        .query(&sql, &[&pattern, &provider, &term, &clamped_limit])
        .await?;
    Ok(rows.iter().map(row_to_identity).collect())
}

struct ClaimCheck<'a> {
    existing_id: Option<Uuid>,
    member_id: Uuid,
    provider: &'a str,
    scope: &'a str,
    external_id: Option<&'a str>,
    handle: Option<&'a str>,
}

async fn assert_unclaimed<C: GenericClient>(
    client: &C,
    schema: &str,
    check: ClaimCheck<'_>,
) -> Result<(), MemberIdentityError> {
    let links = qualified_table(schema, "tf_member_verified_links");
    let handles = qualified_table(schema, "tf_member_external_handles");
    let identities = qualified_table(schema, "tf_table_identities");
    let sql = format!(
        "SELECT EXISTS (SELECT 1 FROM {links} WHERE provider = $1 AND scope = $2 AND external_id = $3::text) \
           OR EXISTS (SELECT 1 FROM {handles} h \
             JOIN {identities} ti ON ti.table_id = h.table_id AND ti.row_id = h.member_id AND ti.live \
             WHERE h.provider = $1 AND h.scope = $2 AND h.external_id = $3::text AND h.id IS DISTINCT FROM $6::uuid) \
           OR EXISTS (SELECT 1 FROM {handles} h \
             JOIN {identities} ti ON ti.table_id = h.table_id AND ti.row_id = h.member_id AND ti.live \
             WHERE h.member_id = $4 AND h.provider = $1 AND h.scope = $2 \
             AND h.handle_key = lower($5::text) AND h.id IS DISTINCT FROM $6::uuid) AS claimed"
    );
    let row = client
        .query_one(
            &sql,
            &[
                &check.provider,
                &check.scope,
                &check.external_id,
                &check.member_id,
                &check.handle,
                &check.existing_id,
            ],
        )
        .await?;
    let claimed: bool = row.get("claimed");
    if claimed {
        return Err(MemberIdentityError::Domain(
            MemberIdentityErrorCode::IdentityClaimed,
        ));
    }
    Ok(())
}

fn map_unique_violation(err: tokio_postgres::Error) -> MemberIdentityError {
    if err
        .code()
        .is_some_and(|c| c == &tokio_postgres::error::SqlState::UNIQUE_VIOLATION)
    {
        MemberIdentityError::Domain(MemberIdentityErrorCode::IdentityClaimed)
    } else {
        MemberIdentityError::Db(err)
    }
}

async fn fetch_manual_identity<C: GenericClient>(
    client: &C,
    schema: &str,
    id: Uuid,
) -> Result<MemberIdentity, MemberIdentityError> {
    let sql = identity_rows_sql(schema, "i.id = $1", "");
    let row = client
        .query_opt(&sql, &[&id])
        .await?
        .ok_or(MemberIdentityError::Domain(
            MemberIdentityErrorCode::IdentityNotFound,
        ))?;
    Ok(row_to_identity(&row))
}

pub struct AddManualIdentityInput<'a> {
    pub table_id: Uuid,
    pub member_id: Uuid,
    pub created_by_membership_id: Uuid,
    pub provider: &'a str,
    pub scope: Option<&'a str>,
    pub external_id: Option<&'a str>,
    pub handle: Option<&'a str>,
    pub display_name: Option<&'a str>,
}

pub async fn add_manual_member_identity<C: GenericClient>(
    client: &C,
    schema: &str,
    common_version: i32,
    input: AddManualIdentityInput<'_>,
) -> Result<MemberIdentity, MemberIdentityError> {
    require_member_identities(common_version)?;
    let provider = normalize_external_provider(input.provider)?;
    if !provider_supports_manual(&provider) {
        return Err(MemberIdentityError::Domain(
            MemberIdentityErrorCode::ManualNotAllowed,
        ));
    }

    let slack_team: Option<String> = if provider == "slack"
        && input
            .scope
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
    {
        let slack_inst = qualified_table(schema, "tf_slack_installations");
        client
            .query_opt(
                &format!(
                    "SELECT team_id FROM {slack_inst} WHERE state IN ('active', 'scope-missing') \
                     ORDER BY created_at DESC LIMIT 1"
                ),
                &[],
            )
            .await?
            .map(|r| r.get("team_id"))
    } else {
        None
    };

    let scope = normalize_external_scope(&provider, input.scope, slack_team.as_deref())?;
    let external_id = parsed_opt(input.external_id, normalize_external_id)?;
    let handle = parsed_opt(input.handle, |raw| {
        normalize_external_handle(&provider, raw)
    })?;
    let display_name = parsed_opt(input.display_name, normalize_display_name)?;
    if external_id.is_none() && handle.is_none() {
        return Err(MemberIdentityError::Domain(
            MemberIdentityErrorCode::IdentityIncomplete,
        ));
    }

    let sys_tables = qualified_table(schema, "tf_system_tables");
    let identities = qualified_table(schema, "tf_table_identities");
    let member = client
        .query_opt(
            &format!(
                "SELECT 1 FROM {sys_tables} s JOIN {identities} ti ON ti.table_id = s.table_id \
                 WHERE s.kind = 'workspace-members' AND s.table_id = $1 AND ti.row_id = $2 AND ti.live \
                 FOR SHARE OF ti"
            ),
            &[&input.table_id, &input.member_id],
        )
        .await?;
    if member.is_none() {
        return Err(MemberIdentityError::Domain(
            MemberIdentityErrorCode::MemberNotFound,
        ));
    }

    assert_unclaimed(
        client,
        schema,
        ClaimCheck {
            existing_id: None,
            member_id: input.member_id,
            provider: &provider,
            scope: &scope,
            external_id: external_id.as_deref(),
            handle: handle.as_deref(),
        },
    )
    .await?;

    let handles = qualified_table(schema, "tf_member_external_handles");
    let inserted = client
        .query_one(
            &format!(
                "INSERT INTO {handles} (table_id, member_id, provider, scope, external_id, handle, display_name, created_by_membership_id) \
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id"
            ),
            &[
                &input.table_id,
                &input.member_id,
                &provider,
                &scope,
                &external_id,
                &handle,
                &display_name,
                &input.created_by_membership_id,
            ],
        )
        .await
        .map_err(map_unique_violation)?;
    let id: Uuid = inserted.get("id");
    fetch_manual_identity(client, schema, id).await
}

pub struct UpdateManualIdentityInput<'a> {
    pub member_id: Uuid,
    pub identity_id: Uuid,
    pub external_id: Option<Option<&'a str>>,
    pub handle: Option<Option<&'a str>>,
    pub display_name: Option<Option<&'a str>>,
}

pub async fn update_manual_member_identity<C: GenericClient>(
    client: &C,
    schema: &str,
    common_version: i32,
    input: UpdateManualIdentityInput<'_>,
) -> Result<MemberIdentity, MemberIdentityError> {
    require_member_identities(common_version)?;
    let live_manual = live_manual_sql(schema);
    let current = client
        .query_opt(
            &format!(
                "SELECT h.provider, h.scope, h.external_id, h.handle, h.display_name FROM {live_manual} \
                 WHERE h.id = $1 AND h.member_id = $2 FOR UPDATE OF h"
            ),
            &[&input.identity_id, &input.member_id],
        )
        .await?
        .ok_or(MemberIdentityError::Domain(
            MemberIdentityErrorCode::IdentityNotFound,
        ))?;

    let provider: String = current.get("provider");
    let scope: String = current.get("scope");
    let existing_ext: Option<String> = current.get("external_id");
    let existing_handle: Option<String> = current.get("handle");
    let existing_display: Option<String> = current.get("display_name");

    let external_id = match input.external_id {
        None => existing_ext,
        Some(v) => parsed_opt(v, normalize_external_id)?,
    };
    let handle = match input.handle {
        None => existing_handle,
        Some(v) => parsed_opt(v, |raw| normalize_external_handle(&provider, raw))?,
    };
    let display_name = match input.display_name {
        None => existing_display,
        Some(v) => parsed_opt(v, normalize_display_name)?,
    };

    if external_id.is_none() && handle.is_none() {
        return Err(MemberIdentityError::Domain(
            MemberIdentityErrorCode::IdentityIncomplete,
        ));
    }

    assert_unclaimed(
        client,
        schema,
        ClaimCheck {
            existing_id: Some(input.identity_id),
            member_id: input.member_id,
            provider: &provider,
            scope: &scope,
            external_id: external_id.as_deref(),
            handle: handle.as_deref(),
        },
    )
    .await?;

    let handles = qualified_table(schema, "tf_member_external_handles");
    client
        .execute(
            &format!(
                "UPDATE {handles} SET external_id = $2, handle = $3, display_name = $4, updated_at = clock_timestamp() \
                 WHERE id = $1"
            ),
            &[&input.identity_id, &external_id, &handle, &display_name],
        )
        .await
        .map_err(map_unique_violation)?;
    fetch_manual_identity(client, schema, input.identity_id).await
}

pub async fn remove_manual_member_identity<C: GenericClient>(
    client: &C,
    schema: &str,
    common_version: i32,
    member_id: Uuid,
    identity_id: Uuid,
) -> Result<(), MemberIdentityError> {
    require_member_identities(common_version)?;
    let handles = qualified_table(schema, "tf_member_external_handles");
    let deleted = client
        .execute(
            &format!("DELETE FROM {handles} WHERE id = $1 AND member_id = $2"),
            &[&identity_id, &member_id],
        )
        .await?;
    if deleted == 0 {
        return Err(MemberIdentityError::Domain(
            MemberIdentityErrorCode::IdentityNotFound,
        ));
    }
    Ok(())
}

/// Deduplicates a slice of UUIDs preserving order.
#[allow(dead_code)]
pub fn dedup_uuids(ids: &[Uuid]) -> Vec<Uuid> {
    let mut seen = HashSet::new();
    ids.iter().copied().filter(|id| seen.insert(*id)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_providers_scopes_handles_and_external_ids() {
        assert_eq!(normalize_external_provider(" GitHub ").unwrap(), "github");
        assert!(normalize_external_provider("1bad").is_err());

        assert_eq!(
            normalize_external_scope("github", None, None).unwrap(),
            "github.com"
        );
        assert_eq!(
            normalize_external_scope("slack", None, Some("T12345")).unwrap(),
            "T12345"
        );
        assert_eq!(
            normalize_external_scope("slack", None, None).unwrap(),
            "slack"
        );

        assert_eq!(
            normalize_external_handle("github", " @octocat ").unwrap(),
            "octocat"
        );
        assert!(normalize_external_handle("github", "@@bad").is_err());
        assert!(normalize_external_handle("github", "has space").is_err());

        assert_eq!(normalize_external_id(" U12345 ").unwrap(), "U12345");
        assert!(normalize_external_id("bad id").is_err());
    }

    #[test]
    fn formats_mentions_and_profile_urls() {
        assert_eq!(
            format_external_mention("slack", Some("U123"), Some("alice")).as_deref(),
            Some("<@U123>")
        );
        assert_eq!(
            format_external_mention("slack", None, Some("alice")).as_deref(),
            Some("@alice")
        );
        assert_eq!(
            format_external_mention("github", None, Some("octocat")).as_deref(),
            Some("@octocat")
        );
        assert_eq!(
            external_profile_url("github", Some("octocat")).as_deref(),
            Some("https://github.com/octocat")
        );
        assert_eq!(
            external_profile_url("linkedin", Some("jane-doe")).as_deref(),
            Some("https://www.linkedin.com/in/jane-doe")
        );
        assert_eq!(external_profile_url("slack", Some("alice")), None);
        assert_eq!(provider_label("my-custom-app"), "My Custom App");
    }
}
