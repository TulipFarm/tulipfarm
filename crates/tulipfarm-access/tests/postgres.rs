#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};

use tokio_postgres::{NoTls, Transaction};
use tulipfarm_access::{
    AccessError, AgentPermission, DomainError, EffectiveCapabilities, ErrorClass, HumanActor,
    TablePermission, can_access_table, effective_capabilities, require_agent_grant,
    require_table_creation, require_table_permission, table_access,
};
use tulipfarm_workspace_storage::{escape_identifier, qualified};
use uuid::Uuid;

type TestResult = Result<(), Box<dyn std::error::Error>>;

async fn connect() -> Result<Option<tokio_postgres::Client>, Box<dyn std::error::Error>> {
    let url = match std::env::var("TEST_ADMIN_DATABASE_URL") {
        Ok(url) => url,
        Err(std::env::VarError::NotPresent)
            if std::env::var("REQUIRE_POSTGRES_PARITY").as_deref() != Ok("1") =>
        {
            return Ok(None);
        }
        Err(error) => {
            return Err(format!(
                "TEST_ADMIN_DATABASE_URL is required for PostgreSQL parity tests: {error}"
            )
            .into());
        }
    };
    if url.trim().is_empty() {
        return Err("TEST_ADMIN_DATABASE_URL must not be empty".into());
    }
    let (client, connection) = tokio_postgres::connect(&url, NoTls).await?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    Ok(Some(client))
}

async fn baseline_relations(tx: &Transaction<'_>, schema: &str) -> TestResult {
    let baseline = include_str!("../../../packages/workspace-storage/common/0001_baseline.sql");
    tx.batch_execute(&format!("CREATE SCHEMA {}", escape_identifier(schema)))
        .await?;
    for prefix in [
        "CREATE TABLE {{schema}}.tf_memberships (",
        "CREATE TABLE {{schema}}.tf_authorization_lock (",
        "INSERT INTO {{schema}}.tf_authorization_lock (id) VALUES (1)",
        "CREATE TABLE {{schema}}.tf_teams (",
        "CREATE TABLE {{schema}}.tf_member_teams (",
        "CREATE TABLE {{schema}}.tf_grants (",
        "CREATE TABLE {{schema}}.tf_table_catalog (",
        "CREATE TABLE {{schema}}.tf_table_person_grants (",
        "ALTER TABLE {{schema}}.tf_member_teams\n  ADD COLUMN role",
        "CREATE TABLE {{schema}}.tf_agents (",
        "ALTER TABLE {{schema}}.tf_agents\n  ADD COLUMN owning_team_id",
        "CREATE TABLE {{schema}}.tf_agent_grants (",
        "ALTER TABLE {{schema}}.tf_agent_grants DROP CONSTRAINT",
        "ALTER TABLE {{schema}}.tf_agent_grants ADD CHECK",
        "CREATE TABLE {{schema}}.tf_agent_person_grants (",
    ] {
        let start = baseline.find(prefix).ok_or("baseline statement missing")?;
        let length = baseline[start..]
            .find(';')
            .ok_or("unterminated baseline statement")?
            + 1;
        tx.batch_execute(
            &baseline[start..start + length].replace("{{schema}}", &escape_identifier(schema)),
        )
        .await?;
    }
    Ok(())
}

