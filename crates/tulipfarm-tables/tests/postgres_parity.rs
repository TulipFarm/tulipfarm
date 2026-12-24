#![forbid(unsafe_code)]

use std::error::Error;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_postgres::{Client, Config, NoTls, config::Host};
use tulipfarm_access::{
    AccessError, AgentPermission, HumanActor, require_agent_grant, require_table_creation,
    require_table_permission, require_table_sources,
};
use tulipfarm_tables::definition::{TableDefinition, TableValues};
use tulipfarm_tables::proposal_data::{destination_audience, effective_proposal_sources};
use tulipfarm_tables::store::{
    active_generation, lock_catalogs, lock_identities, persist_mutation, read_record, read_records,
    stage_transform_history,
};
use tulipfarm_tables::{
    AdvanceOutcome, TableError, TableExecutionConfig, advance_table_proposal,
    run_table_cleanup_batch, table_proposal_digest,
};
use tulipfarm_workspace_storage::{
    NoopProvisionHooks, ProvisionPasswords, WorkspaceStorageError, embedded_common_migrations,
    escape_identifier, escape_literal, provision_workspace, qualified, workspace_names,
};
use uuid::Uuid;

type TestResult<T = ()> = Result<T, Box<dyn Error + Send + Sync>>;

async fn connect(config: &Config) -> TestResult<Client> {
    let (client, connection) = config.connect(NoTls).await?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    Ok(client)
}

