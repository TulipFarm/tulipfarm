//! Per-request handle lifecycle for public apps with approved data views
//! (port of `src/live-requests.ts`).

#![forbid(unsafe_code)]

use async_trait::async_trait;
use rand::RngCore;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::oneshot;

const RENEW_INTERVAL: Duration = Duration::from_secs(10);
const HANDLE_TTL_MS: i64 = 30_000;

#[derive(Debug, Clone)]
pub struct ServedApp {
    pub workspace_id: String,
    pub app_id: String,
    pub has_approved_views: bool,
}

#[async_trait]
pub trait LiveRequestStore: Send + Sync {
    async fn mint(&self, handle: &str, app: &ServedApp, ttl_ms: i64) -> Result<(), String>;
    async fn renew(&self, handle: &str, ttl_ms: i64) -> Result<(), String>;
    async fn close(&self, handle: &str) -> Result<(), String>;
}

pub struct PostgresLiveRequestStore {
    pool: tulipfarm_db::PgPool,
}

impl PostgresLiveRequestStore {
    pub fn new(pool: tulipfarm_db::PgPool) -> Self {
        Self { pool }
    }
}

#[async_trait]
impl LiveRequestStore for PostgresLiveRequestStore {
    async fn mint(&self, handle: &str, app: &ServedApp, ttl_ms: i64) -> Result<(), String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        let workspace_id = uuid::Uuid::parse_str(&app.workspace_id).map_err(|e| e.to_string())?;
        let app_id = uuid::Uuid::parse_str(&app.app_id).map_err(|e| e.to_string())?;
        client
            .execute(
                "INSERT INTO app.app_live_requests (handle, workspace_id, app_id, expires_at) \
                 VALUES ($1, $2, $3, NOW() + ($4::bigint * INTERVAL '1 millisecond'))",
                &[&handle, &workspace_id, &app_id, &ttl_ms],
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    async fn renew(&self, handle: &str, ttl_ms: i64) -> Result<(), String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        client
            .execute(
                "UPDATE app.app_live_requests \
                 SET expires_at = NOW() + ($2::bigint * INTERVAL '1 millisecond') \
                 WHERE handle = $1",
                &[&handle, &ttl_ms],
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    async fn close(&self, handle: &str) -> Result<(), String> {
        let client = self.pool.get().await.map_err(|e| e.to_string())?;
        client
            .execute(
                "DELETE FROM app.app_live_requests WHERE handle = $1",
                &[&handle],
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

pub struct LiveRequestGuard {
    pub handle: String,
    store: Arc<dyn LiveRequestStore>,
    cancel_tx: Option<oneshot::Sender<()>>,
}

impl LiveRequestGuard {
    pub async fn close(mut self) {
        if let Some(tx) = self.cancel_tx.take() {
            let _ = tx.send(());
        }
        let _ = self.store.close(&self.handle).await;
    }
}

impl Drop for LiveRequestGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.cancel_tx.take() {
            let _ = tx.send(());
            let store = Arc::clone(&self.store);
            let handle = self.handle.clone();
            tokio::spawn(async move {
                let _ = store.close(&handle).await;
            });
        }
    }
}

fn random_handle() -> String {
    let mut bytes = [0u8; 24];
    rand::rng().fill_bytes(&mut bytes);
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, bytes)
}

pub async fn open_live_request(
    store: &Arc<dyn LiveRequestStore>,
    app: &ServedApp,
) -> Result<Option<LiveRequestGuard>, String> {
    open_live_request_with_interval(store, app, RENEW_INTERVAL).await
}

async fn open_live_request_with_interval(
    store: &Arc<dyn LiveRequestStore>,
    app: &ServedApp,
    renew_interval: Duration,
) -> Result<Option<LiveRequestGuard>, String> {
    if !app.has_approved_views {
        return Ok(None);
    }
    let handle = random_handle();
    store.mint(&handle, app, HANDLE_TTL_MS).await?;
    let (cancel_tx, mut cancel_rx) = oneshot::channel();
    let renew_store = Arc::clone(store);
    let renew_handle = handle.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(renew_interval);
        interval.tick().await;
        loop {
            tokio::select! {
                _ = &mut cancel_rx => break,
                _ = interval.tick() => {
                    if let Err(err) = renew_store.renew(&renew_handle, HANDLE_TTL_MS).await {
                        tracing::warn!(error = %err, "live request handle renewal failed");
                    }
                }
            }
        }
    });
    Ok(Some(LiveRequestGuard {
        handle,
        store: Arc::clone(store),
        cancel_tx: Some(cancel_tx),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FakeStore {
        minted: Mutex<Vec<String>>,
        closed: Mutex<Vec<String>>,
        renews: AtomicUsize,
    }

    impl FakeStore {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                minted: Mutex::new(Vec::new()),
                closed: Mutex::new(Vec::new()),
                renews: AtomicUsize::new(0),
            })
        }
    }

    #[async_trait]
    impl LiveRequestStore for FakeStore {
        async fn mint(&self, handle: &str, _app: &ServedApp, _ttl_ms: i64) -> Result<(), String> {
            self.minted.lock().unwrap().push(handle.to_string());
            Ok(())
        }

        async fn renew(&self, _handle: &str, _ttl_ms: i64) -> Result<(), String> {
            self.renews.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }

        async fn close(&self, handle: &str) -> Result<(), String> {
            self.closed.lock().unwrap().push(handle.to_string());
            Ok(())
        }
    }

    #[tokio::test]
    async fn skips_mint_when_no_approved_views() {
        let store = FakeStore::new();
        let dyn_store: Arc<dyn LiveRequestStore> = store.clone();
        let app = ServedApp {
            workspace_id: "00000000-0000-4000-8000-000000000001".to_string(),
            app_id: "00000000-0000-4000-8000-000000000002".to_string(),
            has_approved_views: false,
        };
        let guard = open_live_request(&dyn_store, &app).await.unwrap();
        assert!(guard.is_none());
        assert!(store.minted.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn renews_until_closed_then_stops() {
        let store = FakeStore::new();
        let dyn_store: Arc<dyn LiveRequestStore> = store.clone();
        let app = ServedApp {
            workspace_id: "00000000-0000-4000-8000-000000000001".to_string(),
            app_id: "00000000-0000-4000-8000-000000000002".to_string(),
            has_approved_views: true,
        };
        let guard = open_live_request_with_interval(&dyn_store, &app, Duration::from_millis(10))
            .await
            .unwrap()
            .expect("guard");
        let handle = guard.handle.clone();
        tokio::time::sleep(Duration::from_millis(35)).await;
        assert!(store.renews.load(Ordering::SeqCst) > 0);
        guard.close().await;
        let renews_after_close = store.renews.load(Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(35)).await;
        assert_eq!(store.renews.load(Ordering::SeqCst), renews_after_close);
        assert_eq!(store.closed.lock().unwrap().as_slice(), &[handle]);
    }
}