#[tokio::test]
async fn agent_grants_require_explicit_permission_not_ownership_or_admin() -> TestResult {
    let Some(mut client) = connect().await? else {
        return Ok(());
    };
    let tx = client.transaction().await?;
    tx.batch_execute("SET LOCAL statement_timeout = '10s'; SET LOCAL lock_timeout = '1s'")
        .await?;
    let schema = format!("ws_agent_grants_{}", Uuid::new_v4().simple());
    baseline_relations(&tx, &schema).await?;
    for id in 1..=7 {
        tx.execute(
            &format!(
                "INSERT INTO {} (id, user_id, role) VALUES ($1, $2, $3)",
                qualified(&schema, "tf_memberships")
            ),
            &[
                &actor(id).membership_id,
                &actor(id).user_id,
                &if id == 1 { "admin" } else { "member" },
            ],
        )
        .await?;
    }
    for id in 10..=14 {
        tx.execute(
            &format!(
                "INSERT INTO {} (id, name) VALUES ($1, $2)",
                qualified(&schema, "tf_teams")
            ),
            &[&Uuid::from_u128(id), &format!("team-{id}")],
        )
        .await?;
    }
    for (member, team) in [(2, 10), (3, 11), (4, 12), (5, 13), (6, 14)] {
        tx.execute(
            &format!(
                "INSERT INTO {} (membership_id, team_id) VALUES ($1, $2)",
                qualified(&schema, "tf_member_teams")
            ),
            &[&actor(member).membership_id, &Uuid::from_u128(team)],
        )
        .await?;
    }
    let agent_id = Uuid::new_v4();
    tx.execute(
        &format!("INSERT INTO {} (id, owning_team_id, display_name, saved_revision) VALUES ($1, $2, 'Agent', 'saved')", qualified(&schema, "tf_agents")),
        &[&agent_id, &Uuid::from_u128(10)],
    ).await?;
    for (team, permission) in [(11, "read"), (12, "invoke"), (13, "manage")] {
        tx.execute(
            &format!(
                "INSERT INTO {} (agent_id, team_id, permission) VALUES ($1, $2, $3)",
                qualified(&schema, "tf_agent_grants")
            ),
            &[&agent_id, &Uuid::from_u128(team), &permission],
        )
        .await?;
    }
    for (member, read, invoke, manage) in [
        (1, false, false, false),
        (2, false, false, false),
        (3, true, false, false),
        (4, false, true, false),
        (5, true, false, true),
        (6, false, false, false),
        (7, false, false, false),
    ] {
        for (permission, allowed) in [
            (AgentPermission::Read, read),
            (AgentPermission::Invoke, invoke),
            (AgentPermission::Manage, manage),
            (AgentPermission::Edit, false),
            (AgentPermission::Delete, false),
        ] {
            let result =
                require_agent_grant(&tx, &schema, &actor(member), agent_id, permission).await;
            if allowed {
                result?;
            } else {
                assert!(
                    matches!(result, Err(AccessError::Denied)),
                    "actor {member}: {permission:?}"
                );
            }
        }
    }
    tx.execute(
        &format!(
            "INSERT INTO {} (agent_id, membership_id, permission) VALUES ($1, $2, 'invoke')",
            qualified(&schema, "tf_agent_person_grants")
        ),
        &[&agent_id, &actor(7).membership_id],
    )
    .await?;
    require_agent_grant(&tx, &schema, &actor(7), agent_id, AgentPermission::Invoke).await?;
    assert!(matches!(
        require_agent_grant(&tx, &schema, &actor(7), agent_id, AgentPermission::Read).await,
        Err(AccessError::Denied)
    ));
    for denied in [
        actor(999),
        HumanActor {
            user_id: "wrong-user".to_owned(),
            ..actor(3)
        },
    ] {
        assert!(matches!(
            require_agent_grant(&tx, &schema, &denied, agent_id, AgentPermission::Read).await,
            Err(AccessError::Denied)
        ));
    }
    assert!(matches!(
        require_agent_grant(
            &tx,
            &schema,
            &actor(3),
            Uuid::new_v4(),
            AgentPermission::Read
        )
        .await,
        Err(AccessError::Denied)
    ));
    for change in ["deleted_at = now()", "saved_revision = NULL"] {
        tx.batch_execute("SAVEPOINT lifecycle").await?;
        tx.execute(
            &format!(
                "UPDATE {} SET {change} WHERE id = $1",
                qualified(&schema, "tf_agents")
            ),
            &[&agent_id],
        )
        .await?;
        for (member, permission) in [
            (3, AgentPermission::Read),
            (4, AgentPermission::Invoke),
            (5, AgentPermission::Read),
            (7, AgentPermission::Invoke),
        ] {
            assert!(matches!(
                require_agent_grant(&tx, &schema, &actor(member), agent_id, permission).await,
                Err(AccessError::Denied)
            ));
        }
        tx.batch_execute("ROLLBACK TO SAVEPOINT lifecycle; RELEASE SAVEPOINT lifecycle")
            .await?;
    }
    tx.execute(
        &format!(
            "DELETE FROM {} WHERE membership_id = $1",
            qualified(&schema, "tf_member_teams")
        ),
        &[&actor(3).membership_id],
    )
    .await?;
    assert!(matches!(
        require_agent_grant(&tx, &schema, &actor(3), agent_id, AgentPermission::Read).await,
        Err(AccessError::Denied)
    ));
    tx.execute(
        &format!(
            "UPDATE {} SET removed_at = now() WHERE id IN ($1, $2)",
            qualified(&schema, "tf_memberships")
        ),
        &[&actor(4).membership_id, &actor(7).membership_id],
    )
    .await?;
    for member in [4, 7] {
        assert!(matches!(
            require_agent_grant(
                &tx,
                &schema,
                &actor(member),
                agent_id,
                AgentPermission::Invoke
            )
            .await,
            Err(AccessError::Denied)
        ));
    }
    tx.rollback().await?;
    Ok(())
}