#[tokio::test]
async fn real_migrations_support_admin_and_team_table_lifecycle() -> TestResult {
    let url = match std::env::var("TEST_ADMIN_DATABASE_URL") {
        Ok(url) => url,
        Err(std::env::VarError::NotPresent)
            if std::env::var("REQUIRE_POSTGRES_PARITY").as_deref() != Ok("1") =>
        {
            return Ok(());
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
    let mut config: Config = url.parse()?;
    assert_eq!(config.get_hosts().len(), 1);
    let host = match &config.get_hosts()[0] {
        Host::Tcp(host) if ["localhost", "127.0.0.1", "::1"].contains(&host.as_str()) => {
            host.clone()
        }
        _ => return Err("Parity tests only accept a local PostgreSQL host".into()),
    };
    config.connect_timeout(Duration::from_secs(5));
    let admin = connect(&config).await?;
    let token = Uuid::new_v4().simple().to_string();
    let database = format!("tables_test_{token}");
    let owner = format!("tables_owner_{token}");
    let password = Uuid::new_v4().simple().to_string();
    let workspace_id = Uuid::new_v4().to_string();
    let names = workspace_names(&workspace_id)?;
    let previous_id = Uuid::new_v4().to_string();
    let previous_names = workspace_names(&previous_id)?;
    let db = escape_identifier(&database);
    let role = escape_identifier(&owner);
    let port = config.get_ports().first().copied().unwrap_or(5432);
    let host = if host == "::1" { "[::1]" } else { &host };
    let endpoint = format!("{host}:{port}/{database}");
    let platform_url = format!("postgresql://{owner}:{password}@{endpoint}");
    let mut database_config = config.clone();
    database_config.dbname(&database);
    let setup_config = database_config.clone();
    let setup_db = db.clone();
    let setup_role = role.clone();
    let setup_password = password.clone();
    let setup_workspace = workspace_id.clone();
    let mut setup = tokio::spawn(async move {
        let setup_admin = connect(&config).await?;
        setup_admin
            .batch_execute(&format!(
                "CREATE ROLE {setup_role} LOGIN CREATEROLE NOSUPERUSER NOCREATEDB \
                 NOREPLICATION NOBYPASSRLS PASSWORD {}",
                escape_literal(&setup_password),
            ))
            .await?;
        setup_admin
            .batch_execute(&format!("CREATE DATABASE {setup_db} OWNER {setup_role}"))
            .await?;
        let database_admin = connect(&setup_config).await?;
        database_admin
            .batch_execute(&format!(
                "CREATE SCHEMA extensions; CREATE EXTENSION vector WITH SCHEMA extensions; \
                 REVOKE ALL ON SCHEMA extensions FROM PUBLIC; \
                 REVOKE ALL ON ALL FUNCTIONS IN SCHEMA extensions FROM PUBLIC; \
                 REVOKE ALL ON TYPE extensions.vector FROM PUBLIC; \
                 GRANT USAGE ON SCHEMA extensions TO {setup_role} WITH GRANT OPTION; \
                 GRANT USAGE ON TYPE extensions.vector TO {setup_role} WITH GRANT OPTION; \
                 GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA extensions TO {setup_role} WITH GRANT OPTION; \
                 REVOKE ALL ON DATABASE {setup_db} FROM PUBLIC; \
                 REVOKE CREATE ON SCHEMA public FROM PUBLIC"
            ))
            .await?;
        let mut platform_config = setup_config;
        platform_config.user(&owner).password(&setup_password);
        let mut platform = connect(&platform_config).await?;
        platform
            .batch_execute(concat!(
                "SET search_path TO app; ",
                include_str!("../../../apps/database/migrations/0001_baseline.sql"),
                "SET search_path TO pg_catalog;"
            ))
            .await?;
        let admin_actor = HumanActor {
            user_id: Uuid::new_v4().to_string(),
            membership_id: Uuid::new_v4(),
        };
        let passwords = ProvisionPasswords {
            runtime: Uuid::new_v4().simple().to_string(),
            migration: Uuid::new_v4().simple().to_string(),
            confirmation: Uuid::new_v4().simple().to_string(),
        };
        let names = provision_workspace(
            &platform_url,
            &setup_workspace,
            &passwords,
            &admin_actor.user_id,
            admin_actor.membership_id,
            &embedded_common_migrations(),
            &NoopProvisionHooks,
        )
        .await?;
        let user_id = Uuid::parse_str(&admin_actor.user_id)?;
        platform
            .execute(
                "INSERT INTO app.users(id,name,email,email_verified) VALUES($1,'Test',$2,true)",
                &[&user_id, &format!("{user_id}@example.test")],
            )
            .await?;
        platform.execute(
            "INSERT INTO app.workspaces(id,request_id,created_by,name,slug) VALUES($1,$2,$3,'Test',$4)",
            &[&names.uuid, &Uuid::new_v4(), &user_id, &format!("ws-{}", names.uuid.simple())],
        ).await?;
        platform
            .execute(
                "INSERT INTO app.workspace_storage(workspace_id) VALUES($1)",
                &[&names.uuid],
            )
            .await?;
        let migration_url = format!(
            "postgresql://{}:{}@{endpoint}",
            names.migration, passwords.migration
        );
        let mut migration_config = platform_config.clone();
        migration_config
            .user(&names.migration)
            .password(&passwords.migration);
        let mut migration = connect(&migration_config).await?;
        let lock_config = platform_config.clone();
        let mut runtime_config = platform_config;
        runtime_config
            .user(&names.runtime)
            .password(&passwords.runtime);
        let mut runtime = connect(&runtime_config).await?;
        let team_id = Uuid::new_v4();
        let member = HumanActor {
            user_id: Uuid::new_v4().to_string(),
            membership_id: Uuid::new_v4(),
        };
        let outsider = HumanActor {
            user_id: Uuid::new_v4().to_string(),
            membership_id: Uuid::new_v4(),
        };
        let removed = HumanActor {
            user_id: Uuid::new_v4().to_string(),
            membership_id: Uuid::new_v4(),
        };
        let schema = &names.schema;
        platform
            .execute(
                &format!(
                    "INSERT INTO {}(id,name) VALUES($1,'Support')",
                    qualified(schema, "tf_teams")
                ),
                &[&team_id],
            )
            .await?;
        for actor in [&member, &outsider] {
            platform
                .execute(
                    &format!(
                        "INSERT INTO {}(id,user_id,role) VALUES($1,$2,'member')",
                        qualified(schema, "tf_memberships")
                    ),
                    &[&actor.membership_id, &actor.user_id],
                )
                .await?;
        }
        platform.execute(
            &format!("INSERT INTO {}(id,user_id,role,removed_at) VALUES($1,$2,'member',clock_timestamp())", qualified(schema, "tf_memberships")),
            &[&removed.membership_id, &removed.user_id],
        ).await?;
        for membership_id in [member.membership_id, removed.membership_id] {
            platform
                .execute(
                    &format!(
                        "INSERT INTO {}(membership_id,team_id) VALUES($1,$2)",
                        qualified(schema, "tf_member_teams")
                    ),
                    &[&membership_id, &team_id],
                )
                .await?;
        }
        platform
            .execute(
                &format!(
                    "INSERT INTO {}(team_id,asset_id,permission) VALUES($1,$1,'table.create')",
                    qualified(schema, "tf_grants")
                ),
                &[&team_id],
            )
            .await?;
        for (index, actor) in [&admin_actor, &member].into_iter().enumerate() {
            let table_id = Uuid::new_v4();
            let field_id = Uuid::new_v4();
            let numeric_id = Uuid::new_v4();
            let date_id = Uuid::new_v4();
            let timestamp_id = Uuid::new_v4();
            let boolean_id = Uuid::new_v4();
            let definition: TableDefinition = serde_json::from_value(json!({
                "formatVersion": 2, "id": table_id, "owningTeamId": team_id,
                "label": format!("Tickets {index}"),
                "fields": [
                    {"id": field_id, "label": "Title", "kind": "text", "required": false, "maxLength": 1000},
                    {"id": numeric_id, "label": "Amount", "kind": "numeric", "required": false, "precision": 10, "scale": 2},
                    {"id": date_id, "label": "Date", "kind": "date", "required": false},
                    {"id": timestamp_id, "label": "Time", "kind": "timestamp", "required": false},
                    {"id": boolean_id, "label": "Done", "kind": "boolean", "required": false},
                ],
                "uniqueKeys": [],
            }))?;
            let proposal_id = seed_creation(
                &mut platform,
                schema,
                names.uuid,
                actor,
                &[&definition],
                true,
            )
            .await?;
            let config = TableExecutionConfig {
                batch_rows: 2,
                cutover_rows: 1,
            };
            assert_eq!(
                advance_table_proposal(&migration_url, &setup_workspace, proposal_id, &config)
                    .await?,
                AdvanceOutcome::Publish,
            );
            let revision = format!("{:040x}", index + 1);
            publish(&mut runtime, schema, proposal_id, &definition, &revision).await?;
            let (break_sql, restore_sql) = if index == 0 {
                (
                    format!(
                        "ALTER TABLE {} RENAME TO member_teams_unavailable",
                        qualified(schema, "tf_member_teams")
                    ),
                    format!(
                        "ALTER TABLE {} RENAME TO tf_member_teams",
                        qualified(schema, "member_teams_unavailable")
                    ),
                )
            } else {
                (
                    format!(
                        "ALTER TABLE {} RENAME COLUMN membership_id TO unavailable_membership_id",
                        qualified(schema, "tf_member_teams")
                    ),
                    format!(
                        "ALTER TABLE {} RENAME COLUMN unavailable_membership_id TO membership_id",
                        qualified(schema, "tf_member_teams")
                    ),
                )
            };
            platform.batch_execute(&break_sql).await?;
            let probe = match platform
                .query(
                    &format!(
                        "SELECT membership_id FROM {}",
                        qualified(schema, "tf_member_teams")
                    ),
                    &[],
                )
                .await
            {
                Err(error) => TableError::Pg(error),
                Ok(_) => return Err("Broken membership SQL unexpectedly succeeded".into()),
            };
            assert_eq!(
                probe.pg_code(),
                Some(if index == 0 { "42P01" } else { "42703" })
            );
            assert!(!probe.is_schema_pending());
            let message = probe
                .pg_error()
                .and_then(tokio_postgres::Error::as_db_error)
                .ok_or("Missing fault diagnostics")?
                .message();
            assert!(message.contains(if index == 0 {
                "tf_member_teams"
            } else {
                "membership_id"
            }));
            let mut blocked = false;
            for _ in 0..30 {
                if advance_table_proposal(&migration_url, &setup_workspace, proposal_id, &config)
                    .await?
                    == AdvanceOutcome::Blocked
                {
                    blocked = true;
                    break;
                }
            }
            platform.batch_execute(&restore_sql).await?;
            assert!(
                blocked,
                "Programming faults must produce a safe blocked receipt"
            );
            let failed_receipt: Value = platform
                .query_one(
                    &format!(
                        "SELECT receipt FROM {} WHERE proposal_id=$1 ORDER BY attempt DESC LIMIT 1",
                        qualified(schema, "tf_table_proposal_receipts")
                    ),
                    &[&proposal_id],
                )
                .await?
                .try_get("receipt")?;
            assert_eq!(failed_receipt["status"], "failed");
            assert_eq!(failed_receipt["code"], "storage-fault");
            let fields: Vec<_> = failed_receipt
                .as_object()
                .ok_or("Invalid receipt")?
                .keys()
                .map(String::as_str)
                .collect();
            assert_eq!(fields, ["code", "executionId", "status"]);
            platform.execute(
                &format!("INSERT INTO {}(proposal_id,digest,membership_id,command_id,sequence,operation) SELECT id,digest,membership_id,$2,0,'resume' FROM {} WHERE id=$1", qualified(schema, "tf_table_proposal_controls"), qualified(schema, "tf_table_proposals")),
                &[&proposal_id, &Uuid::new_v4()],
            ).await?;
            let mut completed = false;
            for _ in 0..30 {
                match advance_table_proposal(&migration_url, &setup_workspace, proposal_id, &config)
                    .await?
                {
                    AdvanceOutcome::Completed => {
                        completed = true;
                        break;
                    }
                    AdvanceOutcome::More | AdvanceOutcome::Wait => {}
                    other => return Err(format!("Creation failed to complete: {other:?}").into()),
                }
            }
            assert!(completed, "Creation did not converge");
            let tx = runtime.transaction().await?;
            let generation = active_generation(&tx, schema, table_id).await?;
            assert_eq!(generation.revision, revision);
            assert_eq!(generation.state, "active");
            assert_eq!(
                serde_json::to_value(&generation.definition)?,
                serde_json::to_value(&definition)?
            );
            let audience = destination_audience(&tx, schema, table_id).await?;
            let raw_history_readable: bool = tx
                .query_one(
                    "SELECT has_table_privilege(current_user,$1,'SELECT') AS allowed",
                    &[&qualified(schema, "tf_table_row_history_data")],
                )
                .await?
                .try_get("allowed")?;
            assert!(!raw_history_readable);
            let mut expected = vec![
                admin_actor.membership_id.to_string(),
                member.membership_id.to_string(),
            ];
            expected.sort();
            assert_eq!(audience["members"], json!(expected));
            assert_eq!(audience["teams"], json!([team_id]));
            for authorized in [&admin_actor, &member] {
                require_table_creation(&tx, schema, authorized, team_id).await?;
                assert!(matches!(
                    require_table_creation(&tx, schema, authorized, Uuid::new_v4()).await,
                    Err(AccessError::Denied)
                ));
            }
            let mismatched = HumanActor {
                user_id: outsider.user_id.clone(),
                ..admin_actor.clone()
            };
            for denied in [&outsider, &removed, &mismatched] {
                assert!(matches!(
                    require_table_creation(&tx, schema, denied, team_id).await,
                    Err(AccessError::Denied)
                ));
                for permission in [
                    "table.schema.manage",
                    "table.row.create",
                    "table.row.read",
                    "table.row.update",
                    "table.row.delete",
                ] {
                    assert!(matches!(
                        require_table_permission(&tx, schema, denied, table_id, permission).await,
                        Err(AccessError::Denied)
                    ));
                }
            }
            tx.commit().await?;
            for (writer_index, writer) in [&admin_actor, &member].into_iter().enumerate() {
                let record_id = Uuid::new_v4();
                let mut values: TableValues = serde_json::from_value(json!({
                    field_id.to_string(): {"kind": "text", "value": "Parity row"},
                    numeric_id.to_string(): {"kind": "numeric", "value": "12.50"},
                    date_id.to_string(): {"kind": "date", "value": "2026-01-02"},
                    timestamp_id.to_string(): {"kind": "timestamp", "value": "2026-01-02T03:04:05.000Z"},
                    boolean_id.to_string(): {"kind": "boolean", "value": true},
                }))?;
                if writer_index == 1 {
                    for id in [numeric_id, date_id, timestamp_id, boolean_id] {
                        values.insert(id.to_string(), Value::Null);
                    }
                }
                let tx = runtime.transaction().await?;
                require_table_permission(&tx, schema, writer, table_id, "table.row.create").await?;
                lock_catalogs(&tx, schema, &[table_id], false).await?;
                lock_identities(
                    &tx,
                    schema,
                    &[tulipfarm_tables::store::Endpoint {
                        table_id,
                        record_id,
                    }],
                )
                .await?;
                let token = persist_mutation(
                    &tx, schema, &generation, record_id, None, Some(&values),
                    &json!({"kind": "human", "userId": writer.user_id, "membershipId": writer.membership_id}),
                    "create", None, false,
                ).await?;
                tx.commit().await?;
                for reader in [&admin_actor, &member] {
                    let tx = runtime.transaction().await?;
                    require_table_permission(&tx, schema, reader, table_id, "table.row.read")
                        .await?;
                    let record = read_record(&tx, schema, &generation, record_id)
                        .await?
                        .ok_or("Missing row")?;
                    assert_eq!(record.token, token);
                    assert_eq!(record.values, values);
                    let page = read_records(&tx, schema, &generation, None, Some(&[record_id]), 10)
                        .await?;
                    assert_eq!(page.len(), 1);
                    assert_eq!(page[0].id, record_id);
                    let mut history_fields: Vec<Uuid> = tx.query_one(
                        &format!("SELECT field_ids FROM {} WHERE table_id=$1 AND row_id=$2 AND operation='create'", qualified(schema, "tf_table_row_history")),
                        &[&table_id, &record_id],
                    ).await?.try_get("field_ids")?;
                    history_fields.sort();
                    let mut expected =
                        vec![field_id, numeric_id, date_id, timestamp_id, boolean_id];
                    expected.sort();
                    assert_eq!(history_fields, expected);
                    tx.commit().await?;
                }
                let tx = migration.transaction().await?;
                tx.batch_execute(&format!(
                    "SET LOCAL ROLE {}",
                    escape_identifier(&names.custom_owner)
                ))
                .await?;
                let mut transformed = values.clone();
                transformed.insert(
                    field_id.to_string(),
                    json!({"kind": "text", "value": "Transformed row"}),
                );
                stage_transform_history(
                    &tx, schema, &generation, record_id, token, &values, &transformed,
                    &json!({"kind": "human", "userId": writer.user_id, "membershipId": writer.membership_id}),
                ).await?;
                let transformed_fields: Vec<Uuid> = tx.query_one(
                    &format!("SELECT field_ids FROM {} WHERE generation_id=$1 AND row_id=$2 AND operation='transform'", qualified(schema, "tf_table_row_history_data")),
                    &[&generation.id, &record_id],
                ).await?.try_get("field_ids")?;
                assert_eq!(transformed_fields, [field_id]);
                tx.rollback().await?;
            }
            let receipt: Value = platform.query_one(
                &format!("SELECT receipt FROM {} WHERE proposal_id=$1 AND receipt->>'status'='completed'", qualified(schema, "tf_table_proposal_receipts")),
                &[&proposal_id],
            ).await?.get("receipt");
            assert_eq!(receipt["status"], "completed");
            let events = platform.query(
                &format!("SELECT kind,membership_ids FROM {} WHERE source_id=$1 AND kind IN ('definition','rows') ORDER BY kind", qualified(schema, "tf_recommendation_events")),
                &[&table_id.to_string()],
            ).await?;
            assert_eq!(events.len(), 2);
            for event in events {
                let mut actual: Vec<Uuid> = event.try_get("membership_ids")?;
                actual.sort();
                let mut expected = vec![admin_actor.membership_id, member.membership_id];
                expected.sort();
                assert_eq!(actual, expected);
            }
            table_read_grant_edges(
                &platform,
                &mut runtime,
                schema,
                names.uuid,
                &admin_actor,
                &outsider,
                table_id,
            )
            .await?;
            let mut denied_definition = definition.clone();
            denied_definition.id = Uuid::new_v4();
            let denied_proposal = seed_creation(
                &mut platform,
                schema,
                names.uuid,
                &outsider,
                &[&denied_definition],
                true,
            )
            .await?;
            assert_eq!(
                advance_table_proposal(&migration_url, &setup_workspace, denied_proposal, &config)
                    .await?,
                AdvanceOutcome::Blocked,
            );
            let denied_receipt: Value = platform
                .query_one(
                    &format!(
                        "SELECT receipt FROM {} WHERE proposal_id=$1 ORDER BY attempt DESC LIMIT 1",
                        qualified(schema, "tf_table_proposal_receipts")
                    ),
                    &[&denied_proposal],
                )
                .await?
                .try_get("receipt")?;
            assert_eq!(denied_receipt["status"], "failed");
            assert_eq!(denied_receipt["code"], "access-denied");
            assert!(
                platform
                    .query_opt(
                        &format!(
                            "SELECT 1 FROM {} WHERE id=$1",
                            qualified(schema, "tf_table_catalog")
                        ),
                        &[&denied_definition.id],
                    )
                    .await?
                    .is_none()
            );
            let empty_digest = table_proposal_digest(&json!([]))?;
            for (kind, auto) in [("archive", false), ("archive", true), ("restore", true)] {
                let proposal_id = seed_proposal(
                    &mut platform,
                    schema,
                    names.uuid,
                    &admin_actor,
                    vec![json!({
                        "input": {"kind": kind, "tableId": table_id, "dependsOn": [], "expectedRevision": revision},
                        "before": definition, "after": definition, "effectCount": 0, "effectsDigest": empty_digest,
                        "freshnessDigest": empty_digest, "importSources": [],
                    })],
                    false,
                )
                .await?;
                let policy = qualified(schema, "tf_action_review");
                if !auto {
                    platform
                        .batch_execute(&format!("UPDATE {policy} SET mode='legacy' WHERE id=1"))
                        .await?;
                }
                let mut outcome = AdvanceOutcome::More;
                for _ in 0..10 {
                    outcome = advance_table_proposal(
                        &migration_url,
                        &setup_workspace,
                        proposal_id,
                        &config,
                    )
                    .await?;
                    if outcome != AdvanceOutcome::More {
                        break;
                    }
                }
                platform
                    .batch_execute(&format!("UPDATE {policy} SET mode='auto' WHERE id=1"))
                    .await?;
                assert_eq!(outcome == AdvanceOutcome::Completed, auto, "{kind} {auto}");
            }
            earlier_chat_steps_advance_pins(&mut platform, schema, names.uuid, &admin_actor)
                .await?;
        }
        for actor in [&admin_actor, &member] {
            let [suppliers, shipments] = ["Suppliers", "Shipments"].map(|label| {
                serde_json::from_value::<TableDefinition>(json!({
                    "formatVersion": 2, "id": Uuid::new_v4(), "owningTeamId": team_id, "label": label,
                    "fields": [{"id": Uuid::new_v4(), "label": "Title", "kind": "text", "required": false, "maxLength": 1000}],
                    "uniqueKeys": [],
                }))
            });
            let proposal_id = seed_creation(
                &mut platform,
                schema,
                names.uuid,
                actor,
                &[&suppliers?, &shipments?],
                false,
            )
            .await?;
            let config = TableExecutionConfig {
                batch_rows: 2,
                cutover_rows: 1,
            };
            assert_eq!(
                advance_table_proposal(&migration_url, &setup_workspace, proposal_id, &config)
                    .await?,
                AdvanceOutcome::Publish,
            );
        }
        library_file_edges(
            &platform,
            [&mut runtime, &mut migration],
            schema,
            names.uuid,
            &member,
            &outsider,
            185,
        )
        .await?;
        for case in skill_file_cases() {
            skill_file_apply(
                &mut platform,
                &mut runtime,
                schema,
                &migration_url,
                names.uuid,
                [&member, &outsider],
                team_id,
                &case,
            )
            .await?;
        }
        previous_schema_edges(
            &mut platform,
            &platform_url,
            &lock_config,
            &previous_id,
            [&member, &outsider],
            team_id,
        )
        .await?;
        agent_grant_edges(
            &platform,
            &mut runtime,
            schema,
            names.uuid,
            [&admin_actor, &member, &outsider],
            team_id,
        )
        .await?;
        cleanup_lock_contention(
            &mut platform,
            &lock_config,
            schema,
            &migration_url,
            &setup_workspace,
        )
        .await?;
        advance_timeout_recovery(
            &mut platform,
            &mut runtime,
            &lock_config,
            schema,
            &migration_url,
            names.uuid,
            &admin_actor,
            team_id,
        )
        .await?;
        database_diagnostics(&mut platform, schema).await?;
        Ok::<(), Box<dyn Error + Send + Sync>>(())
    });
    let result = tokio::time::timeout(Duration::from_secs(110), &mut setup).await;
    if result.is_err() {
        setup.abort();
        let _ = setup.await;
    }
    admin
        .batch_execute(&format!("DROP DATABASE IF EXISTS {db} WITH (FORCE)"))
        .await?;
    for role in [
        &names.runtime,
        &names.migration,
        &names.confirmation,
        &names.custom_owner,
        &previous_names.runtime,
        &previous_names.migration,
        &previous_names.confirmation,
        &previous_names.custom_owner,
    ] {
        admin
            .batch_execute(&format!("DROP ROLE IF EXISTS {}", escape_identifier(role)))
            .await?;
    }
    admin
        .batch_execute(&format!("DROP ROLE IF EXISTS {role}"))
        .await?;
    result???;
    Ok(())
}

async fn table_read_grant_edges(
    platform: &Client,
    runtime: &mut Client,
    schema: &str,
    workspace_id: Uuid,
    admin: &HumanActor,
    outsider: &HumanActor,
    table_id: Uuid,
) -> TestResult {
    let mut readers = Vec::new();
    for permission in ["table.row.read", "table.schema.manage"] {
        let team_id = Uuid::new_v4();
        let actor = HumanActor {
            membership_id: Uuid::new_v4(),
            user_id: Uuid::new_v4().to_string(),
        };
        platform
            .execute(
                &format!(
                    "INSERT INTO {} (id, name) VALUES ($1, $2)",
                    qualified(schema, "tf_teams")
                ),
                &[&team_id, &format!("readers-{team_id}")],
            )
            .await?;
        platform
            .execute(
                &format!(
                    "INSERT INTO {} (id, user_id, role) VALUES ($1, $2, 'member')",
                    qualified(schema, "tf_memberships")
                ),
                &[&actor.membership_id, &actor.user_id],
            )
            .await?;
        platform
            .execute(
                &format!(
                    "INSERT INTO {} (membership_id, team_id) VALUES ($1, $2)",
                    qualified(schema, "tf_member_teams")
                ),
                &[&actor.membership_id, &team_id],
            )
            .await?;
        platform
            .execute(
                &format!(
                    "INSERT INTO {} (team_id, asset_id, permission) VALUES ($1, $2, $3)",
                    qualified(schema, "tf_grants")
                ),
                &[&team_id, &table_id, &permission],
            )
            .await?;
        readers.push(actor);
    }
    let row_reader = &readers[0];
    let schema_reader = &readers[1];
    let tx = runtime.transaction().await?;
    for (actor, schema_allowed, rows_allowed) in [
        (admin, true, true),
        (row_reader, true, true),
        (schema_reader, true, false),
        (outsider, false, false),
    ] {
        for (kind, allowed) in [
            ("table-schema", schema_allowed),
            ("table-rows", rows_allowed),
        ] {
            let result = require_table_sources(
                &tx,
                schema,
                workspace_id,
                actor,
                &[json!({"kind": kind, "tableId": table_id})],
            )
            .await;
            if allowed {
                result?;
                let generation = active_generation(&tx, schema, table_id).await?;
                assert_eq!(generation.definition.id, table_id);
                if kind == "table-rows" {
                    let rows = read_records(&tx, schema, &generation, None, None, 10).await?;
                    assert_eq!(rows.len(), 2);
                    for row in rows {
                        assert_eq!(
                            read_record(&tx, schema, &generation, row.id)
                                .await?
                                .ok_or("Missing row")?
                                .values,
                            row.values,
                        );
                    }
                }
            } else {
                assert!(matches!(result, Err(AccessError::Denied)));
            }
        }
        for permission in ["table.row.create", "table.row.update", "table.row.delete"] {
            let result = require_table_permission(&tx, schema, actor, table_id, permission).await;
            if actor == admin {
                result?;
            } else {
                assert!(matches!(result, Err(AccessError::Denied)));
            }
        }
    }
    tx.commit().await?;
    platform
        .execute(
            &format!(
                "UPDATE {} SET archived_at = clock_timestamp() WHERE id = $1",
                qualified(schema, "tf_table_catalog")
            ),
            &[&table_id],
        )
        .await?;
    let tx = runtime.transaction().await?;
    for actor in [admin, row_reader] {
        require_table_permission(&tx, schema, actor, table_id, "table.row.read").await?;
        assert!(matches!(
            active_generation(&tx, schema, table_id).await,
            Err(TableError::Generation(code)) if code == "not-active"
        ));
    }
    assert!(matches!(
        require_table_sources(
            &tx,
            schema,
            workspace_id,
            outsider,
            &[json!({"kind": "table-rows", "tableId": table_id})]
        )
        .await,
        Err(AccessError::Denied)
    ));
    tx.commit().await?;
    platform
        .execute(
            &format!(
                "UPDATE {} SET archived_at = NULL WHERE id = $1",
                qualified(schema, "tf_table_catalog")
            ),
            &[&table_id],
        )
        .await?;
    platform
        .execute(
            &format!(
                "DELETE FROM {} WHERE membership_id = $1",
                qualified(schema, "tf_member_teams")
            ),
            &[&row_reader.membership_id],
        )
        .await?;
    let tx = runtime.transaction().await?;
    assert!(matches!(
        require_table_sources(
            &tx,
            schema,
            workspace_id,
            row_reader,
            &[json!({"kind": "table-rows", "tableId": table_id})]
        )
        .await,
        Err(AccessError::Denied)
    ));
    require_table_sources(
        &tx,
        schema,
        workspace_id,
        admin,
        &[json!({"kind": "table-rows", "tableId": table_id})],
    )
    .await?;
    assert_eq!(
        active_generation(&tx, schema, table_id)
            .await?
            .definition
            .id,
        table_id
    );
    tx.commit().await?;
    Ok(())
}

async fn library_file_edges(
    platform: &Client,
    clients: [&mut Client; 2],
    schema: &str,
    workspace_id: Uuid,
    member: &HumanActor,
    other: &HumanActor,
    common_version: i32,
) -> TestResult {
    let current = common_version >= 185;
    let files = qualified(schema, "tf_files");
    let grants = qualified(schema, "tf_file_grants");
    let shared = Uuid::new_v4();
    let folder = Uuid::new_v4();
    let file = Uuid::new_v4();
    let chat = Uuid::new_v4();
    let message = Uuid::new_v4();
    for (id, parent) in [(shared, None), (folder, Some(shared))] {
        platform
            .execute(
                &format!("INSERT INTO {files}(id,parent_id,kind,name,creator_membership_id,ready) VALUES($1,$2,'folder',$3,$4,true)"),
                &[&id, &parent, &id.to_string(), &other.membership_id],
            )
            .await?;
    }
    platform
        .execute(
            &format!("INSERT INTO {files}(id,parent_id,kind,name,creator_membership_id,ready,object_key,size,media_type,sha256) VALUES($1,$2,'file','Contacts',$3,true,$4,1,'text/csv',$5)"),
            &[&file, &shared, &other.membership_id, &Uuid::new_v4(), &"c".repeat(64)],
        )
        .await?;
    platform
        .execute(
            &format!("INSERT INTO {grants}(item_id,subject_kind,subject_id,role) VALUES($1,'individual',$2,'viewer')"),
            &[&shared, &member.membership_id],
        )
        .await?;
    platform
        .execute(
            &format!(
                "INSERT INTO {}(id,kind,owner_user_id,owner_membership_id) VALUES($1,'private',$2,$3)",
                qualified(schema, "tf_conversations")
            ),
            &[&chat, &member.user_id, &member.membership_id],
        )
        .await?;
    platform
        .execute(
            &format!(
                "INSERT INTO {}(id,conversation_id,author_kind,membership_id,sequence) VALUES($1,$2,'human',$3,1)",
                qualified(schema, "tf_conversation_messages")
            ),
            &[&message, &chat, &member.membership_id],
        )
        .await?;
    platform
        .execute(
            &format!(
                "INSERT INTO {}(conversation_id,message_id,ordinal,kind,file_id) VALUES($1,$2,0,'file',$3)",
                qualified(schema, "tf_conversation_parts")
            ),
            &[&chat, &message, &file],
        )
        .await?;
    let read = json!({"readAt": "2026-01-01T00:00:00Z", "sha256": "c".repeat(64), "representation": "text"});
    let library = |id: Uuid, read: &Value| json!({"kind": "library-file", "fileId": id, "membershipId": member.membership_id, "read": read});
    let attached = |conversation: Uuid| json!({"kind": "tulipfarm-file", "fileId": file, "conversationId": conversation, "membershipId": member.membership_id, "read": read});
    let sources = [
        ("listed folder", library(folder, &Value::Null), current),
        ("listed file", library(file, &Value::Null), true),
        ("read file", library(file, &read), true),
        ("attached file", attached(chat), true),
        ("folder cited as a file", library(folder, &read), false),
        ("file from another chat", attached(Uuid::new_v4()), false),
    ];
    let mut failures = Vec::new();
    for client in clients {
        let role: String = client
            .query_one("SELECT current_user::text", &[])
            .await?
            .try_get(0)?;
        for (state, readable) in [
            ("shared", true),
            ("trashed_at", false),
            ("deleting_at", !current),
            ("unshared", false),
        ] {
            let (change, undo) = match state {
                "shared" => (String::new(), String::new()),
                "unshared" => (
                    format!("DELETE FROM {grants} WHERE item_id='{shared}'"),
                    format!(
                        "INSERT INTO {grants}(item_id,subject_kind,subject_id,role) VALUES('{shared}','individual','{}','viewer')",
                        member.membership_id
                    ),
                ),
                column => (
                    format!("UPDATE {files} SET {column}=now() WHERE id='{shared}'"),
                    format!("UPDATE {files} SET {column}=NULL WHERE id='{shared}'"),
                ),
            };
            platform.batch_execute(&change).await?;
            for (name, source, valid) in &sources {
                let valid =
                    *valid && (current || *name != "attached file" || role.ends_with("_runtime"));
                let tx = client.transaction().await?;
                let result = require_table_sources(
                    &tx,
                    schema,
                    workspace_id,
                    member,
                    std::slice::from_ref(source),
                )
                .await;
                if !matches!(
                    (&result, valid && readable),
                    (Ok(()), true) | (Err(AccessError::Denied), false)
                ) {
                    failures.push(format!("{role}: {name} ({state}): {result:?}"));
                }
            }
            platform.batch_execute(&undo).await?;
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
    Ok(())
}

struct SkillFileCase {
    name: &'static str,
    nested: bool,
    kept: bool,
}

fn skill_file_cases() -> [SkillFileCase; 4] {
    [
        ("source kept", false, true),
        ("source lost", false, false),
        ("nested source kept", true, true),
        ("nested source lost", true, false),
    ]
    .map(|(name, nested, kept)| SkillFileCase { name, nested, kept })
}

#[allow(clippy::too_many_arguments)]
async fn skill_file_apply(
    platform: &mut Client,
    runtime: &mut Client,
    schema: &str,
    migration_url: &str,
    workspace_id: Uuid,
    [member, other]: [&HumanActor; 2],
    team_id: Uuid,
    case: &SkillFileCase,
) -> TestResult {
    let files = qualified(schema, "tf_files");
    let grants = qualified(schema, "tf_file_grants");
    let [source, made, derived, skill, invocation] = [(); 5].map(|()| Uuid::new_v4());
    let revision = "d".repeat(64);
    for (id, creator) in [(source, other), (made, member), (derived, member)] {
        platform
            .execute(
                &format!("INSERT INTO {files}(id,kind,name,creator_membership_id,ready,object_key,size,media_type,sha256) VALUES($1,'file',$2,$3,true,$4,1,'text/csv',$5)"),
                &[&id, &id.to_string(), &creator.membership_id, &Uuid::new_v4(), &"c".repeat(64)],
            )
            .await?;
    }
    platform
        .execute(
            &format!("INSERT INTO {grants}(item_id,subject_kind,subject_id,role) VALUES($1,'individual',$2,'viewer')"),
            &[&source, &member.membership_id],
        )
        .await?;
    platform
        .execute(
            &format!(
                "WITH skill AS (INSERT INTO {}(id,creator_id,saved_revision,active_revision,enabled) VALUES($1,$2,$3,$3,true) RETURNING id) \
                 INSERT INTO {}(skill_id,revision,definition,author_id) SELECT id,$3,'{{}}',$2 FROM skill",
                qualified(schema, "tf_workspace_skills"),
                qualified(schema, "tf_workspace_skill_revisions")
            ),
            &[&skill, &member.membership_id, &revision],
        )
        .await?;
    platform
        .execute(
            &format!(
                "INSERT INTO {}(id,membership_id,skill_id,revision,request,sources,scope) VALUES($1,$2,$3,$4,'{{}}','[]','{{}}')",
                qualified(schema, "tf_skill_invocations")
            ),
            &[&invocation, &member.membership_id, &skill, &revision],
        )
        .await?;
    let read = |id: Uuid| {
        json!([{"kind": "library-file", "fileId": id, "membershipId": member.membership_id,
            "read": {"readAt": "2026-01-01T00:00:00Z", "sha256": "c".repeat(64), "representation": "text"}}])
    };
    platform
        .execute(
            &format!(
                "WITH review AS (INSERT INTO {}(skill_id,revision,reviewer_id) VALUES($1,$2,$3) RETURNING skill_id) \
                 INSERT INTO {}(skill_id,membership_id,permission) SELECT skill_id,$3,'read' FROM review",
                qualified(schema, "tf_workspace_skill_reviews"),
                qualified(schema, "tf_skill_person_grants")
            ),
            &[&skill, &revision, &member.membership_id],
        )
        .await?;
    let built_from = |id: Uuid| {
        let mut sources = read(id);
        if let Some(sources) = sources.as_array_mut() {
            sources
                .push(json!({"kind": "workspace-skill", "skillId": skill, "revision": revision}));
            sources.push(json!({"kind": "file", "fileId": id}));
        }
        sources
    };
    for (id, sources) in [(made, built_from(source)), (derived, built_from(made))] {
        platform
            .execute(
                &format!(
                    "INSERT INTO {}(file_id,invocation_id,sources) VALUES($1,$2,$3)",
                    qualified(schema, "tf_file_skill_sources")
                ),
                &[&id, &invocation, &sources],
            )
            .await?;
    }
    let definition: TableDefinition = serde_json::from_value(json!({
        "formatVersion": 2, "id": Uuid::new_v4(), "owningTeamId": team_id, "label": case.name,
        "fields": [{"id": Uuid::new_v4(), "label": "Title", "kind": "text", "required": false, "maxLength": 1000}],
        "uniqueKeys": [],
    }))?;
    let proposal_id = seed_sourced_proposal(
        platform,
        schema,
        workspace_id,
        member,
        creation_plans(&[&definition])?,
        &read(if case.nested { derived } else { made }),
        true,
    )
    .await?;
    let workspace = workspace_id.hyphenated().to_string();
    let config = TableExecutionConfig {
        batch_rows: 8,
        cutover_rows: 1,
    };
    assert_eq!(
        advance_table_proposal(migration_url, &workspace, proposal_id, &config).await?,
        AdvanceOutcome::Publish,
        "{}",
        case.name
    );
    let commit = format!("{}00000000", definition.id.simple());
    publish(runtime, schema, proposal_id, &definition, &commit).await?;
    if !case.kept {
        platform
            .execute(
                &format!("DELETE FROM {grants} WHERE item_id=$1"),
                &[&source],
            )
            .await?;
    }
    let mut outcome = AdvanceOutcome::More;
    for _ in 0..30 {
        outcome = advance_table_proposal(migration_url, &workspace, proposal_id, &config).await?;
        if !matches!(outcome, AdvanceOutcome::More | AdvanceOutcome::Wait) {
            break;
        }
    }
    let receipt: Value = platform
        .query_one(
            &format!(
                "SELECT receipt FROM {} WHERE proposal_id=$1 ORDER BY attempt DESC LIMIT 1",
                qualified(schema, "tf_table_proposal_receipts")
            ),
            &[&proposal_id],
        )
        .await?
        .try_get("receipt")?;
    let expected = if case.kept {
        (AdvanceOutcome::Completed, Value::Null)
    } else {
        (AdvanceOutcome::Blocked, json!("access-denied"))
    };
    assert_eq!(
        (outcome, receipt["code"].clone()),
        expected,
        "{}",
        case.name
    );
    Ok(())
}

async fn previous_schema_edges(
    platform: &mut Client,
    platform_url: &str,
    platform_config: &Config,
    workspace_id: &str,
    [member, other]: [&HumanActor; 2],
    team_id: Uuid,
) -> TestResult {
    let passwords = ProvisionPasswords {
        runtime: Uuid::new_v4().simple().to_string(),
        migration: Uuid::new_v4().simple().to_string(),
        confirmation: Uuid::new_v4().simple().to_string(),
    };
    platform
        .batch_execute("DELETE FROM database_management.common_target")
        .await?;
    let names = provision_workspace(
        platform_url,
        workspace_id,
        &passwords,
        &member.user_id,
        member.membership_id,
        &embedded_common_migrations()[..184],
        &NoopProvisionHooks,
    )
    .await?;
    let schema = &names.schema;
    platform
        .execute(
            "INSERT INTO app.workspaces(id,request_id,created_by,name,slug) SELECT $1,$2,id,'Previous',$3 FROM app.users LIMIT 1",
            &[&names.uuid, &Uuid::new_v4(), &format!("ws-{}", names.uuid.simple())],
        )
        .await?;
    platform
        .execute(
            "INSERT INTO app.workspace_storage(workspace_id) VALUES($1)",
            &[&names.uuid],
        )
        .await?;
    let applied: i64 = platform
        .query_one(
            &format!(
                "SELECT count(*) FROM {}",
                qualified(schema, "tf_common_migrations")
            ),
            &[],
        )
        .await?
        .get(0);
    assert_eq!(applied, 184);
    platform
        .execute(
            &format!(
                "INSERT INTO {}(id,user_id,role) VALUES($1,$2,'member')",
                qualified(schema, "tf_memberships")
            ),
            &[&other.membership_id, &other.user_id],
        )
        .await?;
    platform
        .execute(
            &format!(
                "INSERT INTO {}(id,name) VALUES($1,'Support')",
                qualified(schema, "tf_teams")
            ),
            &[&team_id],
        )
        .await?;
    let mut runtime_config = platform_config.clone();
    runtime_config
        .user(&names.runtime)
        .password(&passwords.runtime);
    let mut runtime = connect(&runtime_config).await?;
    let mut migration_config = platform_config.clone();
    migration_config
        .user(&names.migration)
        .password(&passwords.migration);
    let mut migration = connect(&migration_config).await?;
    library_file_edges(
        platform,
        [&mut runtime, &mut migration],
        schema,
        names.uuid,
        member,
        other,
        184,
    )
    .await?;
    let (_, endpoint) = platform_url.split_once('@').ok_or("Invalid URL")?;
    let migration_url = format!(
        "postgresql://{}:{}@{endpoint}",
        names.migration, passwords.migration
    );
    for case in skill_file_cases().into_iter().filter(|case| case.kept) {
        skill_file_apply(
            platform,
            &mut runtime,
            schema,
            &migration_url,
            names.uuid,
            [member, other],
            team_id,
            &case,
        )
        .await?;
    }
    Ok(())
}

async fn agent_grant_edges(
    platform: &Client,
    runtime: &mut Client,
    schema: &str,
    workspace_id: Uuid,
    actors: [&HumanActor; 3],
    team_id: Uuid,
) -> TestResult {
    let [admin, member, outsider] = actors;
    let agent_id = Uuid::new_v4();
    let definition_revision = "c".repeat(64);
    let saved_revision: String = platform
        .query_one(
            &format!(
                "SELECT revision FROM {} WHERE id = 1",
                qualified(schema, "tf_soul_head")
            ),
            &[],
        )
        .await?
        .try_get("revision")?;
    platform
        .execute(
            &format!(
                "INSERT INTO {} (id, owning_team_id, display_name) VALUES ($1, $2, 'Parity agent')",
                qualified(schema, "tf_agents")
            ),
            &[&agent_id, &team_id],
        )
        .await?;
    platform
        .execute(
            &format!(
                "INSERT INTO {} (agent_id, revision, definition) VALUES ($1, $2, '{{}}')",
                qualified(schema, "tf_agent_definitions")
            ),
            &[&agent_id, &definition_revision],
        )
        .await?;
    platform.execute(
        &format!("INSERT INTO {} (agent_id, soul_revision, definition_revision, projection) VALUES ($1, $2, $3, '{{}}')", qualified(schema, "tf_agent_saved_revisions")),
        &[&agent_id, &saved_revision, &definition_revision],
    ).await?;
    platform
        .execute(
            &format!(
                "UPDATE {} SET saved_revision = $2 WHERE id = $1",
                qualified(schema, "tf_agents")
            ),
            &[&agent_id, &saved_revision],
        )
        .await?;
    let source =
        json!({"kind": "agent-definition", "agentId": agent_id, "revision": definition_revision});
    let tx = runtime.transaction().await?;
    for actor in [admin, member, outsider] {
        for permission in [AgentPermission::Read, AgentPermission::Invoke] {
            assert!(matches!(
                require_agent_grant(&tx, schema, actor, agent_id, permission).await,
                Err(AccessError::Denied)
            ));
        }
    }
    tx.commit().await?;
    for permission in ["invoke", "read"] {
        platform
            .execute(
                &format!(
                    "INSERT INTO {} (agent_id, team_id, permission) VALUES ($1, $2, $3)",
                    qualified(schema, "tf_agent_grants")
                ),
                &[&agent_id, &team_id, &permission],
            )
            .await?;
        let tx = runtime.transaction().await?;
        require_agent_grant(&tx, schema, member, agent_id, AgentPermission::Invoke).await?;
        let result = require_table_sources(
            &tx,
            schema,
            workspace_id,
            member,
            std::slice::from_ref(&source),
        )
        .await;
        if permission == "read" {
            result?;
            require_agent_grant(&tx, schema, member, agent_id, AgentPermission::Read).await?;
        } else {
            assert!(matches!(result, Err(AccessError::Denied)));
        }
        for actor in [admin, outsider] {
            assert!(matches!(
                require_agent_grant(&tx, schema, actor, agent_id, AgentPermission::Invoke).await,
                Err(AccessError::Denied)
            ));
        }
        tx.commit().await?;
    }
    platform
        .execute(
            &format!(
                "UPDATE {} SET permission = 'manage' WHERE agent_id = $1 AND permission = 'read'",
                qualified(schema, "tf_agent_grants")
            ),
            &[&agent_id],
        )
        .await?;
    platform.execute(
            &format!("INSERT INTO {} (agent_id, membership_id, permission) VALUES ($1, $2, 'manage'), ($1, $2, 'invoke')", qualified(schema, "tf_agent_person_grants")),
            &[&agent_id, &outsider.membership_id],
    ).await?;
    let tx = runtime.transaction().await?;
    for actor in [member, outsider] {
        for permission in [
            AgentPermission::Read,
            AgentPermission::Manage,
            AgentPermission::Invoke,
        ] {
            require_agent_grant(&tx, schema, actor, agent_id, permission).await?;
        }
        require_table_sources(
            &tx,
            schema,
            workspace_id,
            actor,
            std::slice::from_ref(&source),
        )
        .await?;
        for permission in [AgentPermission::Edit, AgentPermission::Delete] {
            assert!(matches!(
                require_agent_grant(&tx, schema, actor, agent_id, permission).await,
                Err(AccessError::Denied)
            ));
        }
    }
    tx.commit().await?;
    set_agent_deleted(platform, schema, agent_id, true).await?;
    let tx = runtime.transaction().await?;
    for actor in [member, outsider] {
        for permission in [AgentPermission::Read, AgentPermission::Invoke] {
            assert!(matches!(
                require_agent_grant(&tx, schema, actor, agent_id, permission).await,
                Err(AccessError::Denied)
            ));
        }
        require_table_sources(
            &tx,
            schema,
            workspace_id,
            actor,
            std::slice::from_ref(&source),
        )
        .await?;
    }
    assert!(matches!(
        require_table_sources(
            &tx,
            schema,
            workspace_id,
            admin,
            std::slice::from_ref(&source),
        )
        .await,
        Err(AccessError::Denied)
    ));
    tx.commit().await?;
    set_agent_deleted(platform, schema, agent_id, false).await?;
    platform
        .execute(
            &format!(
                "DELETE FROM {} WHERE agent_id = $1",
                qualified(schema, "tf_agent_grants")
            ),
            &[&agent_id],
        )
        .await?;
    let tx = runtime.transaction().await?;
    for permission in [AgentPermission::Read, AgentPermission::Invoke] {
        assert!(matches!(
            require_agent_grant(&tx, schema, member, agent_id, permission).await,
            Err(AccessError::Denied)
        ));
        require_agent_grant(&tx, schema, outsider, agent_id, permission).await?;
    }
    tx.commit().await?;
    platform
        .execute(
            &format!(
                "DELETE FROM {} WHERE agent_id = $1",
                qualified(schema, "tf_agent_person_grants")
            ),
            &[&agent_id],
        )
        .await?;
    let tx = runtime.transaction().await?;
    for permission in [AgentPermission::Read, AgentPermission::Invoke] {
        assert!(matches!(
            require_agent_grant(&tx, schema, outsider, agent_id, permission).await,
            Err(AccessError::Denied)
        ));
    }
    tx.commit().await?;
    Ok(())
}

async fn set_agent_deleted(
    platform: &Client,
    schema: &str,
    agent_id: Uuid,
    deleted: bool,
) -> TestResult {
    platform
        .execute(
            &format!(
                "UPDATE {} SET deleted_at = CASE WHEN $2 THEN now() END WHERE id = $1",
                qualified(schema, "tf_agents")
            ),
            &[&agent_id, &deleted],
        )
        .await?;
    Ok(())
}

async fn hold_authorization(client: &Client, schema: &str) -> TestResult {
    client.batch_execute("BEGIN").await?;
    client
        .execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 518204))",
            &[&schema],
        )
        .await?;
    Ok(())
}

async fn cleanup_lock_contention(
    platform: &mut Client,
    lock_config: &Config,
    schema: &str,
    migration_url: &str,
    workspace_id: &str,
) -> TestResult {
    let imports = qualified(schema, "tf_table_import_objects");
    let object_key = format!(
        "{workspace_id}/resource-imports/{}/{}/result-{}.json",
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4()
    );
    platform
        .execute(
            &format!(
                "INSERT INTO {imports}(object_key,membership_id,conversation_id,turn_id,kind,reference_id,last_used_at) \
                 VALUES($1,$2,$2,$2,'integration',$2,clock_timestamp()-interval '31 days')"
            ),
            &[&object_key, &Uuid::new_v4()],
        )
        .await?;
    let pending =
        format!("SELECT cleanup_pending_at IS NOT NULL FROM {imports} WHERE object_key=$1");
    let holder = connect(lock_config).await?;

    hold_authorization(&holder, schema).await?;
    let deferred = run_table_cleanup_batch(migration_url, workspace_id, 10).await?;
    assert_eq!(deferred.as_str(), "deferred");
    let marked: bool = platform.query_one(&pending, &[&object_key]).await?.get(0);
    assert!(!marked);
    holder.batch_execute("ROLLBACK").await?;

    hold_authorization(&holder, schema).await?;
    let (released, cleaned) = tokio::join!(
        async {
            tokio::time::sleep(Duration::from_millis(400)).await;
            holder.batch_execute("ROLLBACK").await
        },
        run_table_cleanup_batch(migration_url, workspace_id, 10),
    );
    released?;
    assert_eq!(cleaned?.as_str(), "more");
    let marked: bool = platform.query_one(&pending, &[&object_key]).await?.get(0);
    assert!(marked);
    Ok(())
}

async fn drop_first_connection(
    upstream: String,
    connect_delay: Duration,
    silence: Option<Duration>,
) -> TestResult<u16> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    tokio::spawn(async move {
        let mut first = true;
        while let Ok((mut client, _)) = listener.accept().await {
            let limited = std::mem::take(&mut first);
            if limited {
                tokio::time::sleep(connect_delay).await;
            }
            let Ok(mut server) = TcpStream::connect(&upstream).await else {
                return;
            };
            tokio::spawn(async move {
                if !limited {
                    let _ = tokio::io::copy_bidirectional(&mut client, &mut server).await;
                    return;
                }
                let _ = tokio::time::timeout(
                    Duration::from_millis(1000),
                    tokio::io::copy_bidirectional(&mut client, &mut server),
                )
                .await;
                if let Some(silence) = silence {
                    tokio::time::sleep(silence).await;
                    let mut discarded = [0u8; 4096];
                    let _ = server.read(&mut discarded).await;
                }
                let _ = client.shutdown().await;
            });
        }
    });
    Ok(port)
}

