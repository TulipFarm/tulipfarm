use std::time::Instant;

use serde_json::{Value, json};
use tokio_postgres::types::Type;
use tulipfarm_access::{AccessError, can_leave, has_active_membership, lock_and_resolve_member};
use tulipfarm_db::{
    COMMON_COMPATIBILITY_MAX, DbError, StorageUnavailableCode, StoredCredential, WorkspaceTx,
};
use uuid::Uuid;

use crate::{Store, log_failure, workspace};

#[derive(Debug, thiserror::Error)]
pub enum EntryError {
    #[error("Workspace not found")]
    NotFound,
    #[error("not-found")]
    MembershipDenied,
    #[error("not-found")]
    Disabled,
    #[error("workspace-updating")]
    Updating,
    #[error("temporarily-unavailable")]
    Temporary,
    #[error("workspace-unavailable")]
    Unavailable,
    #[error("invalid-request")]
    Invalid,
    #[error("internal-server-error")]
    Internal,
}

impl From<DbError> for EntryError {
    fn from(error: DbError) -> Self {
        let result = match &error {
            DbError::Unavailable(StorageUnavailableCode::Disabled) => return Self::Disabled,
            DbError::Unavailable(StorageUnavailableCode::Updating) => Self::Updating,
            DbError::Unavailable(_) => Self::Unavailable,
            _ if error.is_refused_before_change() => Self::Temporary,
            _ => Self::Internal,
        };
        log_failure(&error.into());
        result
    }
}

pub(super) fn stored_data_error(field: &'static str) -> EntryError {
    tracing::error!(field, "invalid stored conversation data");
    EntryError::Internal
}

impl From<tokio_postgres::Error> for EntryError {
    fn from(error: tokio_postgres::Error) -> Self {
        DbError::from(error).into()
    }
}

pub(super) fn operation_error(version: i32, error: tokio_postgres::Error) -> EntryError {
    if version < COMMON_COMPATIBILITY_MAX
        && error
            .code()
            .is_some_and(|s| matches!(s.code(), "42P01" | "42703" | "42704" | "42883"))
    {
        log_failure(&error.into());
        return EntryError::Updating;
    }
    error.into()
}

impl Store {
    async fn visible_workspace(&self, user: &str, slug: &str) -> Result<(Uuid, Value), EntryError> {
        let read_at = Instant::now();
        let row = self
            .pool
            .get()
            .await
            .map_err(DbError::from)?
            .query_typed_opt(
                "SELECT w.id,w.name,w.slug,w.icon,w.created_at,w.soul_commit,
                        s.generation,s.runtime_credential,s.stage
                 FROM app.workspaces w JOIN app.workspace_storage s ON s.workspace_id=w.id
                 WHERE w.slug=$1 AND s.stage='ready'",
                &[(&slug, Type::TEXT)],
            )
            .await?
            .ok_or(EntryError::NotFound)?;
        let id = row.try_get("id")?;
        let credential = StoredCredential::from_row(&row, read_at)?;
        let user = user.to_owned();
        let active = self
            .runtime
            .transaction_with_credential(id, Some(credential), move |w| {
                Box::pin(async move {
                    let lock = w.table("tf_authorization_lock");
                    let sql = format!("SELECT id FROM {lock} WHERE id=1 FOR SHARE");
                    let (_, active) = tokio::try_join!(
                        biased;
                        w.tx.query_typed(&sql, &[]),
                        has_active_membership(w.tx, w.schema, &user),
                    )
                    .map_err(|e| operation_error(w.version, e))?;
                    Ok::<_, EntryError>(active)
                })
            })
            .await?;
        if !active {
            return Err(EntryError::NotFound);
        }
        let value = workspace(&row).map_err(|error| {
            log_failure(&error);
            EntryError::Internal
        })?;
        if value["soulCommit"].as_str().is_some_and(|s| {
            s.len() != 40 || !s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        }) || value["icon"].as_str().is_some_and(|s| !valid_icon(s))
        {
            return Err(EntryError::Invalid);
        }
        Ok((id, value))
    }

    pub async fn get_workspace(&self, user: &str, slug: &str) -> Result<Value, EntryError> {
        self.visible_workspace(user, slug).await.map(|(_, v)| v)
    }

    pub async fn remember_last_workspace(&self, user: &str, slug: &str) -> Result<(), EntryError> {
        let (id, _) = self.visible_workspace(user, slug).await?;
        let user = Uuid::parse_str(user).map_err(|_| EntryError::Internal)?;
        self.pool
            .get()
            .await
            .map_err(DbError::from)?
            .query_typed(
                "UPDATE app.users SET last_workspace_id=$2 WHERE id=$1",
                &[(&user, Type::UUID), (&id, Type::UUID)],
            )
            .await?;
        Ok(())
    }

    pub async fn own_membership(
        &self,
        user: &str,
        workspace_id: Uuid,
    ) -> Result<Value, EntryError> {
        let user = user.to_owned();
        self.runtime
            .transaction_with_error(workspace_id, move |w| {
                Box::pin(async move { membership(w, &user).await })
            })
            .await
    }
}

fn valid_icon(icon: &str) -> bool {
    let Some((prefix, data)) = icon.split_once(";base64,") else {
        return false;
    };
    let payload = data.trim_end_matches('=');
    icon.len() <= 45_000
        && matches!(
            prefix,
            "data:image/png" | "data:image/jpeg" | "data:image/webp"
        )
        && !payload.is_empty()
        && data.len() - payload.len() <= 2
        && payload
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
}

async fn membership(w: WorkspaceTx<'_>, user: &str) -> Result<Value, EntryError> {
    let member = lock_and_resolve_member(w.tx, w.schema, user)
        .await
        .map_err(|error| match error {
            AccessError::Denied => EntryError::MembershipDenied,
            AccessError::Pg(e) => operation_error(w.version, e),
            _ => EntryError::Internal,
        })?;
    if !matches!(member.role.as_str(), "admin" | "member") {
        return Err(EntryError::Invalid);
    }
    let sql = format!(
        "SELECT t.id,t.name,mt.role FROM {} t JOIN {} mt ON mt.team_id=t.id
         WHERE mt.membership_id=$1 AND (t.name NOT LIKE '\\_%' OR t.name='_admin')
         ORDER BY t.name,t.id",
        w.table("tf_teams"),
        w.table("tf_member_teams")
    );
    let (rows, leave) = tokio::try_join!(
        biased;
        async { w.tx.query_typed(&sql, &[(&member.id, Type::UUID)]).await },
        can_leave(w.tx, w.schema, &member),
    )
    .map_err(|e| operation_error(w.version, e))?;
    let mut teams = Vec::new();
    let mut admin_team = None;
    for row in rows {
        let id: Uuid = row.try_get("id")?;
        let name: &str = row.try_get("name")?;
        if name == "_admin" {
            admin_team = Some(id);
            continue;
        }
        let role: &str = row.try_get("role")?;
        if !matches!(role, "member" | "manager") {
            return Err(EntryError::Invalid);
        }
        teams.push(json!({"id": id, "name": name, "role": role}));
    }
    Ok(json!({
        "membershipId": member.id,
        "role": member.role,
        "teams": teams,
        "adminTeamId": admin_team,
        "capabilities": {"manageGovernance": member.role == "admin", "canLeave": leave}
    }))
}