fn actor(id: u128) -> HumanActor {
    HumanActor {
        membership_id: Uuid::from_u128(id),
        user_id: format!("actor-{id}"),
    }
}

fn permissions(entries: &[(u128, &[TablePermission])], teams: &[u128]) -> EffectiveCapabilities {
    EffectiveCapabilities {
        assets: entries
            .iter()
            .map(|(id, permissions)| (Uuid::from_u128(*id), permissions.iter().copied().collect()))
            .collect::<BTreeMap<_, _>>(),
        assignable_teams: teams
            .iter()
            .copied()
            .map(Uuid::from_u128)
            .collect::<BTreeSet<_>>(),
    }
}

#[tokio::test]
async fn capability_resolution_matches_baseline_authorization() -> TestResult {
    use TablePermission::*;

    let Some(mut client) = connect().await? else {
        return Ok(());
    };
    let tx = client.transaction().await?;
    tx.batch_execute("SET LOCAL statement_timeout = '10s'; SET LOCAL lock_timeout = '1s'")
        .await?;
    let schema = format!("ws_capabilities_{}", Uuid::new_v4().simple());
    baseline_relations(&tx, &schema).await?;
    for id in 1..=5 {
        let role = if id == 1 || id == 5 {
            "admin"
        } else {
            "member"
        };
        tx.execute(
            &format!("INSERT INTO {} (id, user_id, role, removed_at) VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END)", qualified(&schema, "tf_memberships")),
            &[&actor(id).membership_id, &actor(id).user_id, &role, &(id == 5)],
        ).await?;
    }
    for (id, name) in [
        (10, "owners"),
        (11, "readers"),
        (12, "ungranted"),
        (13, "_everyone"),
        (14, "_admin"),
        (15, "joined"),
        (16, "creation"),
    ] {
        tx.execute(
            &format!(
                "INSERT INTO {} (id, name) VALUES ($1, $2)",
                qualified(&schema, "tf_teams")
            ),
            &[&Uuid::from_u128(id), &name],
        )
        .await?;
    }
    for (membership, team, role) in [
        (1, 10, "member"),
        (1, 13, "member"),
        (1, 14, "member"),
        (2, 10, "manager"),
        (2, 13, "member"),
        (2, 14, "manager"),
        (2, 15, "member"),
        (3, 11, "member"),
        (3, 13, "member"),
        (4, 12, "member"),
        (5, 10, "manager"),
    ] {
        tx.execute(
            &format!(
                "INSERT INTO {} (membership_id, team_id, role) VALUES ($1, $2, $3)",
                qualified(&schema, "tf_member_teams")
            ),
            &[&Uuid::from_u128(membership), &Uuid::from_u128(team), &role],
        )
        .await?;
    }
    for (id, owner) in [(20, 10), (21, 12), (22, 16)] {
        tx.execute(
            &format!("INSERT INTO {} (id, owning_team_id, physical_table, display_name, target_revision) VALUES ($1, $2, $3, 'Records', 'initial')", qualified(&schema, "tf_table_catalog")),
            &[&Uuid::from_u128(id), &Uuid::from_u128(owner), &format!("records_{id}")],
        ).await?;
    }
    for (team, asset, permission) in [
        (10, 20, "table.schema.manage"),
        (10, 20, "table.row.read"),
        (10, 20, "table.row.update"),
        (10, 12, "table.row.delete"),
        (10, 16, "table.create"),
        (11, 20, "table.row.read"),
        (15, 20, "table.row.read"),
        (10, 99, "table.row.read"),
        (10, 20, "integration.read"),
    ] {
        tx.execute(
            &format!(
                "INSERT INTO {} (team_id, asset_id, permission) VALUES ($1, $2, $3)",
                qualified(&schema, "tf_grants")
            ),
            &[&Uuid::from_u128(team), &Uuid::from_u128(asset), &permission],
        )
        .await?;
    }

    let admin = permissions(
        &[
            (10, &[Create]),
            (11, &[Create]),
            (12, &[Create]),
            (13, &[Create]),
            (14, &[Create]),
            (15, &[Create]),
            (16, &[Create]),
            (
                20,
                &[SchemaManage, RowCreate, RowRead, RowUpdate, RowDelete],
            ),
            (
                21,
                &[SchemaManage, RowCreate, RowRead, RowUpdate, RowDelete],
            ),
            (
                22,
                &[SchemaManage, RowCreate, RowRead, RowUpdate, RowDelete],
            ),
        ],
        &[13, 14],
    );
    let authorized = permissions(
        &[
            (16, &[Create]),
            (20, &[SchemaManage, RowRead, RowUpdate]),
            (21, &[RowDelete]),
        ],
        &[10, 13],
    );
    let reader = permissions(&[(20, &[RowRead])], &[13]);
    for (id, expected) in [
        (1, admin),
        (2, authorized),
        (3, reader),
        (4, permissions(&[], &[])),
    ] {
        let resolved = effective_capabilities(&tx, &schema, &actor(id)).await?;
        assert_eq!(resolved, expected, "actor {id}");
        let tables = [20, 21, 22, 99].map(Uuid::from_u128);
        let access = table_access(&tx, &schema, &actor(id), &tables).await?;
        assert_eq!(access.len(), 3);
        for table in &tables[..3] {
            assert_eq!(
                access[table].permissions,
                expected.assets.get(table).cloned().unwrap_or_default(),
                "actor {id} on {table}"
            );
            assert_eq!(access[table].target_revision, "initial");
            assert_eq!(access[table].applied_revision, None);
        }
        for (asset, permission, name) in [
            (20, RowRead, "table.row.read"),
            (20, RowCreate, "table.row.create"),
            (20, RowUpdate, "table.row.update"),
            (20, RowDelete, "table.row.delete"),
            (20, SchemaManage, "table.schema.manage"),
            (20, Create, "table.create"),
            (10, RowRead, "table.row.read"),
            (21, RowDelete, "table.row.delete"),
            (22, RowRead, "table.row.read"),
            (16, Create, "table.create"),
            (99, RowRead, "table.row.read"),
        ] {
            let allowed = expected.allows(Uuid::from_u128(asset), permission);
            assert_eq!(
                can_access_table(&tx, &schema, &actor(id), Uuid::from_u128(asset), name).await?,
                allowed,
                "actor {id}: {name} on {asset}"
            );
            let result =
                require_table_permission(&tx, &schema, &actor(id), Uuid::from_u128(asset), name)
                    .await;
            if allowed {
                result?;
            } else {
                assert!(matches!(result, Err(AccessError::Denied)));
            }
        }
        for team in [10, 12, 16, 20, 99] {
            let result =
                require_table_creation(&tx, &schema, &actor(id), Uuid::from_u128(team)).await;
            if expected.allows(Uuid::from_u128(team), Create) {
                result?;
            } else {
                assert!(matches!(result, Err(AccessError::Denied)));
            }
        }
        assert!(
            !can_access_table(&tx, &schema, &actor(id), Uuid::from_u128(20), "table.admin").await?
        );
    }
    for denied in [
        actor(5),
        actor(999),
        HumanActor {
            user_id: "different-user".to_owned(),
            ..actor(1)
        },
        HumanActor {
            user_id: actor(1).user_id,
            ..actor(2)
        },
    ] {
        let error = effective_capabilities(&tx, &schema, &denied)
            .await
            .err()
            .ok_or("inactive or mismatched actor was authorized")?;
        assert!(matches!(error, AccessError::Denied));
        assert_eq!(
            DomainError::from(&error).class(),
            ErrorClass::PermissionDenied
        );
        assert!(matches!(
            can_access_table(&tx, &schema, &denied, Uuid::from_u128(20), "table.row.read").await,
            Err(AccessError::Denied)
        ));
        assert!(matches!(
            table_access(&tx, &schema, &denied, &[Uuid::from_u128(20)]).await,
            Err(AccessError::Denied)
        ));
        assert!(matches!(
            require_table_creation(&tx, &schema, &denied, Uuid::from_u128(16)).await,
            Err(AccessError::Denied)
        ));
    }

    let system = qualified(&schema, "tf_system_tables");
    tx.batch_execute(&format!(
        "CREATE TABLE {system} (table_id uuid PRIMARY KEY, kind text NOT NULL)"
    ))
    .await?;
    tx.execute(
        &format!("INSERT INTO {system} VALUES ($1, 'workspace-members'), ($2, 'tasks')"),
        &[&Uuid::from_u128(20), &Uuid::from_u128(21)],
    )
    .await?;
    let member = actor(3);
    let capabilities = effective_capabilities(&tx, &schema, &member).await?;
    assert_eq!(
        capabilities,
        permissions(
            &[
                (20, &[RowRead]),
                (21, &[RowRead, RowCreate, RowUpdate, RowDelete])
            ],
            &[13]
        )
    );
    for (asset, permission, expected) in [
        (20, "table.row.read", true),
        (20, "table.row.update", false),
        (21, "table.row.read", true),
        (21, "table.row.create", true),
        (21, "table.schema.manage", false),
        (21, "table.create", false),
    ] {
        assert_eq!(
            can_access_table(&tx, &schema, &member, Uuid::from_u128(asset), permission).await?,
            expected
        );
    }
    let access = table_access(&tx, &schema, &member, &[20, 21].map(Uuid::from_u128)).await?;
    for table in [20, 21].map(Uuid::from_u128) {
        assert_eq!(access[&table].permissions, capabilities.assets[&table]);
    }
    tx.batch_execute(&format!("DROP TABLE {system}")).await?;
    tx.execute(
        &format!("INSERT INTO {} (membership_id, asset_id, permission) VALUES ($1, $2, 'table.row.read'), ($1, $3, 'table.row.update')", qualified(&schema, "tf_table_person_grants")),
        &[&actor(3).membership_id, &Uuid::from_u128(12), &Uuid::from_u128(20)],
    ).await?;
    assert_eq!(
        effective_capabilities(&tx, &schema, &actor(3)).await?,
        permissions(&[(20, &[RowRead, RowUpdate]), (21, &[RowRead])], &[13]),
    );
    assert!(
        can_access_table(
            &tx,
            &schema,
            &actor(3),
            Uuid::from_u128(20),
            "table.row.update"
        )
        .await?
    );
    assert!(
        can_access_table(
            &tx,
            &schema,
            &actor(3),
            Uuid::from_u128(21),
            "table.row.read"
        )
        .await?
    );
    assert!(
        !can_access_table(
            &tx,
            &schema,
            &actor(3),
            Uuid::from_u128(21),
            "table.row.update"
        )
        .await?
    );
    tx.execute(
        &format!(
            "DELETE FROM {} WHERE membership_id = $1 AND team_id = $2",
            qualified(&schema, "tf_member_teams")
        ),
        &[&actor(2).membership_id, &Uuid::from_u128(10)],
    )
    .await?;
    assert_eq!(
        effective_capabilities(&tx, &schema, &actor(2)).await?,
        permissions(&[(20, &[RowRead])], &[13]),
    );
    assert!(
        !can_access_table(
            &tx,
            &schema,
            &actor(2),
            Uuid::from_u128(20),
            "table.row.update"
        )
        .await?
    );
    assert!(
        can_access_table(
            &tx,
            &schema,
            &actor(2),
            Uuid::from_u128(20),
            "table.row.read"
        )
        .await?
    );
    assert!(matches!(
        require_table_creation(&tx, &schema, &actor(2), Uuid::from_u128(16)).await,
        Err(AccessError::Denied)
    ));
    require_table_creation(&tx, &schema, &actor(1), Uuid::from_u128(16)).await?;
    require_table_permission(
        &tx,
        &schema,
        &actor(1),
        Uuid::from_u128(20),
        "table.row.update",
    )
    .await?;
    tx.execute(
        &format!(
            "DELETE FROM {} WHERE membership_id = $1 AND asset_id = $2",
            qualified(&schema, "tf_table_person_grants")
        ),
        &[&actor(3).membership_id, &Uuid::from_u128(20)],
    )
    .await?;
    assert_eq!(
        effective_capabilities(&tx, &schema, &actor(3)).await?,
        permissions(&[(20, &[RowRead]), (21, &[RowRead])], &[13]),
    );
    assert!(matches!(
        require_table_permission(
            &tx,
            &schema,
            &actor(3),
            Uuid::from_u128(20),
            "table.row.update",
        )
        .await,
        Err(AccessError::Denied)
    ));
    tx.execute(
        &format!(
            "UPDATE {} SET removed_at = now() WHERE id = $1",
            qualified(&schema, "tf_memberships")
        ),
        &[&actor(3).membership_id],
    )
    .await?;
    assert!(matches!(
        effective_capabilities(&tx, &schema, &actor(3)).await,
        Err(AccessError::Denied)
    ));
    for table in [20, 21] {
        assert!(matches!(
            require_table_permission(
                &tx,
                &schema,
                &actor(3),
                Uuid::from_u128(table),
                "table.row.read",
            )
            .await,
            Err(AccessError::Denied)
        ));
    }
    tx.rollback().await?;
    Ok(())
}