#[allow(clippy::too_many_arguments)]
async fn advance_timeout_recovery(
    platform: &mut Client,
    runtime: &mut Client,
    lock_config: &Config,
    schema: &str,
    migration_url: &str,
    workspace_id: Uuid,
    actor: &HumanActor,
    team_id: Uuid,
) -> TestResult {
    let definition: TableDefinition = serde_json::from_value(json!({
        "formatVersion": 2, "id": Uuid::new_v4(), "owningTeamId": team_id, "label": "Slow table",
        "fields": [{"id": Uuid::new_v4(), "label": "Title", "kind": "text", "required": false, "maxLength": 1000}],
        "uniqueKeys": [],
    }))?;
    let workspace = workspace_id.hyphenated().to_string();
    let config = TableExecutionConfig {
        batch_rows: 8,
        cutover_rows: 1,
    };
    let proposal_id =
        seed_creation(platform, schema, workspace_id, actor, &[&definition], true).await?;
    assert_eq!(
        advance_table_proposal(migration_url, &workspace, proposal_id, &config).await?,
        AdvanceOutcome::Publish,
    );
    publish(runtime, schema, proposal_id, &definition, &"f".repeat(40)).await?;
    let executions = qualified(schema, "tf_table_executions");
    let slow = qualified(schema, "test_slow_execution");
    platform
        .batch_execute(&format!(
            "CREATE FUNCTION {slow}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
               IF current_setting('statement_timeout')='1500ms' THEN PERFORM pg_sleep(5); END IF; \
               RETURN NULL; END $$; \
             GRANT EXECUTE ON FUNCTION {slow}() TO PUBLIC; \
             CREATE TRIGGER test_slow_execution BEFORE UPDATE ON {executions} \
               FOR EACH STATEMENT EXECUTE FUNCTION {slow}()"
        ))
        .await?;
    let failures = format!("SELECT timeout_failures FROM {executions} WHERE proposal_id=$1");

    let holder = connect(lock_config).await?;
    let (held, outcome) = tokio::join!(
        async {
            tokio::time::sleep(Duration::from_millis(700)).await;
            hold_authorization(&holder, schema).await
        },
        advance_table_proposal(migration_url, &workspace, proposal_id, &config),
    );
    held?;
    assert_eq!(outcome?, AdvanceOutcome::Wait);
    holder.batch_execute("ROLLBACK").await?;
    let recorded: i32 = platform.query_one(&failures, &[&proposal_id]).await?.get(0);
    assert_eq!(recorded, 0);

    let upstream: Config = migration_url.parse()?;
    let Host::Tcp(host) = &upstream.get_hosts()[0] else {
        return Err("Expected a TCP host".into());
    };
    let upstream_port = upstream.get_ports()[0];
    let upstream_address = format!("{host}:{upstream_port}");
    let through =
        |port: u16| migration_url.replacen(&format!(":{upstream_port}/"), &format!(":{port}/"), 1);

    let early =
        drop_first_connection(upstream_address.clone(), Duration::from_millis(1500), None).await?;
    let dropped = advance_table_proposal(&through(early), &workspace, proposal_id, &config).await;
    assert!(
        matches!(&dropped, Err(err) if err.pg_error().is_some_and(tokio_postgres::Error::is_closed)),
        "{dropped:?}"
    );
    let recorded: i32 = platform.query_one(&failures, &[&proposal_id]).await?.get(0);
    assert_eq!(recorded, 0);
    platform
        .batch_execute(&format!(
            "BEGIN; LOCK TABLE {executions} IN EXCLUSIVE MODE; COMMIT"
        ))
        .await?;

    let at_limit = drop_first_connection(
        upstream_address,
        Duration::ZERO,
        Some(Duration::from_millis(1700)),
    )
    .await?;
    assert_eq!(
        advance_table_proposal(&through(at_limit), &workspace, proposal_id, &config).await?,
        AdvanceOutcome::More,
    );
    let recorded: i32 = platform.query_one(&failures, &[&proposal_id]).await?.get(0);
    assert_eq!(recorded, 1);
    platform
        .batch_execute(&format!(
            "DROP TRIGGER test_slow_execution ON {executions}; DROP FUNCTION {slow}()"
        ))
        .await?;
    Ok(())
}

