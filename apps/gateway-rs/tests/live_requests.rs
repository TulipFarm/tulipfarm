#![forbid(unsafe_code)]

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::{Mutex, Notify};
use tulipfarm_apps::LiveAppRequest;
use tulipfarm_gateway::live_requests::{LiveRequest, LiveRequestStore, ServedApp};
use uuid::Uuid;

struct FakeStore {
    renews: AtomicUsize,
    closed: Mutex<Vec<String>>,
    block_renew: Option<Arc<Notify>>,
}

#[async_trait]
impl LiveRequestStore for FakeStore {
    async fn data_release(&self, _app: ServedApp) -> Result<Option<Uuid>, String> {
        Ok(Some(Uuid::from_u128(3)))
    }

    async fn mint(&self, _request: LiveAppRequest) -> Result<String, String> {
        Ok("tfr_minted".to_owned())
    }

    async fn renew(&self, _handle: &str) -> Result<bool, String> {
        self.renews.fetch_add(1, Ordering::SeqCst);
        if let Some(gate) = &self.block_renew {
            gate.notified().await;
        }
        Ok(true)
    }

    async fn close(&self, handle: &str) -> Result<(), String> {
        self.closed.lock().await.push(handle.to_owned());
        Ok(())
    }

    async fn sweep(&self) -> Result<u64, String> {
        Ok(0)
    }
}

fn app() -> ServedApp {
    ServedApp {
        workspace_id: Uuid::from_u128(1),
        app_id: Uuid::from_u128(2),
    }
}

#[tokio::test]
async fn live_request_renews_and_closes_on_drop() -> Result<(), Box<dyn std::error::Error>> {
    let store = Arc::new(FakeStore {
        renews: AtomicUsize::new(0),
        closed: Mutex::new(Vec::new()),
        block_renew: None,
    });
    let (live, handle) = LiveRequest::open(store.clone(), app(), Duration::from_millis(15))
        .await
        .ok_or("expected minted live request")?;
    assert_eq!(handle, "tfr_minted");

    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(store.renews.load(Ordering::SeqCst) > 0);

    drop(live);
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(*store.closed.lock().await, vec!["tfr_minted".to_owned()]);
    let count_after_close = store.renews.load(Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(store.renews.load(Ordering::SeqCst), count_after_close);
    Ok(())
}

#[tokio::test]
async fn slow_renew_is_not_stacked_by_later_ticks() -> Result<(), Box<dyn std::error::Error>> {
    let gate = Arc::new(Notify::new());
    let store = Arc::new(FakeStore {
        renews: AtomicUsize::new(0),
        closed: Mutex::new(Vec::new()),
        block_renew: Some(gate.clone()),
    });
    let (live, _handle) = LiveRequest::open(store.clone(), app(), Duration::from_millis(10))
        .await
        .ok_or("expected minted live request")?;

    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(store.renews.load(Ordering::SeqCst), 1);

    gate.notify_waiters();
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert!(store.renews.load(Ordering::SeqCst) >= 2);
    live.close().await;
    Ok(())
}