#[tokio::test]
async fn postgres_errors_have_safe_domain_classifications() -> TestResult {
    let Some(mut client) = connect().await? else {
        return Ok(());
    };
    let tx = client.transaction().await?;
    for (code, expected) in [
        ("42P01", ErrorClass::InternalDefect),
        ("42501", ErrorClass::InternalDefect),
        ("40P01", ErrorClass::TransientContention),
        ("55P03", ErrorClass::TransientContention),
        ("40001", ErrorClass::InternalDefect),
        ("23505", ErrorClass::InvalidInput),
        ("25P02", ErrorClass::InternalDefect),
    ] {
        tx.batch_execute("SAVEPOINT classify_error").await?;
        let error = tx.batch_execute(&format!(
            "DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '{code}', MESSAGE = 'sensitive SQL diagnostic'; END $$"
        )).await.err().ok_or("expected PostgreSQL error")?;
        assert_eq!(error.code().map(|state| state.code()), Some(code));
        let domain = DomainError::from(&error);
        assert_eq!(domain.class(), expected, "{code}");
        assert_eq!(
            DomainError::from(&AccessError::Pg(error)).class(),
            expected,
            "{code}"
        );
        assert_eq!(
            domain.is_retryable(),
            expected == ErrorClass::TransientContention,
            "{code}"
        );
        assert!(!domain.to_string().contains("sensitive SQL diagnostic"));
        if let DomainError::InternalDefect { diagnostic } = domain {
            assert!(diagnostic.contains("sensitive SQL diagnostic"));
        }
        let aborted = tx
            .simple_query("SELECT 1")
            .await
            .err()
            .ok_or("expected aborted transaction")?;
        assert_eq!(aborted.code().map(|state| state.code()), Some("25P02"));
        assert_eq!(
            DomainError::from(&aborted).class(),
            ErrorClass::InternalDefect
        );
        tx.batch_execute("ROLLBACK TO SAVEPOINT classify_error; RELEASE SAVEPOINT classify_error")
            .await?;
    }
    let decode_error = tx
        .query_one("SELECT 'text'::text AS value", &[])
        .await?
        .try_get::<_, i64>("value")
        .err()
        .ok_or("expected decoding error")?;
    assert_eq!(decode_error.code(), None);
    assert_eq!(
        DomainError::from(&decode_error).class(),
        ErrorClass::InternalDefect
    );
    tx.rollback().await?;
    Ok(())
}
