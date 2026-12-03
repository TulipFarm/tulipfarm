use std::collections::HashMap;

use async_trait::async_trait;
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostEndpoint {
    pub url: String,
    pub headers: HashMap<String, String>,
}

#[derive(Debug, Error)]
pub enum AppHostError {
    #[error("App host is unavailable")]
    Unavailable,
    #[error("App host error: {0}")]
    Other(String),
}

#[async_trait]
pub trait AppHost: Send + Sync {
    async fn connect(&self, app_id: Uuid) -> Result<HostEndpoint, AppHostError>;
    async fn connect_host(
        &self,
        app_id: Uuid,
        host_ref: &str,
    ) -> Result<HostEndpoint, AppHostError>;
}

pub struct UnavailableAppHost;

#[async_trait]
impl AppHost for UnavailableAppHost {
    async fn connect(&self, _app_id: Uuid) -> Result<HostEndpoint, AppHostError> {
        Err(AppHostError::Unavailable)
    }

    async fn connect_host(
        &self,
        _app_id: Uuid,
        _host_ref: &str,
    ) -> Result<HostEndpoint, AppHostError> {
        Err(AppHostError::Unavailable)
    }
}