async fn seed_creation(
    client: &mut Client,
    schema: &str,
    workspace_id: Uuid,
    actor: &HumanActor,
    definitions: &[&TableDefinition],
    approved: bool,
) -> TestResult<Uuid> {
    let plans = creation_plans(definitions)?;
    seed_proposal(client, schema, workspace_id, actor, plans, approved).await
}

fn creation_plans(definitions: &[&TableDefinition]) -> TestResult<Vec<Value>> {
    let empty_digest = table_proposal_digest(&json!([]))?;
    Ok(definitions
        .iter()
        .map(|definition| {
            json!({
                "input": {"kind": "schema", "tableId": definition.id, "dependsOn": [], "expectedRevision": null,
                    "target": definition, "transforms": {"outputs": []}},
                "before": null, "after": definition, "effectCount": 0, "effectsDigest": empty_digest,
                "freshnessDigest": empty_digest, "importSources": [],
            })
        })
        .collect())
}

async fn earlier_chat_steps_advance_pins(
    platform: &mut Client,
    schema: &str,
    workspace_id: Uuid,
    actor: &HumanActor,
) -> TestResult {
    let table_id = Uuid::new_v4();
    let change = |from: &str| {
        vec![json!({"input": {"kind": "schema", "tableId": table_id, "expectedRevision": from}})]
    };
    let first = seed_proposal(platform, schema, workspace_id, actor, change("r1"), true).await?;
    let second = seed_proposal(platform, schema, workspace_id, actor, change("r2"), true).await?;
    let own = seed_proposal(platform, schema, workspace_id, actor, change("r1"), true).await?;
    let tx = platform.transaction().await?;
    for (proposal_id, phase, revision) in [(first, "completed", "r2"), (second, "copying", "r3")] {
        tx.execute(
            &format!(
                "INSERT INTO {}(proposal_id,table_id,id,phase,publication_id,revision) VALUES($1,$2,$3,$4,$5,$6)",
                qualified(schema, "tf_table_executions")
            ),
            &[&proposal_id, &table_id, &Uuid::new_v4(), &phase, &Uuid::new_v4(), &revision],
        )
        .await?;
    }
    let sources = ["table-schema", "table-rows"]
        .map(|kind| json!({"kind": kind, "tableId": table_id, "revision": "r1"}));
    let plans = change("r1");
    let pins = |resolved: Vec<Value>| {
        resolved
            .iter()
            .map(|source| source["revision"].as_str().unwrap_or_default().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        pins(effective_proposal_sources(&tx, schema, own, &plans, &sources).await?),
        ["r1", "r1"],
        "another chat's change still blocks"
    );
    let proposals = qualified(schema, "tf_table_proposals");
    tx.execute(
        &format!(
            "UPDATE {proposals} p SET conversation_id=own.conversation_id,turn_id=own.turn_id \
             FROM {proposals} own WHERE own.id=$1 AND p.id=ANY($2)"
        ),
        &[&own, &vec![first, second]],
    )
    .await?;
    assert_eq!(
        pins(effective_proposal_sources(&tx, schema, own, &plans, &sources).await?),
        ["r3", "r2"],
        "rows wait for a completed change"
    );
    tx.rollback().await?;
    Ok(())
}

async fn seed_proposal(
    client: &mut Client,
    schema: &str,
    workspace_id: Uuid,
    actor: &HumanActor,
    plans: Vec<Value>,
    approved: bool,
) -> TestResult<Uuid> {
    seed_sourced_proposal(
        client,
        schema,
        workspace_id,
        actor,
        plans,
        &json!([]),
        approved,
    )
    .await
}

async fn seed_sourced_proposal(
    client: &mut Client,
    schema: &str,
    workspace_id: Uuid,
    actor: &HumanActor,
    plans: Vec<Value>,
    sources: &Value,
    approved: bool,
) -> TestResult<Uuid> {
    let proposal_id = Uuid::new_v4();
    let conversation_id = Uuid::new_v4();
    let turn_id = Uuid::new_v4();
    let message_id = Uuid::new_v4();
    let manifest = json!({
        "formatVersion": 1, "id": proposal_id, "workspaceId": workspace_id,
        "requester": {"kind": "human", "userId": actor.user_id, "membershipId": actor.membership_id},
        "conversationId": conversation_id, "turnId": turn_id, "sources": sources,
        "plans": plans,
    });
    let digest = table_proposal_digest(&manifest)?;
    let tx = client.transaction().await?;
    tx.execute(
        &format!(
            "INSERT INTO {}(id,owner_user_id,owner_membership_id) VALUES($1,$2,$3)",
            qualified(schema, "tf_conversations")
        ),
        &[&conversation_id, &actor.user_id, &actor.membership_id],
    )
    .await?;
    tx.execute(
        &format!("INSERT INTO {}(id,conversation_id,sequence,author_kind,membership_id) VALUES($1,$2,1,'human',$3)", qualified(schema, "tf_conversation_messages")),
        &[&message_id, &conversation_id, &actor.membership_id],
    ).await?;
    tx.execute(
        &format!("INSERT INTO {}(id,conversation_id,source_message_id,accepted_sequence) VALUES($1,$2,$3,1)", qualified(schema, "tf_conversation_turns")),
        &[&turn_id, &conversation_id, &message_id],
    ).await?;
    tx.execute(
        &format!("INSERT INTO {}(id,conversation_id,turn_id,membership_id,user_id,input_digest,digest,manifest,expires_at) VALUES($1,$2,$3,$4,$5,$6,$6,$7,clock_timestamp()+interval '1 hour')", qualified(schema, "tf_table_proposals")),
        &[&proposal_id, &conversation_id, &turn_id, &actor.membership_id, &actor.user_id, &digest, &manifest],
    ).await?;
    if approved {
        tx.execute(
            &format!("INSERT INTO {}(proposal_id,digest,membership_id,command_id,decision) VALUES($1,$2,$3,$4,'approve')", qualified(schema, "tf_table_proposal_decisions")),
            &[&proposal_id, &digest, &actor.membership_id, &Uuid::new_v4()],
        ).await?;
    } else {
        let receipt = json!({"digest": digest, "decision": "workspace-policy"});
        let recorded = tx.execute(
            &format!("INSERT INTO {}(call_id,conversation_id,turn_id,action,revision,result,input_digest) SELECT $1,$2,$3,'create-table',revision,$4,$5 FROM {} WHERE id=1 AND mode='auto'", qualified(schema, "tf_action_review_receipts"), qualified(schema, "tf_action_review")),
            &[&proposal_id, &conversation_id, &turn_id, &receipt, &"a".repeat(64)],
        ).await?;
        assert_eq!(recorded, 1);
    }
    tx.commit().await?;
    Ok(proposal_id)
}

async fn publish(
    client: &mut Client,
    schema: &str,
    proposal_id: Uuid,
    definition: &TableDefinition,
    revision: &str,
) -> TestResult {
    let tx = client.transaction().await?;
    tx.execute(
        &format!(
            "INSERT INTO {}(table_id,name,title) VALUES($1,$2,$3)",
            qualified(schema, "tf_table_names")
        ),
        &[
            &definition.id,
            &format!("tickets_{}", definition.id.simple()),
            &definition.label,
        ],
    )
    .await?;
    tx.execute(
        &format!("INSERT INTO {}(revision,parent_revision,table_execution_id,bundle_key,bundle_sha256) SELECT $2,h.revision,e.publication_id,'test/bundle',$3 FROM {} e CROSS JOIN {} h WHERE e.proposal_id=$1 AND h.id=1", qualified(schema, "tf_soul_revisions"), qualified(schema, "tf_table_executions"), qualified(schema, "tf_soul_head")),
        &[&proposal_id, &revision, &"b".repeat(64)],
    ).await?;
    tx.execute(
        &format!(
            "UPDATE {} SET revision=$1 WHERE id=1",
            qualified(schema, "tf_soul_head")
        ),
        &[&revision],
    )
    .await?;
    let projection = json!({"definition": definition});
    tx.execute(
        &format!(
            "UPDATE {} SET revision=$2,projection=$3 WHERE proposal_id=$1",
            qualified(schema, "tf_table_executions")
        ),
        &[&proposal_id, &revision, &projection],
    )
    .await?;
    tx.execute(
        &format!(
            "INSERT INTO {}(table_id,projection,revision) VALUES($1,$2,$3)",
            qualified(schema, "tf_table_soul_files")
        ),
        &[&definition.id, &projection, &revision],
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

async fn database_diagnostics(client: &mut Client, schema: &str) -> TestResult {
    assert!(
        TableError::WorkspaceStorage(WorkspaceStorageError::SchemaPending("upgrade".to_owned()))
            .is_schema_pending()
    );
    for (sql, code) in [
        (
            format!("SELECT * FROM {}", qualified(schema, "missing_relation")),
            "42P01",
        ),
        (
            format!(
                "SELECT missing_column FROM {}",
                qualified(schema, "tf_memberships")
            ),
            "42703",
        ),
        (
            format!("SELECT {}()", qualified(schema, "missing_function")),
            "42883",
        ),
    ] {
        for wrapper in 0..4 {
            let error = match client.query(&sql, &[]).await {
                Err(error) => error,
                Ok(_) => return Err("Invalid SQL unexpectedly succeeded".into()),
            };
            let error = match wrapper {
                0 => TableError::Pg(error),
                1 => TableError::Access(AccessError::Pg(error)),
                2 => TableError::WorkspaceStorage(WorkspaceStorageError::Pg(error)),
                _ => TableError::WorkspaceStorage(WorkspaceStorageError::Db(
                    tulipfarm_db::DbError::Postgres(error),
                )),
            };
            assert_eq!(error.pg_code(), Some(code));
            assert!(!error.is_schema_pending());
            assert!(
                !error
                    .pg_error()
                    .and_then(tokio_postgres::Error::as_db_error)
                    .ok_or("Missing database diagnostics")?
                    .message()
                    .is_empty()
            );
        }
    }
    Ok(())
}
