#![forbid(unsafe_code)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tulipfarm_apps::LiveAppRequest;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServedApp {
    pub workspace_id: Uuid,
    pub app_id: Uuid,
}

#[async_trait]
pub trait LiveRequestStore: Send + Sync {
    async fn data_release(&self, app: ServedApp) -> Result<Option<Uuid>, String>;
    async fn mint(&self, request: LiveAppRequest) -> Result<String, String>;
    async fn renew(&self, handle: &str) -> Result<bool, String>;
    async fn close(&self, handle: &str) -> Result<(), String>;
    async fn sweep(&self) -> Result<u64, String>;
}

pub struct LiveRequest {
    store: Arc<dyn LiveRequestStore>,
    closed: Arc<AtomicBool>,
    handle_slot: Arc<Mutex<Option<String>>>,
    renew_task: Mutex<Option<JoinHandle<()>>>,
}

impl LiveRequest {
    pub async fn open(
        store: Arc<dyn LiveRequestStore>,
        app: ServedApp,
        renew_interval: Duration,
    ) -> Option<(Self, String)> {
        let release_id = match store.data_release(app).await {
            Ok(Some(id)) => id,
            Ok(None) => return None,
            Err(err) => {
                tracing::error!(error = %err, "App request handle data_release failed");
                return None;
            }
        };
        let minted = match store
            .mint(LiveAppRequest {
                workspace_id: app.workspace_id,
                app_id: app.app_id,
                release_id,
            })
            .await
        {
            Ok(h) => h,
            Err(err) => {
                tracing::error!(error = %err, "App request handle mint failed");
                return None;
            }
        };

        let closed = Arc::new(AtomicBool::new(false));
        let handle_slot = Arc::new(Mutex::new(Some(minted.clone())));
        let store_clone = store.clone();
        let closed_clone = closed.clone();
        let handle_for_task = minted.clone();
        let renew_task = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(renew_interval);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if closed_clone.load(Ordering::Acquire) {
                    break;
                }
                match store_clone.renew(&handle_for_task).await {
                    Ok(true) => {}
                    Ok(false) => break,
                    Err(err) => {
                        tracing::error!(error = %err, "App request handle renew failed");
                    }
                }
            }
        });

        Some((
            Self {
                store,
                closed,
                handle_slot,
                renew_task: Mutex::new(Some(renew_task)),
            },
            minted,
        ))
    }

    pub async fn close(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Some(task) = self.renew_task.lock().await.take() {
            task.abort();
        }
        if let Some(handle) = self.handle_slot.lock().await.take()
            && let Err(err) = self.store.close(&handle).await
        {
            tracing::error!(error = %err, "App request handle close failed");
        }
    }
}

impl Drop for LiveRequest {
    fn drop(&mut self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        if let Ok(mut guard) = self.renew_task.try_lock()
            && let Some(task) = guard.take()
        {
            task.abort();
        }
        let store = self.store.clone();
        let slot = self.handle_slot.clone();
        tokio::spawn(async move {
            if let Some(handle) = slot.lock().await.take()
                && let Err(err) = store.close(&handle).await
            {
                tracing::error!(error = %err, "App request handle close failed");
            }
        });
    }
}
