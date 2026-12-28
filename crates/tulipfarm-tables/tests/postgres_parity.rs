#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::error::Error;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_postgres::{Client, Config, NoTls, Transaction, config::Host};
use tulipfarm_access::{
    AccessError, AgentPermission, HumanActor, ImportReference, require_agent_grant,
    require_table_creation, require_table_import_reference, require_table_permission,
    require_table_sources,
};
use tulipfarm_db::{DbError, StorageUnavailableCode, WorkspaceRuntime, build_pool};
use tulipfarm_keyring::{EncryptionKey, Keyring, encrypt_versioned, workspace_credential_aad};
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
            for (kind, mode) in [
                ("archive", "legacy"),
                ("archive", "risk"),
                ("archive", "auto"),
                ("restore", "auto"),
            ] {
                let auto = mode == "auto";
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
                        .batch_execute(&format!("UPDATE {policy} SET mode='{mode}' WHERE id=1"))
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
                assert_eq!(outcome == AdvanceOutcome::Completed, auto, "{kind} {mode}");
            }
            earlier_chat_steps_advance_pins(&mut platform, schema, names.uuid, &admin_actor)
                .await?;
        }
        for (actor, mode) in [(&admin_actor, "auto"), (&member, "auto"), (&member, "risk")] {
            platform
                .batch_execute(&format!(
                    "UPDATE {} SET mode='{mode}' WHERE id=1",
                    qualified(schema, "tf_action_review")
                ))
                .await?;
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
        platform
            .batch_execute(&format!(
                "UPDATE {} SET mode='auto' WHERE id=1",
                qualified(schema, "tf_action_review")
            ))
            .await?;
        library_file_edges(
            &platform,
            [&mut runtime, &mut migration],
            schema,
            names.uuid,
            &member,
            &outsider,
            186,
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
        source_kind_edges(
            &mut platform,
            &mut runtime,
            schema,
            &migration_url,
            [names.uuid, team_id],
            &member,
            embedded_common_migrations().len(),
        )
        .await?;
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
        wide_workspace_creation(
            &mut platform,
            schema,
            &migration_url,
            names.uuid,
            [&admin_actor, &member],
            team_id,
            &names.custom_owner,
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
        workspace_runtime_edges(
            &platform,
            &platform_url,
            &format!(
                "postgresql://{}:{}@{endpoint}",
                names.runtime, passwords.runtime
            ),
            names.uuid,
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
    let second_id = Uuid::new_v4();
    let ungranted_id = Uuid::new_v4();
    for (id, granted) in [(second_id, true), (ungranted_id, false)] {
        platform
            .execute(
                &format!(
                    "INSERT INTO {catalog} (id, owning_team_id, physical_table, display_name, target_revision) SELECT $1, owning_team_id, $3, $3, target_revision FROM {catalog} WHERE id = $2",
                    catalog = qualified(schema, "tf_table_catalog")
                ),
                &[&id, &table_id, &format!("extra_{}", id.simple())],
            )
            .await?;
        if granted {
            platform
                .execute(
                    &format!(
                        "INSERT INTO {assets} (team_id, asset_id, permission) SELECT team_id, $1, permission FROM {assets} WHERE asset_id = $2 AND team_id IN (SELECT team_id FROM {teams} WHERE membership_id = ANY($3))",
                        assets = qualified(schema, "tf_grants"),
                        teams = qualified(schema, "tf_member_teams"),
                    ),
                    &[
                        &id,
                        &table_id,
                        &vec![row_reader.membership_id, schema_reader.membership_id],
                    ],
                )
                .await?;
        }
    }
    let missing_id = Uuid::new_v4();
    let several = |kind: &str, ids: &[Uuid]| {
        ids.iter()
            .map(|id| json!({"kind": kind, "tableId": id}))
            .collect::<Vec<_>>()
    };
    let tx = runtime.transaction().await?;
    for (actor, kind, ids, allowed) in [
        (admin, "table-schema", vec![table_id, second_id], true),
        (admin, "table-rows", vec![table_id, second_id], true),
        (row_reader, "table-schema", vec![table_id, second_id], true),
        (row_reader, "table-rows", vec![table_id, second_id], true),
        (
            schema_reader,
            "table-schema",
            vec![table_id, second_id],
            true,
        ),
        (
            schema_reader,
            "table-rows",
            vec![table_id, second_id],
            false,
        ),
        (outsider, "table-schema", vec![table_id, second_id], false),
        (
            row_reader,
            "table-rows",
            vec![table_id, ungranted_id],
            false,
        ),
        (row_reader, "table-rows", vec![table_id, missing_id], false),
        (admin, "table-rows", vec![table_id, missing_id], false),
    ] {
        let mut each = true;
        for id in &ids {
            each &= require_table_sources(&tx, schema, workspace_id, actor, &several(kind, &[*id]))
                .await
                .is_ok();
        }
        let together =
            require_table_sources(&tx, schema, workspace_id, actor, &several(kind, &ids)).await;
        assert_eq!(each, allowed, "one at a time: {kind} {ids:?}");
        assert_eq!(together.is_ok(), allowed, "together: {kind} {ids:?}");
    }
    tx.commit().await?;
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
    assert!(matches!(
        require_table_sources(
            &tx,
            schema,
            workspace_id,
            row_reader,
            &several("table-rows", &[table_id, second_id])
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
    let current = common_version >= 186;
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
        let unknown_result: ImportReference = serde_json::from_value(json!({
            "kind": "integration", "resultId": Uuid::new_v4(), "contentDigest": "c".repeat(64),
        }))?;
        let tx = client.transaction().await?;
        assert!(matches!(
            require_table_import_reference(&tx, schema, member, chat, &unknown_result).await,
            Err(AccessError::Denied)
        ));
        tx.rollback().await?;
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
            for (id, valid) in [(file, true), (folder, false)] {
                let reference: ImportReference = serde_json::from_value(json!({
                    "kind": "stored-file", "fileId": id, "contentDigest": "c".repeat(64),
                }))?;
                let tx = client.transaction().await?;
                let result =
                    require_table_import_reference(&tx, schema, member, chat, &reference).await;
                if !matches!(
                    (&result, valid && readable),
                    (Ok(()), true) | (Err(AccessError::Denied), false)
                ) {
                    failures.push(format!("{role}: import {id} ({state}): {result:?}"));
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

struct SourceKind {
    name: &'static str,
    source: Value,
    lose: String,
    restore: String,
    direct: bool,
}

async fn seed_source_kinds(
    platform: &Client,
    schema: &str,
    member: &HumanActor,
    [workspace_id, team_id]: [Uuid; 2],
) -> TestResult<Vec<SourceKind>> {
    let t = |name: &str| qualified(schema, name);
    let user = &member.user_id;
    let person = member.membership_id;
    let [chat, message, project, google, agent, activation, task, mcp] =
        [(); 8].map(|()| Uuid::new_v4());
    let [
        account,
        integration,
        repository,
        skill,
        atlassian,
        atlassian_source,
    ] = [(); 6].map(|()| Uuid::new_v4());
    let [
        team_chat,
        team_task,
        code_only,
        team,
        table,
        workflow,
        workflow_revision,
        provider,
    ] = [(); 8].map(|()| Uuid::new_v4());
    let [origin, document, note, publication, personal_mcp] = [(); 5].map(|()| Uuid::new_v4());
    let revision = "e".repeat(64);
    let google_file = json!({"fileId": "drive-file", "integrationId": google, "accountId": "drive",
        "generation": 1, "name": "Plan", "mimeType": "text/plain"});
    let mut sql = vec![
        format!(
            "INSERT INTO {}(id,owner_user_id,owner_membership_id) VALUES('{chat}','{user}','{person}')",
            t("tf_conversations")
        ),
        format!(
            "INSERT INTO {}(id,conversation_id,sequence,author_kind,membership_id) VALUES('{message}','{chat}',1,'human','{person}')",
            t("tf_conversation_messages")
        ),
        format!(
            "INSERT INTO {}(conversation_id,message_id,ordinal,kind,google_file) VALUES('{chat}','{message}',0,'google-file','{google_file}')",
            t("tf_conversation_parts")
        ),
        format!(
            "INSERT INTO {}(id,name,creator_membership_id) VALUES('{project}','Launch','{person}')",
            t("tf_projects")
        ),
        format!(
            "INSERT INTO {}(project_id,membership_id,role) VALUES('{project}','{person}','member')",
            t("tf_project_members")
        ),
        format!(
            "INSERT INTO {}(id,user_id,membership_id,generation,status,account_id,email,scopes,credential,ownership) VALUES('{google}','{user}','{person}',1,'connected','drive','drive@example.com',ARRAY['https://www.googleapis.com/auth/drive'],'{{}}','shared')",
            t("tf_google_integrations")
        ),
        format!(
            "INSERT INTO {}(id,owning_team_id,display_name) VALUES('{agent}','{team_id}','Source agent')",
            t("tf_agents")
        ),
        format!(
            "INSERT INTO {}(agent_id,revision,definition) VALUES('{agent}','{revision}','{{}}')",
            t("tf_agent_definitions")
        ),
        format!(
            "INSERT INTO {}(agent_id,soul_revision,definition_revision,projection) SELECT '{agent}',revision,'{revision}','{{}}' FROM {} WHERE id=1",
            t("tf_agent_saved_revisions"),
            t("tf_soul_head")
        ),
        format!(
            "UPDATE {} SET saved_revision=(SELECT soul_revision FROM {} WHERE agent_id='{agent}') WHERE id='{agent}'",
            t("tf_agents"),
            t("tf_agent_saved_revisions")
        ),
        format!(
            "INSERT INTO {}(id,agent_id,definition_revision,scope) VALUES('{activation}','{agent}','{revision}','[]')",
            t("tf_agent_activations")
        ),
        format!(
            "INSERT INTO {}(id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id) VALUES('{task}','{user}','{person}','{agent}','{activation}','{revision}','[]','[]','{{}}','{task}')",
            t("tf_agent_tasks")
        ),
        format!(
            "INSERT INTO {}(id,ownership,name,endpoint,server_identity,auth_method,lifecycle,credential,shared_with_workspace) VALUES('{mcp}','shared','Catalog','https://mcp.example.com','https://mcp.example.com','none','active','{{}}',true)",
            t("tf_mcp_integrations")
        ),
        format!(
            "INSERT INTO {}(id,owner_membership_id,state,config_hash,identity,credential) VALUES('{account}','{person}','active','hash','{{}}','{{}}')",
            t("tf_github_accounts")
        ),
        format!(
            "INSERT INTO {}(conversation_id,account_id,account_generation,version,context_start) VALUES('{chat}','{account}',1,1,1)",
            t("tf_github_chat_selection")
        ),
        format!(
            "INSERT INTO {}(task_id,account_id,account_generation,task_generation,version) VALUES('{task}','{account}',1,0,1)",
            t("tf_github_task_selection")
        ),
        format!(
            "INSERT INTO {}(id,owning_team_id,name,credential,creation_intent,created_by) VALUES('{integration}','{team_id}','Github','{{}}','{{}}','{{}}')",
            t("tf_integrations")
        ),
        format!(
            "INSERT INTO {}(id,integration_id,owner,repo) VALUES('{repository}','{integration}','owner','repo')",
            t("tf_integration_sources")
        ),
        format!(
            "INSERT INTO {}(integration_id,membership_id,permission) VALUES('{integration}','{person}','read'),('{integration}','{person}','use')",
            t("tf_integration_person_grants")
        ),
        format!(
            "WITH saved AS (INSERT INTO {}(id,creator_id,saved_revision,active_revision,enabled) VALUES('{skill}','{person}','{revision}','{revision}',true)) INSERT INTO {}(skill_id,revision,definition,author_id) VALUES('{skill}','{revision}','{{}}','{person}')",
            t("tf_workspace_skills"),
            t("tf_workspace_skill_revisions")
        ),
        format!(
            "INSERT INTO {}(skill_id,revision,reviewer_id) VALUES('{skill}','{revision}','{person}')",
            t("tf_workspace_skill_reviews")
        ),
        format!(
            "INSERT INTO {}(id,name) VALUES('{team}','Sources')",
            t("tf_teams")
        ),
        format!(
            "INSERT INTO {}(id,owning_team_id,physical_table,display_name,target_revision) VALUES('{table}','{team}','source_{}','Orders','{revision}')",
            t("tf_table_catalog"),
            table.simple()
        ),
        format!(
            "INSERT INTO {}(id,owner_user_id,owner_membership_id) VALUES('{team_chat}','{user}','{person}')",
            t("tf_conversations")
        ),
        format!(
            "INSERT INTO {}(id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id) VALUES('{team_task}','{user}','{person}','{agent}','{activation}','{revision}','[]','[]','{{}}','{team_task}')",
            t("tf_agent_tasks")
        ),
        format!(
            "INSERT INTO {}(id,integration_id,owner,repo) VALUES('{code_only}','{integration}','owner','code')",
            t("tf_integration_sources")
        ),
        format!(
            "INSERT INTO {}(membership_id,team_id) VALUES('{person}','{team}')",
            t("tf_member_teams")
        ),
        format!(
            "INSERT INTO {}(conversation_id,integration_id,integration_generation,investigation,version,context_start) VALUES('{team_chat}','{integration}',1,true,1,1)",
            t("tf_github_chat_selection")
        ),
        format!(
            "INSERT INTO {}(task_id,integration_id,integration_generation,investigation,task_generation,version) VALUES('{team_task}','{integration}',1,true,0,1)",
            t("tf_github_task_selection")
        ),
        format!(
            "INSERT INTO {}(id,ownership,owner_membership_id,name,endpoint,server_identity,auth_method,lifecycle,credential) VALUES('{personal_mcp}','personal','{person}','Mine','https://mine.example.com','https://mine.example.com','none','active','{{}}')",
            t("tf_mcp_integrations")
        ),
        format!(
            "WITH saved AS (INSERT INTO {}(id,revision) VALUES('{workflow}','{workflow_revision}')) INSERT INTO {}(workflow_id,id,definition,author_membership_id) VALUES('{workflow}','{workflow_revision}','{{\"steps\":[]}}','{person}')",
            t("tf_workflows"),
            t("tf_workflow_revisions")
        ),
        format!(
            "INSERT INTO {}(id,name,source,membership_id,credential,creation_digest) VALUES('{provider}','Provider','{{}}','{person}','{{}}','digest')",
            t("tf_provider_integrations")
        ),
        format!(
            "INSERT INTO {}(id,provider,account_namespace,selection,owner_membership_id) VALUES('{origin}','note','notes','{origin}','{person}')",
            t("tf_knowledge_sources")
        ),
        format!(
            "INSERT INTO {}(id,source_id,native_id) VALUES('{document}','{origin}','note')",
            t("tf_knowledge_documents")
        ),
        format!(
            "INSERT INTO {}(id,document_id,source_revision,title,original,original_bytes,parser_profile,sources,fingerprint) VALUES('{note}','{document}','1','Note','{{\"kind\":\"note\"}}',1,'{{}}','[]','{revision}')",
            t("tf_knowledge_revisions")
        ),
        format!(
            "INSERT INTO {}(id,document_id,revision_id,markdown,pages,tokens,chunk_count,fingerprint) VALUES('{publication}','{document}','{note}','Note',0,1,1,'{revision}')",
            t("tf_knowledge_publications")
        ),
        format!(
            "UPDATE {} SET observed_revision_id='{note}',lexical_publication_id='{publication}' WHERE id='{document}'",
            t("tf_knowledge_documents")
        ),
        format!(
            "INSERT INTO {}(id,protocol,ownership,owner_membership_id,state,config_hash,identity,credential,expires_at) VALUES('{atlassian}','atlassian-rest','personal','{person}','active','hash','{{}}','{{}}',now()+interval '1 hour')",
            t("tf_atlassian_accounts")
        ),
        format!(
            "INSERT INTO {}(id,account_id,membership_id,name,binding) VALUES('{atlassian_source}','{atlassian}','{person}','Jira','{{}}')",
            t("tf_atlassian_sources")
        ),
    ];
    let grant = |name: &str, columns: &str, values: String| {
        let (key, id) = values.split_once('|').unwrap_or_default();
        (
            format!("DELETE FROM {} WHERE {key}='{id}'", t(name)),
            format!("INSERT INTO {}({key},{columns}", t(name)),
        )
    };
    let set = |name: &str, change: &str, id: Uuid| {
        format!("UPDATE {} SET {change} WHERE id='{id}'", t(name))
    };
    let (google_lose, google_grant) = grant(
        "tf_google_grants",
        "grantee,membership_id,role,granted_by)",
        format!("integration_id|{google}"),
    );
    let google_grant =
        format!("{google_grant} VALUES('{google}','member:{person}','{person}','use','{person}')");
    let (agent_lose, agent_grant) = grant(
        "tf_agent_person_grants",
        "membership_id,permission)",
        format!("agent_id|{agent}"),
    );
    let agent_grant = format!("{agent_grant} VALUES('{agent}','{person}','read')");
    let (skill_lose, skill_grant) = grant(
        "tf_skill_person_grants",
        "membership_id,permission)",
        format!("skill_id|{skill}"),
    );
    let skill_grant = format!("{skill_grant} VALUES('{skill}','{person}','read')");
    let (repo_lose, repo_grant) = grant(
        "tf_integration_source_person_grants",
        "integration_id,membership_id,permission)",
        format!("source_id|{repository}"),
    );
    let repo_grant = format!(
        "{repo_grant} VALUES('{repository}','{integration}','{person}','github.issue.read')"
    );
    let code_lose = format!(
        "DELETE FROM {} WHERE source_id='{code_only}'",
        t("tf_integration_source_grants")
    );
    let code_grant = format!(
        "INSERT INTO {}(source_id,integration_id,team_id,permission) VALUES('{code_only}','{integration}','{team}','github.code.read')",
        t("tf_integration_source_grants")
    );
    let table_lose = format!(
        "DELETE FROM {} WHERE asset_id='{table}'",
        t("tf_table_person_grants")
    );
    let table_grant = format!(
        "INSERT INTO {}(membership_id,asset_id,permission) VALUES('{person}','{table}','table.row.read')",
        t("tf_table_person_grants")
    );
    let create_lose = format!(
        "DELETE FROM {} WHERE asset_id='{team}'",
        t("tf_table_person_grants")
    );
    let create_grant = format!(
        "INSERT INTO {}(membership_id,asset_id,permission) VALUES('{person}','{team}','table.create')",
        t("tf_table_person_grants")
    );
    let workflow_lose = format!(
        "DELETE FROM {} WHERE workflow_id='{workflow}'",
        t("tf_workflow_grants")
    );
    let workflow_grant = format!(
        "INSERT INTO {}(workflow_id,membership_id,permission) VALUES('{workflow}','{person}','read')",
        t("tf_workflow_grants")
    );
    let provider_lose = format!(
        "DELETE FROM {} WHERE integration_id='{provider}'",
        t("tf_workflow_provider_grants")
    );
    let provider_grant = format!(
        "INSERT INTO {}(integration_id,membership_id,permission) VALUES('{provider}','{person}','use')",
        t("tf_workflow_provider_grants")
    );
    sql.extend([
        google_grant.clone(),
        agent_grant.clone(),
        skill_grant.clone(),
        repo_grant.clone(),
        code_grant.clone(),
        table_grant.clone(),
        create_grant.clone(),
        workflow_grant.clone(),
        provider_grant.clone(),
    ]);
    for statement in &sql {
        platform
            .batch_execute(statement)
            .await
            .map_err(|error| format!("{statement}: {error:?}"))?;
    }
    let read = json!({"readAt": "2026-01-01T00:00:00Z", "sha256": "c".repeat(64), "representation": "text"});
    let proof = json!({"operation": {"kind": "issue.read", "owner": "owner", "repo": "repo", "number": 1},
        "transport": "rest", "digest": "c".repeat(64)});
    let kind = |name, source, lose, restore, direct| SourceKind {
        name,
        source,
        lose,
        restore,
        direct,
    };
    let drive_scopes = json!(["https://www.googleapis.com/auth/drive"]);
    Ok(vec![
        kind(
            "project",
            json!({"kind": "project", "projectId": project, "revision": 0}),
            format!(
                "UPDATE {} SET removed_at=now() WHERE project_id='{project}'",
                t("tf_project_members")
            ),
            format!(
                "UPDATE {} SET removed_at=NULL WHERE project_id='{project}'",
                t("tf_project_members")
            ),
            true,
        ),
        kind(
            "google-file",
            json!({"kind": "google-file", "fileId": "drive-file", "conversationId": chat, "membershipId": person,
            "integrationId": google, "accountId": "drive", "generation": 1, "read": read}),
            google_lose.clone(),
            google_grant.clone(),
            true,
        ),
        kind(
            "google-integration",
            json!({"kind": "google-integration", "integrationId": google, "accountId": "drive",
            "membershipId": person, "generation": 1, "scopes": drive_scopes, "requiredScopes": drive_scopes}),
            google_lose,
            google_grant,
            true,
        ),
        kind(
            "private-task",
            json!({"kind": "private-task", "taskId": task}),
            set("tf_agent_tasks", "owner_user_id='someone-else'", task),
            set("tf_agent_tasks", &format!("owner_user_id='{user}'"), task),
            false,
        ),
        kind(
            "mcp-integration catalog",
            json!({"kind": "mcp-integration", "integrationId": mcp, "authorizationEpoch": 1, "catalog": true}),
            set("tf_mcp_integrations", "lifecycle='disabled'", mcp),
            set("tf_mcp_integrations", "lifecycle='active'", mcp),
            true,
        ),
        kind(
            "agent-definition",
            json!({"kind": "agent-definition", "agentId": agent, "revision": revision}),
            agent_lose,
            agent_grant,
            true,
        ),
        kind(
            "workspace-skill",
            json!({"kind": "workspace-skill", "skillId": skill, "revision": revision}),
            skill_lose,
            skill_grant,
            true,
        ),
        kind(
            "private-conversation",
            json!({"kind": "private-conversation", "conversationId": chat}),
            set("tf_conversations", "deleted_at=now()", chat),
            set("tf_conversations", "deleted_at=NULL", chat),
            true,
        ),
        kind(
            "github-personal chat",
            json!({"kind": "github-personal", "accountId": account, "membershipId": person, "generation": 1,
            "selectionVersion": 1, "conversationId": chat, "proof": proof}),
            set("tf_github_accounts", "use_for_chat=false", account),
            set("tf_github_accounts", "use_for_chat=true", account),
            false,
        ),
        kind(
            "github-personal task",
            json!({"kind": "github-personal", "accountId": account, "membershipId": person, "generation": 1,
            "selectionVersion": 1, "origin": "task", "taskId": task, "taskGeneration": 0, "proof": proof}),
            set("tf_github_accounts", "expires_at=now()", account),
            set("tf_github_accounts", "expires_at=NULL", account),
            false,
        ),
        kind(
            "github-source chat",
            json!({"kind": "github-source", "integrationId": integration, "sourceId": code_only, "generation": 1, "grantsVersion": 1,
            "requiredPermissions": ["github.code.read"], "readProof": {"operation": proof["operation"]},
            "investigation": {"membershipId": person, "selectionVersion": 1, "origin": {"kind": "chat", "conversationId": team_chat}}}),
            code_lose.clone(),
            code_grant.clone(),
            false,
        ),
        kind(
            "github-source task",
            json!({"kind": "github-source", "integrationId": integration, "sourceId": code_only, "generation": 1, "grantsVersion": 1,
            "requiredPermissions": ["github.code.read"], "readProof": {"operation": proof["operation"]},
            "investigation": {"membershipId": person, "selectionVersion": 1, "origin": {"kind": "task", "taskId": team_task, "generation": 0}}}),
            code_lose,
            code_grant,
            false,
        ),
        kind(
            "mcp-integration personal",
            json!({"kind": "mcp-integration", "integrationId": personal_mcp, "authorizationEpoch": 1, "catalog": true}),
            set("tf_mcp_integrations", "lifecycle='disabled'", personal_mcp),
            set("tf_mcp_integrations", "lifecycle='active'", personal_mcp),
            true,
        ),
        kind(
            "table",
            json!({"kind": "table", "tableId": table}),
            table_lose.clone(),
            table_grant.clone(),
            true,
        ),
        kind(
            "table-rows",
            json!({"kind": "table-rows", "tableId": table, "revision": revision}),
            table_lose.clone(),
            table_grant.clone(),
            true,
        ),
        kind(
            "table-schema",
            json!({"kind": "table-schema", "tableId": table, "revision": revision}),
            table_lose,
            table_grant,
            true,
        ),
        kind(
            "creation-team table",
            json!({"kind": "creation-team", "teamId": team, "authority": "table"}),
            create_lose,
            create_grant,
            true,
        ),
        kind(
            "creation-team agent",
            json!({"kind": "creation-team", "teamId": team, "authority": "agent"}),
            format!(
                "DELETE FROM {} WHERE team_id='{team}'",
                t("tf_member_teams")
            ),
            format!(
                "INSERT INTO {}(membership_id,team_id) VALUES('{person}','{team}')",
                t("tf_member_teams")
            ),
            true,
        ),
        kind(
            "workflow-definition",
            json!({"kind": "workflow-definition", "workflowId": workflow, "revision": workflow_revision}),
            workflow_lose,
            workflow_grant,
            true,
        ),
        kind(
            "workflow-provider",
            json!({"kind": "workflow-provider", "integrationId": provider, "generation": 1}),
            provider_lose,
            provider_grant,
            true,
        ),
        kind(
            "knowledge-document",
            json!({"kind": "knowledge-document", "workspaceId": workspace_id, "sourceId": origin, "documentId": document,
            "revisionId": note, "publicationId": publication, "accessEpoch": 1}),
            format!(
                "UPDATE {} SET state='disconnected' WHERE id='{origin}'",
                t("tf_knowledge_sources")
            ),
            format!(
                "UPDATE {} SET state='active' WHERE id='{origin}'",
                t("tf_knowledge_sources")
            ),
            true,
        ),
        kind(
            "public-web",
            json!({"kind": "public-web", "url": "https://example.com"}),
            String::new(),
            String::new(),
            true,
        ),
        kind(
            "personal-memory",
            json!({"kind": "personal-memory", "membershipId": person}),
            String::new(),
            String::new(),
            true,
        ),
        kind(
            "github-source",
            json!({"kind": "github-source", "integrationId": integration, "sourceId": repository, "generation": 1, "grantsVersion": 1}),
            repo_lose.clone(),
            repo_grant.clone(),
            true,
        ),
        kind(
            "integration-source",
            json!({"kind": "integration-source", "integrationId": integration, "sourceId": repository}),
            repo_lose,
            repo_grant,
            true,
        ),
        kind(
            "atlassian-source",
            json!({"kind": "atlassian-source", "sourceId": atlassian_source, "accountId": atlassian, "membershipId": person,
            "generation": 1, "grantsVersion": 1, "binding": "{}"}),
            set("tf_atlassian_sources", "enabled=false", atlassian_source),
            set("tf_atlassian_sources", "enabled=true", atlassian_source),
            true,
        ),
    ])
}

async fn source_kind_edges(
    platform: &mut Client,
    runtime: &mut Client,
    schema: &str,
    migration_url: &str,
    [workspace_id, team_id]: [Uuid; 2],
    member: &HumanActor,
    common_version: usize,
) -> TestResult {
    let kinds = seed_source_kinds(platform, schema, member, [workspace_id, team_id]).await?;
    let mut mismatches = Vec::new();
    let current = common_version >= 186;
    for item in &kinds {
        let kind = item.source["kind"].as_str();
        let needs_rule = matches!(kind, Some("project" | "google-file" | "mcp-integration"));
        let behind_rule = matches!(
            kind,
            Some("private-task" | "github-personal" | "github-source")
        );
        if !current && !needs_rule && !behind_rule {
            continue;
        }
        for behind in [true, false] {
            let sources = if behind {
                let file = seed_skill_file(platform, schema, member, &item.source).await?;
                json!([{"kind": "library-file", "fileId": file, "membershipId": member.membership_id, "read": null}])
            } else {
                json!([item.source])
            };
            for kept in [true, false] {
                if !kept && item.lose.is_empty() {
                    continue;
                }
                let lose = if kept { "" } else { &item.lose };
                let actual = source_kind_apply(
                    platform,
                    runtime,
                    schema,
                    migration_url,
                    [workspace_id, team_id],
                    member,
                    &sources,
                    lose,
                )
                .await?;
                if !kept {
                    platform.batch_execute(&item.lose).await?;
                    platform.batch_execute(&item.restore).await?;
                }
                let applies = if behind {
                    kept || !current
                } else {
                    kept && item.direct && (current || !needs_rule)
                };
                let refused = json!("access-denied");
                let expected = if applies {
                    (AdvanceOutcome::Completed, Value::Null)
                } else {
                    (AdvanceOutcome::Blocked, refused)
                };
                if actual != expected {
                    mismatches.push(format!(
                        "{} behind={behind} kept={kept}: {actual:?}",
                        item.name
                    ));
                }
            }
        }
    }
    for item in &kinds {
        let submitted = json!([{"kind": "skill-file-source", "source": item.source}]);
        let actual = source_kind_apply(
            platform,
            runtime,
            schema,
            migration_url,
            [workspace_id, team_id],
            member,
            &submitted,
            "",
        )
        .await?;
        if actual != (AdvanceOutcome::Blocked, json!("access-denied")) {
            mismatches.push(format!(
                "{} submitted as skill-file-source: {actual:?}",
                item.name
            ));
        }
    }
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
    Ok(())
}

async fn seed_skill_file(
    platform: &Client,
    schema: &str,
    member: &HumanActor,
    source: &Value,
) -> TestResult<Uuid> {
    let file = Uuid::new_v4();
    platform
        .execute(
            &format!("INSERT INTO {}(id,kind,name,creator_membership_id,ready,object_key,size,media_type,sha256) VALUES($1,'file',$2,$3,true,$4,1,'text/csv',$5)", qualified(schema, "tf_files")),
            &[&file, &file.to_string(), &member.membership_id, &Uuid::new_v4(), &"c".repeat(64)],
        )
        .await?;
    platform
        .execute(
            &format!(
                "WITH skill AS (INSERT INTO {}(id,creator_id,saved_revision,active_revision,enabled) VALUES($1,$2,$3,$3,true) RETURNING id), \
                 revision AS (INSERT INTO {}(skill_id,revision,definition,author_id) SELECT id,$3,'{{}}',$2 FROM skill RETURNING skill_id), \
                 invocation AS (INSERT INTO {}(id,membership_id,skill_id,revision,request,sources,scope) SELECT $1,$2,skill_id,$3,'{{}}','[]','{{}}' FROM revision RETURNING id) \
                 INSERT INTO {}(file_id,invocation_id,sources) SELECT $1,id,$4 FROM invocation",
                qualified(schema, "tf_workspace_skills"),
                qualified(schema, "tf_workspace_skill_revisions"),
                qualified(schema, "tf_skill_invocations"),
                qualified(schema, "tf_file_skill_sources")
            ),
            &[&file, &member.membership_id, &"d".repeat(64), &json!([source])],
        )
        .await?;
    Ok(file)
}

#[allow(clippy::too_many_arguments)]
async fn source_kind_apply(
    platform: &mut Client,
    runtime: &mut Client,
    schema: &str,
    migration_url: &str,
    [workspace_id, team_id]: [Uuid; 2],
    member: &HumanActor,
    sources: &Value,
    lose: &str,
) -> TestResult<(AdvanceOutcome, Value)> {
    let definition: TableDefinition = serde_json::from_value(json!({
        "formatVersion": 2, "id": Uuid::new_v4(), "owningTeamId": team_id, "label": "Sources",
        "fields": [{"id": Uuid::new_v4(), "label": "Title", "kind": "text", "required": false, "maxLength": 1000}],
        "uniqueKeys": [],
    }))?;
    let proposal_id = seed_sourced_proposal(
        platform,
        schema,
        workspace_id,
        member,
        creation_plans(&[&definition])?,
        sources,
        true,
    )
    .await?;
    let workspace = workspace_id.hyphenated().to_string();
    let config = TableExecutionConfig {
        batch_rows: 8,
        cutover_rows: 1,
    };
    let mut outcome =
        advance_table_proposal(migration_url, &workspace, proposal_id, &config).await?;
    if outcome == AdvanceOutcome::Publish {
        let commit = format!("{}00000000", definition.id.simple());
        publish(runtime, schema, proposal_id, &definition, &commit).await?;
        platform.batch_execute(lose).await?;
        for _ in 0..30 {
            outcome =
                advance_table_proposal(migration_url, &workspace, proposal_id, &config).await?;
            if !matches!(outcome, AdvanceOutcome::More | AdvanceOutcome::Wait) {
                break;
            }
        }
    }
    let code: Option<String> = platform
        .query_one(
            &format!(
                "SELECT (SELECT receipt->>'code' FROM {} WHERE proposal_id=$1 ORDER BY attempt DESC LIMIT 1) AS code",
                qualified(schema, "tf_table_proposal_receipts")
            ),
            &[&proposal_id],
        )
        .await?
        .try_get("code")?;
    Ok((outcome, json!(code)))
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
        &embedded_common_migrations()[..185],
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
    assert_eq!(applied, 185);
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
        185,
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
    platform
        .execute(
            &format!(
                "UPDATE {} SET role=CASE id WHEN $1 THEN 'member' ELSE 'admin' END",
                qualified(schema, "tf_memberships")
            ),
            &[&member.membership_id],
        )
        .await?;
    platform
        .execute(
            &format!(
                "INSERT INTO {}(membership_id,team_id) VALUES($1,$2)",
                qualified(schema, "tf_member_teams")
            ),
            &[&member.membership_id, &team_id],
        )
        .await?;
    platform
        .execute(
            &format!(
                "INSERT INTO {}(team_id,asset_id,permission) VALUES($1,$1,'table.create')",
                qualified(schema, "tf_grants")
            ),
            &[&team_id],
        )
        .await?;
    source_kind_edges(
        platform,
        &mut runtime,
        schema,
        &migration_url,
        [names.uuid, team_id],
        member,
        185,
    )
    .await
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

async fn distant_database(upstream: String) -> TestResult<u16> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    tokio::spawn(async move {
        while let Ok((client, _)) = listener.accept().await {
            let Ok(server) = TcpStream::connect(&upstream).await else {
                return;
            };
            tokio::spawn(async move {
                let (mut from_client, mut to_client) = client.into_split();
                let (mut from_server, mut to_server) = server.into_split();
                let requests = async {
                    let mut chunk = vec![0u8; 65536];
                    while let Ok(size @ 1..) = from_client.read(&mut chunk).await {
                        tokio::time::sleep(Duration::from_millis(1)).await;
                        if to_server.write_all(&chunk[..size]).await.is_err() {
                            break;
                        }
                    }
                    let _ = to_server.shutdown().await;
                };
                let _ = tokio::join!(requests, tokio::io::copy(&mut from_server, &mut to_client));
            });
        }
    });
    Ok(port)
}

struct WideSources {
    readable: Vec<Value>,
    refused: Vec<Value>,
}

async fn wide_sources(
    platform: &mut Client,
    schema: &str,
    workspace_id: Uuid,
    [actor, other]: [&HumanActor; 2],
) -> TestResult<WideSources> {
    let t = |name: &str| qualified(schema, name);
    let person = actor.membership_id;
    let digest = "c".repeat(64);
    let revision = "d".repeat(64);
    let read =
        json!({"readAt": "2026-01-01T00:00:00Z", "sha256": digest, "representation": "text"});
    let library = |id: &Uuid| json!({"kind": "library-file", "fileId": id, "membershipId": person, "read": read});
    let attached = |id: &Uuid, chat: &Uuid| json!({"kind": "tulipfarm-file", "fileId": id, "conversationId": chat, "membershipId": person, "read": read});
    let group = || (0..75).map(|_| Uuid::new_v4()).collect::<Vec<_>>();
    let [chats, opened, listed, behind] = [group(), group(), group(), group()];
    let [made, leaking, theirs, skill, invocation] = [(); 5].map(|()| Uuid::new_v4());
    let mut own: Vec<Uuid> = [&opened[..], &listed[..], &behind[..]].concat();
    own.extend([made, leaking]);
    let tx = platform.transaction().await?;
    let insert_files = format!(
        "INSERT INTO {}(id,kind,name,creator_membership_id,ready,object_key,size,media_type,sha256) \
         SELECT id,'file',id::text,$2,true,gen_random_uuid(),1,'text/csv',$3 FROM unnest($1::uuid[]) AS id",
        t("tf_files")
    );
    tx.execute(&insert_files, &[&own, &person, &digest]).await?;
    tx.execute(
        &insert_files,
        &[&vec![theirs], &other.membership_id, &digest],
    )
    .await?;
    tx.execute(
        &format!(
            "INSERT INTO {}(id,kind,owner_user_id,owner_membership_id) SELECT id,'private',$2,$3 FROM unnest($1::uuid[]) AS id",
            t("tf_conversations")
        ),
        &[&chats, &actor.user_id, &person],
    )
    .await?;
    for (sequence, files) in (1_i32..).zip(opened.chunks(25)) {
        tx.execute(
            &format!(
                "WITH message AS (INSERT INTO {}(id,conversation_id,author_kind,membership_id,sequence) \
                   VALUES(gen_random_uuid(),$1,'human',$2,$3) RETURNING id) \
                 INSERT INTO {}(conversation_id,message_id,ordinal,kind,file_id) \
                 SELECT $1,message.id,(position-1)::integer,'file',f.id \
                 FROM message, unnest($4::uuid[]) WITH ORDINALITY AS f(id,position)",
                t("tf_conversation_messages"),
                t("tf_conversation_parts")
            ),
            &[&chats[0], &person, &sequence, &files],
        )
        .await?;
    }
    tx.batch_execute(&format!(
        "INSERT INTO {}(id,creator_id,saved_revision,active_revision,enabled) VALUES('{skill}','{person}','{revision}','{revision}',true); \
         INSERT INTO {}(skill_id,revision,definition,author_id) VALUES('{skill}','{revision}','{{}}','{person}'); \
         INSERT INTO {}(id,membership_id,skill_id,revision,request,sources,scope) VALUES('{invocation}','{person}','{skill}','{revision}','{{}}','[]','{{}}')",
        t("tf_workspace_skills"),
        t("tf_workspace_skill_revisions"),
        t("tf_skill_invocations"),
    ))
    .await?;
    let made_from: Vec<Value> = behind.iter().map(library).collect();
    for (id, sources) in [
        (made, json!(made_from)),
        (leaking, json!([library(&theirs)])),
    ] {
        tx.execute(
            &format!(
                "INSERT INTO {}(file_id,invocation_id,sources) VALUES($1,$2,$3)",
                t("tf_file_skill_sources")
            ),
            &[&id, &invocation, &sources],
        )
        .await?;
    }
    let notes = Uuid::new_v4();
    let [projects, documents] = [group(), group()];
    let [their_project, leaking_document] = [(); 2].map(|()| Uuid::new_v4());
    for (ids, member) in [
        (&projects[..], person),
        (&[their_project][..], other.membership_id),
    ] {
        tx.execute(
            &format!(
                "WITH project AS (INSERT INTO {}(id,name,creator_membership_id) SELECT id,id::text,$2 FROM unnest($1::uuid[]) AS id RETURNING id) \
                 INSERT INTO {}(project_id,membership_id,role) SELECT id,$2,'member' FROM project",
                t("tf_projects"),
                t("tf_project_members")
            ),
            &[&ids, &member],
        )
        .await?;
    }
    tx.batch_execute(&format!(
        "INSERT INTO {}(id,provider,account_namespace,selection,owner_membership_id) VALUES('{notes}','note','notes','{notes}','{person}')",
        t("tf_knowledge_sources")
    ))
    .await?;
    let document_sources = documents
        .iter()
        .zip(&listed)
        .map(|(document, file)| (*document, *file))
        .chain([(leaking_document, theirs)]);
    for (document, file) in document_sources {
        tx.batch_execute(&format!(
            "INSERT INTO {}(id,source_id,native_id) VALUES('{document}','{notes}','{document}'); \
             INSERT INTO {}(id,document_id,source_revision,title,original,original_bytes,parser_profile,sources,fingerprint) \
             VALUES('{document}','{document}','1','Note','{{\"kind\":\"note\"}}',1,'{{}}',{},'{revision}'); \
             INSERT INTO {}(id,document_id,revision_id,markdown,pages,tokens,chunk_count,fingerprint) VALUES('{document}','{document}','{document}','Note',0,1,1,'{revision}'); \
             UPDATE {} SET observed_revision_id=id,lexical_publication_id=id WHERE id='{document}'",
            t("tf_knowledge_documents"),
            t("tf_knowledge_revisions"),
            escape_literal(&json!([library(&file)]).to_string()),
            t("tf_knowledge_publications"),
            t("tf_knowledge_documents"),
        ))
        .await?;
    }
    tx.commit().await?;
    let project = |id: &Uuid| json!({"kind": "project", "projectId": id});
    let cited = |id: &Uuid| {
        json!({"kind": "knowledge-document", "workspaceId": workspace_id, "sourceId": notes,
        "documentId": id, "revisionId": id, "publicationId": id, "accessEpoch": 1})
    };
    let mut readable: Vec<Value> = chats
        .iter()
        .map(|id| json!({"kind": "private-conversation", "conversationId": id}))
        .collect();
    readable.extend(opened.iter().map(|id| attached(id, &chats[0])));
    readable.extend(listed.iter().map(library));
    readable.push(library(&made));
    readable.extend(projects.iter().map(project));
    readable.extend(documents.iter().map(cited));
    let refused = vec![
        library(&theirs),
        library(&leaking),
        attached(&listed[0], &chats[0]),
        attached(&opened[0], &chats[1]),
        project(&their_project),
        cited(&Uuid::new_v4()),
        cited(&leaking_document),
        json!({"kind": "private-conversation", "conversationId": Uuid::new_v4()}),
    ];
    Ok(WideSources { readable, refused })
}

async fn wide_workspace_creation(
    platform: &mut Client,
    schema: &str,
    migration_url: &str,
    workspace_id: Uuid,
    [actor, other]: [&HumanActor; 2],
    team_id: Uuid,
    custom_owner: &str,
) -> TestResult {
    let t = |name: &str| qualified(schema, name);
    let person = actor.membership_id;
    let revision = "d".repeat(64);
    let mut sources = Vec::new();
    let (mut tables, mut agents, mut skills) = (Vec::new(), Vec::new(), Vec::new());
    for _ in 0..150 {
        let [table, agent, skill] = [(); 3].map(|()| Uuid::new_v4());
        sources.push(json!({"kind": "table-schema", "tableId": table, "revision": revision}));
        sources.push(json!({"kind": "agent-definition", "agentId": agent, "revision": revision}));
        sources.push(json!({"kind": "workspace-skill", "skillId": skill, "revision": revision}));
        tables.push(table.to_string());
        agents.push(agent.to_string());
        skills.push(skill.to_string());
    }
    let ids = |values: &[String]| format!("unnest('{{{}}}'::uuid[]) AS id", values.join(","));
    let (tables, agents, skills) = (ids(&tables), ids(&agents), ids(&skills));
    let mut wide = wide_sources(platform, schema, workspace_id, [actor, other]).await?;
    let mut owned_sources = wide.readable.clone();
    sources.extend(wide.readable);
    platform
        .batch_execute(&format!(
            "BEGIN; \
             INSERT INTO {}(id,owning_team_id,physical_table,display_name,target_revision) SELECT id,'{team_id}','wide_'||replace(id::text,'-',''),'Wide','{revision}' FROM {tables}; \
             INSERT INTO {all}(id,owning_team_id,display_name) SELECT id,'{team_id}','Wide agent' FROM {agents}; \
             INSERT INTO {}(agent_id,revision,definition) SELECT id,'{revision}','{{}}' FROM {agents}; \
             INSERT INTO {saved}(agent_id,soul_revision,definition_revision,projection) SELECT id,h.revision,'{revision}','{{}}' FROM {agents} CROSS JOIN (SELECT revision FROM {} WHERE id=1) h; \
             UPDATE {all} a SET saved_revision=s.soul_revision FROM {saved} s WHERE s.agent_id=a.id AND a.display_name='Wide agent'; \
             INSERT INTO {}(agent_id,membership_id,permission) SELECT id,'{person}','read' FROM {agents} ON CONFLICT DO NOTHING; \
             INSERT INTO {}(id,creator_id,saved_revision,active_revision,enabled) SELECT id,'{person}','{revision}','{revision}',true FROM {skills}; \
             INSERT INTO {}(skill_id,revision,definition,author_id) SELECT id,'{revision}','{{}}','{person}' FROM {skills}; \
             INSERT INTO {}(skill_id,revision,reviewer_id) SELECT id,'{revision}','{person}' FROM {skills}; \
             INSERT INTO {}(skill_id,membership_id,permission) SELECT id,'{person}','read' FROM {skills} ON CONFLICT DO NOTHING; \
             COMMIT",
            t("tf_table_catalog"),
            t("tf_agent_definitions"),
            t("tf_soul_head"),
            t("tf_agent_person_grants"),
            t("tf_workspace_skills"),
            t("tf_workspace_skill_revisions"),
            t("tf_workspace_skill_reviews"),
            t("tf_skill_person_grants"),
            all = t("tf_agents"),
            saved = t("tf_agent_saved_revisions"),
        ))
        .await?;
    let agent = Uuid::parse_str(sources[1]["agentId"].as_str().ok_or("Expected an agent")?)?;
    platform
        .execute(
            &format!(
                "INSERT INTO {}(id,agent_id,definition_revision,scope) VALUES($1,$1,$2,'[]')",
                t("tf_agent_activations")
            ),
            &[&agent, &revision],
        )
        .await?;
    let private_task = |id: &Uuid| json!({"kind": "private-task", "taskId": id});
    let runs: Vec<Uuid> = (0..450).map(|_| Uuid::new_v4()).collect();
    let their_run = Uuid::new_v4();
    for (ids, owner) in [(&runs[..], actor), (&[their_run][..], other)] {
        platform
            .execute(
                &format!(
                    "INSERT INTO {}(id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id) \
                     SELECT id,$2,$3,$4,$4,$5,'[]','[]','{{}}',id FROM unnest($1::uuid[]) AS id",
                    t("tf_agent_tasks")
                ),
                &[&ids, &owner.user_id, &owner.membership_id, &agent, &revision],
            )
            .await?;
    }
    owned_sources.extend(runs.iter().map(private_task));
    wide.refused.push(private_task(&their_run));
    let upstream: Config = migration_url.parse()?;
    let Host::Tcp(host) = &upstream.get_hosts()[0] else {
        return Err("Expected a TCP host".into());
    };
    let port = upstream.get_ports()[0];
    let distant = distant_database(format!("{host}:{port}")).await?;
    let url = migration_url.replacen(&format!(":{port}/"), &format!(":{distant}/"), 1);
    let config = TableExecutionConfig {
        batch_rows: 8,
        cutover_rows: 1,
    };
    let workspace = workspace_id.hyphenated().to_string();
    let missing = Uuid::new_v4();
    let missing_revision = "0".repeat(64);
    let refused = [
        json!({"kind": "table-schema", "tableId": missing, "revision": revision}),
        json!({"kind": "agent-definition", "agentId": missing, "revision": revision}),
        json!({"kind": "agent-definition", "agentId": sources[1]["agentId"], "revision": missing_revision}),
        json!({"kind": "workspace-skill", "skillId": missing, "revision": revision}),
        json!({"kind": "workspace-skill", "skillId": sources[2]["skillId"], "revision": missing_revision}),
    ];
    let owned = wide
        .refused
        .iter()
        .filter(|source| matches!(source["kind"].as_str(), Some("project" | "private-task")));
    let direct: Vec<_> = std::iter::once(None)
        .chain(owned.cloned().map(Some))
        .map(|extra| (true, extra))
        .collect();
    let owner_tables = format!("{}, {}", t("tf_project_members"), t("tf_agent_tasks"));
    let mut granted = false;
    let cases = std::iter::once(None)
        .chain(refused.into_iter().chain(wide.refused).map(Some))
        .map(|extra| (false, extra))
        .chain(direct);
    for (reads_owners, extra) in cases {
        if reads_owners && !granted {
            platform
                .batch_execute(&format!(
                    "GRANT SELECT ON {owner_tables} TO \"{custom_owner}\""
                ))
                .await?;
            granted = true;
        }
        let definition: TableDefinition = serde_json::from_value(json!({
            "formatVersion": 2, "id": Uuid::new_v4(), "owningTeamId": team_id, "label": "Wide table",
            "fields": [{"id": Uuid::new_v4(), "label": "Title", "kind": "text", "required": false, "maxLength": 1000}],
            "uniqueKeys": [],
        }))?;
        let plans = creation_plans(&[&definition])?;
        let mut carried = if reads_owners {
            owned_sources.clone()
        } else {
            sources.clone()
        };
        carried.extend(extra.clone());
        let proposal_id = seed_sourced_proposal(
            platform,
            schema,
            workspace_id,
            actor,
            plans,
            &json!(carried),
            true,
        )
        .await?;
        let outcome = advance_table_proposal(&url, &workspace, proposal_id, &config).await?;
        if extra.is_none() {
            assert_eq!(outcome, AdvanceOutcome::Publish, "{reads_owners}");
        } else {
            assert_eq!(outcome, AdvanceOutcome::Blocked, "{extra:?}");
            let code: String = platform
                .query_one(
                    &format!(
                        "SELECT error_code FROM {} WHERE proposal_id=$1",
                        t("tf_table_executions")
                    ),
                    &[&proposal_id],
                )
                .await?
                .get(0);
            assert_eq!(code, "access-denied", "{extra:?}");
        }
    }
    platform
        .batch_execute(&format!(
            "REVOKE SELECT ON {owner_tables} FROM \"{custom_owner}\""
        ))
        .await?;
    Ok(())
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
            &format!("INSERT INTO {}(call_id,conversation_id,turn_id,action,revision,result,input_digest) SELECT $1,$2,$3,'create-table',revision,$4,$5 FROM {} WHERE id=1 AND mode IN ('auto','risk')", qualified(schema, "tf_action_review_receipts"), qualified(schema, "tf_action_review")),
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

async fn runtime_settings(tx: &Transaction<'_>) -> Result<Vec<String>, DbError> {
    let row = tx
        .query_one(
            "SELECT ARRAY[current_setting('search_path'), current_setting('statement_timeout'),
                    current_setting('lock_timeout'),
                    current_setting('idle_in_transaction_session_timeout'),
                    coalesce(current_setting('test.leak', true), '')]",
            &[],
        )
        .await?;
    Ok(row.try_get(0)?)
}

async fn assert_clean_transaction(
    runtime: &WorkspaceRuntime,
    workspace: Uuid,
) -> Result<i32, DbError> {
    let (backend, inside, outside) = runtime
        .transaction(workspace, |w| {
            Box::pin(async move {
                let backend: i32 =
                    w.tx.query_one("SELECT pg_backend_pid()", &[])
                        .await?
                        .try_get(0)?;
                let inside = runtime_settings(w.tx).await?;
                w.tx.batch_execute("ROLLBACK").await?;
                Ok((backend, inside, runtime_settings(w.tx).await?))
            })
        })
        .await?;
    assert_eq!(inside, ["pg_catalog", "30s", "5s", "30s", ""]);
    assert_eq!(outside[2..], ["0", "0", ""]);
    Ok(backend)
}

async fn workspace_runtime_edges(
    platform: &Client,
    platform_url: &str,
    runtime_url: &str,
    workspace: Uuid,
) -> TestResult {
    let key = EncryptionKey {
        key_id: "test".into(),
        key: [7; 32],
    };
    let aad = workspace_credential_aad(&workspace.to_string(), "runtime", 1, "test")?;
    let credential = serde_json::to_value(encrypt_versioned(runtime_url, &key, &aad)?)?;
    platform
        .execute(
            "UPDATE app.workspace_storage SET stage='ready', runtime_credential=$2,
                    migration_credential='{}', confirmation_credential='{}'
             WHERE workspace_id=$1",
            &[&workspace, &credential],
        )
        .await?;
    let runtime = WorkspaceRuntime::new(
        build_pool(platform_url, 1, Some("pg_catalog"))?,
        Keyring {
            current: key,
            previous: HashMap::new(),
        },
        1,
        1,
        1,
    );
    let backend = assert_clean_transaction(&runtime, workspace).await?;
    assert_eq!(
        assert_clean_transaction(&runtime, workspace).await?,
        backend
    );

    let failed: Result<(), DbError> = runtime
        .transaction(workspace, |w| {
            Box::pin(async move {
                w.tx.batch_execute("SET LOCAL lock_timeout='1s'; SET LOCAL test.leak='leaked'")
                    .await?;
                Err(DbError::Config("stop".into()))
            })
        })
        .await;
    assert!(matches!(failed, Err(DbError::Config(message)) if message == "stop"));
    assert_eq!(
        assert_clean_transaction(&runtime, workspace).await?,
        backend
    );

    platform.batch_execute("BEGIN").await?;
    platform
        .execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 740))",
            &[&workspace],
        )
        .await?;
    let cancelled = tokio::time::timeout(
        Duration::from_millis(300),
        assert_clean_transaction(&runtime, workspace),
    )
    .await;
    platform.batch_execute("ROLLBACK").await?;
    assert!(cancelled.is_err(), "setup must wait for the access lock");
    assert_eq!(
        assert_clean_transaction(&runtime, workspace).await?,
        backend
    );

    platform
        .batch_execute("ALTER FUNCTION app.workspace_access(uuid, boolean) RENAME TO hidden_access")
        .await?;
    let missing = assert_clean_transaction(&runtime, workspace).await;
    assert!(
        matches!(missing, Err(DbError::Postgres(error)) if error.code().is_some_and(|c| c.code() == "42883"))
    );
    assert_eq!(
        assert_clean_transaction(&runtime, workspace).await?,
        backend
    );
    platform
        .batch_execute("ALTER FUNCTION app.hidden_access(uuid, boolean) RENAME TO workspace_access")
        .await?;
    assert_clean_transaction(&runtime, workspace).await?;

    platform.batch_execute("BEGIN").await?;
    platform
        .execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 740))",
            &[&workspace],
        )
        .await?;
    let ran = Arc::new(AtomicBool::new(false));
    let action = ran.clone();
    let pending = runtime.transaction(workspace, move |_| {
        Box::pin(async move {
            action.store(true, Ordering::Relaxed);
            Ok(())
        })
    });
    let disable = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        platform
            .execute(
                "UPDATE app.workspace_storage SET stage='unavailable', disabled_at=now(),
                        disabled_operation_id=gen_random_uuid() WHERE workspace_id=$1",
                &[&workspace],
            )
            .await?;
        platform.batch_execute("COMMIT").await
    };
    let (denied, disabled) = tokio::join!(pending, disable);
    disabled?;
    assert!(matches!(
        denied,
        Err(DbError::Unavailable(StorageUnavailableCode::Disabled))
    ));
    assert!(!ran.load(Ordering::Relaxed));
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
