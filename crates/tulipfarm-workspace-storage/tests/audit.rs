use std::time::Duration;

use tokio_postgres::NoTls;
use tulipfarm_workspace_storage::{
    run_audit_purge, sweep_audit_history, workspace_names_from_uuid,
};
use uuid::Uuid;

type TestResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;

#[tokio::test]
async fn purge_drains_expired_batches_without_deleting_internal_or_live_events() -> TestResult {
    let url = match std::env::var("TEST_ADMIN_DATABASE_URL") {
        Ok(url) => url,
        Err(_) if std::env::var("REQUIRE_POSTGRES_PARITY").as_deref() != Ok("1") => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let (admin, connection) = tokio_postgres::connect(&url, NoTls).await?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let name = format!("tf_audit_{}", Uuid::new_v4().simple());
    admin
        .batch_execute(&format!("CREATE DATABASE {name}"))
        .await?;
    let mut endpoint = url::Url::parse(&url)?;
    endpoint.set_path(&name);
    let result = tokio::spawn(async move { exercise(endpoint.as_str()).await }).await;
    admin
        .batch_execute(&format!("DROP DATABASE {name} WITH (FORCE)"))
        .await?;
    result?
}

async fn exercise(url: &str) -> TestResult {
    let pool = tulipfarm_db::build_pool_with_timeouts(
        url,
        2,
        Some("pg_catalog"),
        Duration::from_secs(5),
        Some(10_000),
    )?;
    let client = pool.get().await?;
    let id = Uuid::new_v4();
    let schema = workspace_names_from_uuid(id).schema;
    let migration =
        include_str!("../../../packages/workspace-storage/common/0189_workspace_audit.sql")
            .replace("{{schema}}", &schema)
            .replace("{{runtime}}", "CURRENT_USER");
    client.batch_execute(&format!(
        "CREATE SCHEMA app;
         CREATE TABLE app.workspace_storage (workspace_id uuid PRIMARY KEY, stage text);
         INSERT INTO app.workspace_storage VALUES ('{id}', 'ready');
         CREATE SCHEMA {schema};
         CREATE TABLE {schema}.tf_common_migrations (name text PRIMARY KEY);
         CREATE TABLE {schema}.tf_memberships (id uuid PRIMARY KEY, removed_at timestamptz);
         CREATE TABLE {schema}.tf_audit_events (id uuid PRIMARY KEY, actor_id text, operation text, subject_id uuid);
         CREATE TABLE {schema}.tf_agent_tool_calls (status text);
         CREATE TABLE {schema}.tf_conversation_approval_resolutions ();
         CREATE TABLE {schema}.tf_agent_task_decisions ();
         CREATE TABLE {schema}.tf_agent_plan_approvals ();
         CREATE TABLE {schema}.tf_mcp_decisions ();
         CREATE TABLE {schema}.tf_mcp_policy_evaluations ();
         CREATE TABLE {schema}.tf_mcp_claims ();
         CREATE TABLE {schema}.tf_mcp_receipts ();
         CREATE TABLE {schema}.tf_mcp_reconciliations ();
         {migration}
         INSERT INTO {schema}.tf_common_migrations VALUES ('0189_workspace_audit.sql');
         INSERT INTO {schema}.tf_audit_events SELECT gen_random_uuid(), 'fixture', 'table.transfer', gen_random_uuid()
           FROM generate_series(1, 2002);
         UPDATE {schema}.tf_audit_history SET occurred_at=now()-interval '92 days'
           WHERE id IN (SELECT id FROM {schema}.tf_audit_history LIMIT 2001);"
    )).await?;
    let first = sweep_audit_history(&pool, None).await?;
    assert_eq!(first.deleted, 1000);
    assert!(first.backlog);
    let (stop, shutdown) = tokio::sync::watch::channel(false);
    let observe = async {
        let count = format!("SELECT count(*) FROM {schema}.tf_audit_history");
        while client.query_one(&count, &[]).await?.get::<_, i64>(0) != 1 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        stop.send(true)?;
        TestResult::Ok(())
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        let (_, observed) = tokio::join!(run_audit_purge(&pool, shutdown), observe);
        observed
    })
    .await??;
    client.batch_execute(&format!(
        "UPDATE {schema}.tf_audit_history SET occurred_at=now()-interval '5 days';
         UPDATE {schema}.tf_audit_policy SET expired_before=now()-interval '2 days',retention_days=365;
         INSERT INTO {schema}.tf_audit_events VALUES (gen_random_uuid(),'fixture','team.create',gen_random_uuid());"
    )).await?;
    assert_eq!(sweep_audit_history(&pool, None).await?.deleted, 1);
    assert_eq!(sweep_audit_history(&pool, None).await?.deleted, 0);
    let row = client.query_one(&format!(
        "SELECT action, (SELECT count(*) FROM {schema}.tf_audit_events) FROM {schema}.tf_audit_history"
    ), &[]).await?;
    assert_eq!(row.get::<_, String>(0), "team.create");
    assert_eq!(row.get::<_, i64>(1), 2003);
    Ok(())
}
