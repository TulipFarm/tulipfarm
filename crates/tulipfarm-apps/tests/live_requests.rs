#![forbid(unsafe_code)]

use std::collections::HashMap;
use std::time::Duration;

use tokio_postgres::NoTls;
use tulipfarm_apps::{
    LiveAppRequest, RequestHandleKey, close_request_handle, data_view_release, mint_request_handle,
    renew_request_handle, sweep_expired_request_handles,
};
use tulipfarm_db::WorkspaceTx;
use tulipfarm_keyring::parse_keyring;
use uuid::Uuid;

type TestResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;

#[tokio::test]
async fn handles_store_only_a_digest_and_never_renew_after_expiry() -> TestResult {
    let url = match std::env::var("TEST_ADMIN_DATABASE_URL") {
        Ok(url) => url,
        Err(_) if std::env::var("REQUIRE_POSTGRES_PARITY").as_deref() != Ok("1") => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let (admin, connection) = tokio_postgres::connect(&url, NoTls).await?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let name = format!("tf_live_{}", Uuid::new_v4().simple());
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
    let request = LiveAppRequest {
        workspace_id: Uuid::new_v4(),
        app_id: Uuid::new_v4(),
        release_id: Uuid::new_v4(),
    };
    client
        .batch_execute(&format!(
            "CREATE SCHEMA app;
             CREATE TABLE app.workspaces (id uuid PRIMARY KEY);
             INSERT INTO app.workspaces VALUES ('{}');
             {}",
            request.workspace_id,
            include_str!("../../../apps/database/migrations/0016_app_live_requests.sql")
        ))
        .await?;
    let keyring = parse_keyring(
        &HashMap::from([
            ("WORKSPACE_RUNTIME_KEY_ID".to_owned(), "test".to_owned()),
            ("WORKSPACE_RUNTIME_KEY".to_owned(), "11".repeat(32)),
        ]),
        "WORKSPACE_RUNTIME",
    )?;
    let key = RequestHandleKey::from_keyring(&keyring);

    let live = mint_request_handle(&pool, &key, &request).await?;
    let expired = mint_request_handle(&pool, &key, &request).await?;
    assert_ne!(live, expired);
    let stored = client
        .query_one(
            "SELECT workspace_id, app_id, release_id, \
             expires_at BETWEEN clock_timestamp() + interval '50 seconds' \
               AND clock_timestamp() + interval '61 seconds' \
             FROM app.app_live_requests WHERE handle_sha256 = sha256(convert_to($1, 'UTF8'))",
            &[&live],
        )
        .await?;
    assert_eq!(
        (stored.get(0), stored.get(1), stored.get(2), stored.get(3)),
        (
            request.workspace_id,
            request.app_id,
            request.release_id,
            true
        )
    );

    client
        .execute(
            "UPDATE app.app_live_requests SET expires_at = clock_timestamp() - interval '1 second' \
             WHERE handle_sha256 = sha256(convert_to($1, 'UTF8'))",
            &[&expired],
        )
        .await?;
    assert!(renew_request_handle(&pool, &live).await?);
    assert!(!renew_request_handle(&pool, &expired).await?);
    assert_eq!(sweep_expired_request_handles(&pool).await?, 1);
    assert!(renew_request_handle(&pool, &live).await?);
    close_request_handle(&pool, &live).await?;
    assert!(!renew_request_handle(&pool, &live).await?);
    drop(client);
    release_needs_an_approved_view(&pool).await
}

async fn release_needs_an_approved_view(pool: &deadpool_postgres::Pool) -> TestResult {
    let mut client = pool.get().await?;
    let tx = client.transaction().await?;
    let (app, release, view) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    tx.batch_execute(&format!(
        "CREATE SCHEMA workspace;
         CREATE TABLE workspace.tf_apps (id uuid, kind text, approval_state text, live_release_id uuid,
           disabled_at timestamptz, archived_at timestamptz, editor_paused_at timestamptz,
           budget_paused_at timestamptz);
         CREATE TABLE workspace.tf_app_data_views (id uuid, app_id uuid);
         CREATE TABLE workspace.tf_app_data_view_grants (view_id uuid, approved_by uuid);
         INSERT INTO workspace.tf_apps VALUES ('{app}', 'public', 'approved', '{release}');"
    ))
    .await?;
    let serving = async || {
        let workspace = WorkspaceTx {
            tx: &tx,
            schema: "workspace",
            version: 1,
        };
        data_view_release(&workspace, app).await
    };
    assert_eq!(serving().await?, None);
    tx.batch_execute(&format!(
        "INSERT INTO workspace.tf_app_data_views VALUES ('{view}', '{app}');
         INSERT INTO workspace.tf_app_data_view_grants VALUES ('{view}', NULL);"
    ))
    .await?;
    assert_eq!(serving().await?, None);
    tx.batch_execute(
        "UPDATE workspace.tf_app_data_view_grants SET approved_by = gen_random_uuid()",
    )
    .await?;
    assert_eq!(serving().await?, Some(release));
    for stop in [
        "disabled_at = now()",
        "archived_at = now()",
        "editor_paused_at = now()",
        "budget_paused_at = now()",
        "approval_state = 'pending'",
        "kind = 'private'",
    ] {
        tx.batch_execute(&format!(
            "SAVEPOINT stop; UPDATE workspace.tf_apps SET {stop}"
        ))
        .await?;
        assert_eq!(serving().await?, None, "{stop}");
        tx.batch_execute("ROLLBACK TO stop").await?;
    }
    Ok(())
}
