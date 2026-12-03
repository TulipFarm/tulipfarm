#![forbid(unsafe_code)]

use std::sync::Arc;

use async_trait::async_trait;
use futures_util::TryStreamExt;
use tulipfarm_apps::{
    CurrentAppRoute, LiveAppRequest, PreviewAccessResult, PreviewSession, RequestHandleKey,
    close_request_handle, data_view_release, mint_request_handle, read_current_app_route,
    read_preview_session, read_preview_target, redeem_preview_ticket, release_file_key,
    renew_request_handle, sweep_expired_request_handles,
};
use tulipfarm_db::{DbError, Pool, WorkspaceRuntime};
use tulipfarm_object_storage::ObjectStorageClient;
use uuid::Uuid;

use crate::http::{GatewayBody, stream_body};
use crate::live_requests::{LiveRequestStore, ServedApp};
use crate::preview::{PreviewObjects, PreviewStore};
use crate::public_apps::{ReleaseFiles, RouteLookup, StaticFile};

pub struct PostgresRouteLookup {
    platform: Pool,
}

impl PostgresRouteLookup {
    pub fn new(platform: Pool) -> Self {
        Self { platform }
    }
}

#[async_trait]
impl RouteLookup for PostgresRouteLookup {
    async fn route(&self, name: &str) -> Result<Option<CurrentAppRoute>, DbError> {
        read_current_app_route(&self.platform, name).await
    }
}

pub struct PostgresPreviewStore {
    platform: Pool,
    runtime: Option<WorkspaceRuntime>,
}

impl PostgresPreviewStore {
    pub fn new(platform: Pool, runtime: Option<WorkspaceRuntime>) -> Self {
        Self { platform, runtime }
    }
}

#[async_trait]
impl PreviewStore for PostgresPreviewStore {
    async fn redeem(&self, preview_key: &str, ticket: &str) -> Result<Option<String>, DbError> {
        if self.runtime.is_none() {
            return Err(DbError::Config(
                "Workspace storage is unavailable".to_owned(),
            ));
        }
        redeem_preview_ticket(&self.platform, preview_key, ticket).await
    }

    async fn session(
        &self,
        preview_key: &str,
        token: &str,
    ) -> Result<Option<PreviewSession>, DbError> {
        if self.runtime.is_none() {
            return Err(DbError::Config(
                "Workspace storage is unavailable".to_owned(),
            ));
        }
        read_preview_session(&self.platform, preview_key, token).await
    }

    async fn target(&self, session: &PreviewSession) -> Result<PreviewAccessResult, DbError> {
        let Some(runtime) = &self.runtime else {
            return Err(DbError::Config(
                "Workspace storage is unavailable".to_owned(),
            ));
        };
        let session = session.clone();
        runtime
            .transaction(session.workspace_id, move |tx| {
                Box::pin(async move { read_preview_target(&tx, &session).await })
            })
            .await
    }
}

pub struct PostgresLiveRequestStore {
    platform: Pool,
    runtime: WorkspaceRuntime,
    key: RequestHandleKey,
}

impl PostgresLiveRequestStore {
    pub fn new(platform: Pool, runtime: WorkspaceRuntime, key: RequestHandleKey) -> Self {
        Self {
            platform,
            runtime,
            key,
        }
    }
}

#[async_trait]
impl LiveRequestStore for PostgresLiveRequestStore {
    async fn data_release(&self, app: ServedApp) -> Result<Option<Uuid>, String> {
        self.runtime
            .transaction(app.workspace_id, move |tx| {
                Box::pin(async move { data_view_release(&tx, app.app_id).await })
            })
            .await
            .map_err(|e| e.to_string())
    }

    async fn mint(&self, request: LiveAppRequest) -> Result<String, String> {
        mint_request_handle(&self.platform, &self.key, &request)
            .await
            .map_err(|e| e.to_string())
    }

    async fn renew(&self, handle: &str) -> Result<bool, String> {
        renew_request_handle(&self.platform, handle)
            .await
            .map_err(|e| e.to_string())
    }

    async fn close(&self, handle: &str) -> Result<(), String> {
        close_request_handle(&self.platform, handle)
            .await
            .map_err(|e| e.to_string())
    }

    async fn sweep(&self) -> Result<u64, String> {
        sweep_expired_request_handles(&self.platform)
            .await
            .map_err(|e| e.to_string())
    }
}

pub struct S3PreviewObjects {
    client: Arc<ObjectStorageClient>,
    bucket: String,
}

impl S3PreviewObjects {
    pub fn new(client: Arc<ObjectStorageClient>, bucket: String) -> Self {
        Self { client, bucket }
    }
}

#[async_trait]
impl PreviewObjects for S3PreviewObjects {
    async fn get_bytes(&self, key: &str) -> Result<Option<Vec<u8>>, String> {
        let Some(obj) = self
            .client
            .get_object(&self.bucket, key)
            .await
            .map_err(|e| e.to_string())?
        else {
            return Ok(None);
        };
        let mut out = Vec::new();
        let mut stream = obj.body;
        while let Some(chunk) = stream.try_next().await.map_err(|e| e.to_string())? {
            out.extend_from_slice(&chunk);
        }
        Ok(Some(out))
    }

    async fn get_stream(&self, key: &str) -> Result<Option<GatewayBody>, String> {
        let Some(obj) = self
            .client
            .get_object(&self.bucket, key)
            .await
            .map_err(|e| e.to_string())?
        else {
            return Ok(None);
        };
        let mapped = obj.body.map_err(|e| std::io::Error::other(e.to_string()));
        Ok(Some(stream_body(mapped)))
    }
}

pub struct S3ReleaseFiles {
    client: Arc<ObjectStorageClient>,
    bucket: String,
}

impl S3ReleaseFiles {
    pub fn new(client: Arc<ObjectStorageClient>, bucket: String) -> Self {
        Self { client, bucket }
    }
}

#[async_trait]
impl ReleaseFiles for S3ReleaseFiles {
    async fn read(&self, release_id: Uuid, path: &str) -> Result<Option<StaticFile>, String> {
        let Some(key) = release_file_key(release_id, path) else {
            return Ok(None);
        };
        let Some(obj) = self
            .client
            .get_object(&self.bucket, &key)
            .await
            .map_err(|e| e.to_string())?
        else {
            return Ok(None);
        };
        let content_type = obj.content_type;
        let bytes = obj.content_length;
        let mapped = obj.body.map_err(|e| std::io::Error::other(e.to_string()));
        Ok(Some(StaticFile {
            content_type,
            bytes,
            body: stream_body(mapped),
        }))
    }
}
