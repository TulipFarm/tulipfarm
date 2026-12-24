use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde::{Deserialize, Serialize};
use tokio_postgres::{Transaction, types::Type};
use tulipfarm_workspace_storage::qualified;
use uuid::Uuid;

use crate::{AccessError, HumanActor, LockMode, Member, current_member, lock_authorization};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum TablePermission {
    #[serde(rename = "table.create")]
    Create,
    #[serde(rename = "table.schema.manage")]
    SchemaManage,
    #[serde(rename = "table.row.create")]
    RowCreate,
    #[serde(rename = "table.row.read")]
    RowRead,
    #[serde(rename = "table.row.update")]
    RowUpdate,
    #[serde(rename = "table.row.delete")]
    RowDelete,
}

impl TablePermission {
    pub fn parse(permission: &str) -> Option<Self> {
        Self::deserialize(
            serde::de::value::StrDeserializer::<serde::de::value::Error>::new(permission),
        )
        .ok()
    }
}

const TABLE_PERMISSIONS: [TablePermission; 5] = [
    TablePermission::SchemaManage,
    TablePermission::RowCreate,
    TablePermission::RowRead,
    TablePermission::RowUpdate,
    TablePermission::RowDelete,
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CapabilityTeam {
    pub id: Uuid,
    pub name: String,
    pub member_role: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TableAsset {
    pub id: Uuid,
    pub owning_team_id: Uuid,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AssetGrant {
    pub asset_id: Uuid,
    pub permission: TablePermission,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EffectiveCapabilities {
    pub assets: BTreeMap<Uuid, BTreeSet<TablePermission>>,
    pub assignable_teams: BTreeSet<Uuid>,
}

impl EffectiveCapabilities {
    pub fn allows(&self, asset_id: Uuid, permission: TablePermission) -> bool {
        self.assets
            .get(&asset_id)
            .is_some_and(|permissions| permissions.contains(&permission))
    }
}

pub fn resolve_member_capabilities(
    member: &Member,
    teams: &[CapabilityTeam],
    tables: &[TableAsset],
    grants: &[AssetGrant],
) -> EffectiveCapabilities {
    let admin = member.role == "admin";
    let mut resolved = EffectiveCapabilities::default();
    let mut granted = BTreeMap::<Uuid, BTreeSet<TablePermission>>::new();
    for grant in grants {
        granted
            .entry(grant.asset_id)
            .or_default()
            .insert(grant.permission);
    }
    for team in teams {
        if team.member_role.is_some()
            && match team.name.as_str() {
                "_everyone" => true,
                "_admin" => admin,
                _ => team.member_role.as_deref() == Some("manager"),
            }
        {
            resolved.assignable_teams.insert(team.id);
        }
        if admin
            || granted
                .get(&team.id)
                .is_some_and(|permissions| permissions.contains(&TablePermission::Create))
        {
            resolved
                .assets
                .entry(team.id)
                .or_default()
                .insert(TablePermission::Create);
        }
    }
    for table in tables {
        let permissions: BTreeSet<_> = if admin {
            TABLE_PERMISSIONS.into_iter().collect()
        } else {
            [table.id, table.owning_team_id]
                .into_iter()
                .filter_map(|id| granted.get(&id))
                .flatten()
                .copied()
                .filter(|permission| *permission != TablePermission::Create)
                .collect()
        };
        if !permissions.is_empty() {
            resolved
                .assets
                .entry(table.id)
                .or_default()
                .extend(permissions);
        }
    }
    resolved
}

pub async fn effective_capabilities(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
) -> Result<EffectiveCapabilities, AccessError> {
    lock_authorization(tx, schema, LockMode::Read, true).await?;
    let member = current_member(tx, schema, actor).await?;
    let teams = tx
        .query(
            &format!(
                "SELECT t.id, t.name, mt.role AS member_role FROM {} t \
                 LEFT JOIN {} mt ON mt.team_id = t.id AND mt.membership_id = $1",
                qualified(schema, "tf_teams"),
                qualified(schema, "tf_member_teams"),
            ),
            &[&member.id],
        )
        .await?
        .into_iter()
        .map(|row| {
            Ok(CapabilityTeam {
                id: row.try_get("id")?,
                name: row.try_get("name")?,
                member_role: row.try_get("member_role")?,
            })
        })
        .collect::<Result<Vec<_>, tokio_postgres::Error>>()?;
    let tables = tx
        .query(
            &format!(
                "SELECT id, owning_team_id FROM {}",
                qualified(schema, "tf_table_catalog")
            ),
            &[],
        )
        .await?
        .into_iter()
        .map(|row| {
            Ok(TableAsset {
                id: row.try_get("id")?,
                owning_team_id: row.try_get("owning_team_id")?,
            })
        })
        .collect::<Result<Vec<_>, tokio_postgres::Error>>()?;
    let sql = member_grants_sql(tx, schema).await?;
    let mut grants = Vec::new();
    for row in tx.query(&sql, &[&member.id]).await? {
        if let Some(permission) = TablePermission::parse(row.try_get("permission")?) {
            grants.push(AssetGrant {
                asset_id: row.try_get("asset_id")?,
                permission,
            });
        }
    }
    Ok(resolve_member_capabilities(
        &member, &teams, &tables, &grants,
    ))
}

async fn member_grants_sql(tx: &Transaction<'_>, schema: &str) -> Result<String, AccessError> {
    let mut sql = format!(
        "SELECT g.asset_id, g.permission FROM {} g \
         JOIN {} mt ON mt.team_id = g.team_id WHERE mt.membership_id = $1",
        qualified(schema, "tf_grants"),
        qualified(schema, "tf_member_teams"),
    );
    let installed = tx
        .query_typed_one(
            "SELECT to_regclass($1) IS NOT NULL, to_regclass($2) IS NOT NULL",
            &[
                (&qualified(schema, "tf_table_person_grants"), Type::TEXT),
                (&qualified(schema, "tf_system_tables"), Type::TEXT),
            ],
        )
        .await?;
    if installed.try_get(0)? {
        sql.push_str(&format!(
            " UNION ALL SELECT asset_id, permission FROM {} WHERE membership_id = $1",
            qualified(schema, "tf_table_person_grants"),
        ));
    }
    if installed.try_get(1)? {
        sql.push_str(&format!(
            " UNION ALL SELECT s.table_id, p.permission FROM {} s \
             CROSS JOIN (VALUES ('table.row.read'), ('table.row.create'), \
                 ('table.row.update'), ('table.row.delete')) p(permission) \
             WHERE s.kind = 'tasks' OR (s.kind = 'workspace-members' AND p.permission = 'table.row.read')",
            qualified(schema, "tf_system_tables"),
        ));
    }
    Ok(sql)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TableAccess {
    pub applied_revision: Option<String>,
    pub target_revision: String,
    pub permissions: BTreeSet<TablePermission>,
}

pub async fn table_access(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    table_ids: &[Uuid],
) -> Result<HashMap<Uuid, TableAccess>, AccessError> {
    lock_authorization(tx, schema, LockMode::Read, true).await?;
    let grants_sql = member_grants_sql(tx, schema).await?;
    let rows = tx
        .query_typed(
            &format!(
                "WITH grants AS MATERIALIZED ({grants_sql}) \
                 SELECT m.id AS membership_id, m.user_id, m.role, c.id AS table_id, \
                    c.owning_team_id, c.applied_revision, c.target_revision, \
                    ARRAY(SELECT DISTINCT g.permission FROM grants g \
                          WHERE g.asset_id IN (c.id, c.owning_team_id)) AS permissions \
                 FROM {} m LEFT JOIN {} c ON c.id = ANY($3) \
                 WHERE m.id = $1 AND m.user_id = $2 AND m.removed_at IS NULL",
                qualified(schema, "tf_memberships"),
                qualified(schema, "tf_table_catalog"),
            ),
            &[
                (&actor.membership_id, Type::UUID),
                (&actor.user_id, Type::TEXT),
                (&table_ids, Type::UUID_ARRAY),
            ],
        )
        .await?;
    if rows.is_empty() {
        return Err(AccessError::Denied);
    }
    let mut access = HashMap::new();
    for row in rows {
        let Some(id) = row.try_get::<_, Option<Uuid>>("table_id")? else {
            continue;
        };
        let member = Member {
            id: row.try_get("membership_id")?,
            user_id: row.try_get("user_id")?,
            role: row.try_get("role")?,
        };
        let table = TableAsset {
            id,
            owning_team_id: row.try_get("owning_team_id")?,
        };
        let grants: Vec<_> = row
            .try_get::<_, Vec<&str>>("permissions")?
            .into_iter()
            .filter_map(TablePermission::parse)
            .map(|permission| AssetGrant {
                asset_id: id,
                permission,
            })
            .collect();
        let mut resolved = resolve_member_capabilities(&member, &[], &[table], &grants);
        access.insert(
            id,
            TableAccess {
                applied_revision: row.try_get("applied_revision")?,
                target_revision: row.try_get("target_revision")?,
                permissions: resolved.assets.remove(&id).unwrap_or_default(),
            },
        );
    }
    Ok(access)
}

pub(crate) async fn can_access_table_permission(
    tx: &Transaction<'_>,
    schema: &str,
    actor: &HumanActor,
    asset_id: Uuid,
    permission: TablePermission,
) -> Result<bool, AccessError> {
    let grants_sql = member_grants_sql(tx, schema).await?;
    let rows = tx
        .query(
            &format!(
                "SELECT m.id AS membership_id, m.user_id, m.role, \
                    c.id AS table_id, c.owning_team_id, \
                    t.id AS team_id, t.name AS team_name, mt.role AS member_role, \
                    g.asset_id, g.permission \
             FROM {} m \
             LEFT JOIN {} c ON c.id = $3 \
             LEFT JOIN {} t ON t.id = $3 \
             LEFT JOIN {} mt ON mt.team_id = t.id AND mt.membership_id = m.id \
             LEFT JOIN ({grants_sql}) g ON g.asset_id = $3 OR g.asset_id = c.owning_team_id \
             WHERE m.id = $1 AND m.user_id = $2 AND m.removed_at IS NULL",
                qualified(schema, "tf_memberships"),
                qualified(schema, "tf_table_catalog"),
                qualified(schema, "tf_teams"),
                qualified(schema, "tf_member_teams"),
            ),
            &[&actor.membership_id, &actor.user_id, &asset_id],
        )
        .await?;
    let row = rows.first().ok_or(AccessError::Denied)?;
    let member = Member {
        id: row.try_get("membership_id")?,
        user_id: row.try_get("user_id")?,
        role: row.try_get("role")?,
    };
    let teams = match row.try_get::<_, Option<Uuid>>("team_id")? {
        Some(id) => vec![CapabilityTeam {
            id,
            name: row.try_get("team_name")?,
            member_role: row.try_get("member_role")?,
        }],
        None => Vec::new(),
    };
    let tables = match row.try_get::<_, Option<Uuid>>("table_id")? {
        Some(id) => vec![TableAsset {
            id,
            owning_team_id: row.try_get("owning_team_id")?,
        }],
        None => Vec::new(),
    };
    let mut grants = Vec::new();
    for row in rows {
        if let Some(permission) = row
            .try_get::<_, Option<&str>>("permission")?
            .and_then(TablePermission::parse)
        {
            grants.push(AssetGrant {
                asset_id: row.try_get("asset_id")?,
                permission,
            });
        }
    }
    Ok(resolve_member_capabilities(&member, &teams, &tables, &grants).allows(asset_id, permission))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DomainError, ErrorClass};

    fn member(role: &str) -> Member {
        Member {
            id: Uuid::from_u128(1),
            user_id: "actor".to_owned(),
            role: role.to_owned(),
        }
    }

    fn team(id: u128, name: &str, role: Option<&str>) -> CapabilityTeam {
        CapabilityTeam {
            id: Uuid::from_u128(id),
            name: name.to_owned(),
            member_role: role.map(str::to_owned),
        }
    }

    fn table(id: u128, owner: u128) -> TableAsset {
        TableAsset {
            id: Uuid::from_u128(id),
            owning_team_id: Uuid::from_u128(owner),
        }
    }

    fn grant(id: u128, permission: TablePermission) -> AssetGrant {
        AssetGrant {
            asset_id: Uuid::from_u128(id),
            permission,
        }
    }

    #[test]
    fn resolution_is_order_independent_deduplicated_and_asset_compatible() {
        let mut teams = vec![team(10, "owners", Some("manager")), team(11, "other", None)];
        let mut tables = vec![table(20, 10), table(21, 11), table(22, 10)];
        let mut grants = vec![
            grant(10, TablePermission::RowRead),
            grant(20, TablePermission::RowUpdate),
            grant(20, TablePermission::RowRead),
            grant(20, TablePermission::RowRead),
            grant(11, TablePermission::Create),
            grant(21, TablePermission::Create),
            grant(99, TablePermission::RowDelete),
        ];
        let resolved = resolve_member_capabilities(&member("member"), &teams, &tables, &grants);
        assert_eq!(
            resolved.assets,
            BTreeMap::from([
                (
                    Uuid::from_u128(11),
                    BTreeSet::from([TablePermission::Create])
                ),
                (
                    Uuid::from_u128(20),
                    BTreeSet::from([TablePermission::RowRead, TablePermission::RowUpdate])
                ),
                (
                    Uuid::from_u128(22),
                    BTreeSet::from([TablePermission::RowRead])
                ),
            ])
        );
        assert_eq!(
            resolved.assignable_teams,
            BTreeSet::from([Uuid::from_u128(10)])
        );
        let serialized = serde_json::to_string(&resolved).ok();
        teams.reverse();
        tables.reverse();
        grants.reverse();
        let reversed = resolve_member_capabilities(&member("member"), &teams, &tables, &grants);
        assert_eq!(resolved, reversed);
        assert_eq!(serialized, serde_json::to_string(&reversed).ok());
    }

    #[test]
    fn permissions_do_not_imply_other_permissions_or_ownership_authority() {
        let teams = [team(10, "owners", Some("manager"))];
        let tables = [table(20, 10)];
        let empty = resolve_member_capabilities(&member("member"), &teams, &tables, &[]);
        assert!(empty.assets.is_empty());
        for permission in TABLE_PERMISSIONS {
            let resolved = resolve_member_capabilities(
                &member("member"),
                &teams,
                &tables,
                &[grant(20, permission)],
            );
            assert_eq!(
                resolved.assets,
                BTreeMap::from([(Uuid::from_u128(20), BTreeSet::from([permission])),])
            );
        }
        let create = resolve_member_capabilities(
            &member("member"),
            &teams,
            &tables,
            &[grant(10, TablePermission::Create)],
        );
        assert_eq!(
            create.assets,
            BTreeMap::from([(
                Uuid::from_u128(10),
                BTreeSet::from([TablePermission::Create])
            ),])
        );
        for invalid in [
            "table.admin",
            "table.row.write",
            "table.schema.write",
            "integration.read",
            "",
        ] {
            assert_eq!(TablePermission::parse(invalid), None);
        }
    }

    #[test]
    fn administrators_only_receive_compatible_existing_assets() {
        let resolved = resolve_member_capabilities(
            &member("admin"),
            &[team(10, "owners", Some("member")), team(11, "other", None)],
            &[table(20, 10)],
            &[],
        );
        assert_eq!(
            resolved.assets,
            BTreeMap::from([
                (
                    Uuid::from_u128(10),
                    BTreeSet::from([TablePermission::Create])
                ),
                (
                    Uuid::from_u128(11),
                    BTreeSet::from([TablePermission::Create])
                ),
                (Uuid::from_u128(20), BTreeSet::from(TABLE_PERMISSIONS)),
            ])
        );
        assert!(resolved.assignable_teams.is_empty());
        assert!(!resolved.allows(Uuid::from_u128(99), TablePermission::RowRead));
        assert!(!resolved.allows(Uuid::from_u128(20), TablePermission::Create));
    }

    #[test]
    fn assignment_is_separate_from_asset_permissions_and_requires_enrollment() {
        let teams = [
            team(10, "_everyone", Some("member")),
            team(11, "_admin", Some("manager")),
            team(12, "managed", Some("manager")),
            team(13, "joined", Some("member")),
            team(14, "_everyone", None),
            team(15, "_admin", None),
        ];
        for (role, expected) in [("member", vec![10, 12]), ("admin", vec![10, 11, 12])] {
            let resolved = resolve_member_capabilities(&member(role), &teams, &[], &[]);
            assert_eq!(
                resolved.assignable_teams,
                expected.into_iter().map(Uuid::from_u128).collect()
            );
        }
    }

    #[test]
    fn access_errors_share_the_domain_taxonomy_without_losing_legacy_variants() {
        assert_eq!(
            DomainError::from(&AccessError::Denied).class(),
            ErrorClass::PermissionDenied
        );
        assert_eq!(
            DomainError::from(&AccessError::McpEgressDenied).class(),
            ErrorClass::PermissionDenied
        );
        let error = DomainError::from(&AccessError::InvalidPolicy(
            "inconsistent persisted policy".to_owned(),
        ));
        assert_eq!(error.class(), ErrorClass::InternalDefect);
        assert_eq!(error.to_string(), "Internal error");
        assert!(
            matches!(error, DomainError::InternalDefect { diagnostic } if diagnostic == "inconsistent persisted policy")
        );
    }
}
