#![forbid(unsafe_code)]

use crate::forward::Endpoint;
use async_trait::async_trait;
use indexmap::IndexMap;
use std::fmt;

#[derive(Debug, Clone)]
pub enum AppHostError {
    Unavailable,
    Failed(String),
}

impl fmt::Display for AppHostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable => write!(f, "AppHost is unavailable"),
            Self::Failed(msg) => write!(f, "AppHost error: {msg}"),
        }
    }
}

impl std::error::Error for AppHostError {}

#[async_trait]
pub trait AppHost: Send + Sync {
    async fn connect(&self, app_id: &str) -> Result<Endpoint, AppHostError>;

    async fn connect_host(&self, app_id: &str, host_ref: &str) -> Result<Endpoint, AppHostError> {
        let _ = (app_id, host_ref);
        Err(AppHostError::Unavailable)
    }
}

pub struct UnavailableAppHost;

#[async_trait]
impl AppHost for UnavailableAppHost {
    async fn connect(&self, _app_id: &str) -> Result<Endpoint, AppHostError> {
        Err(AppHostError::Unavailable)
    }
}

pub struct DirectAppHost {
    endpoint: Endpoint,
}

impl DirectAppHost {
    pub fn new(url: String) -> Self {
        Self {
            endpoint: Endpoint {
                url,
                headers: IndexMap::new(),
            },
        }
    }
}

#[async_trait]
impl AppHost for DirectAppHost {
    async fn connect(&self, _app_id: &str) -> Result<Endpoint, AppHostError> {
        Ok(self.endpoint.clone())
    }

    async fn connect_host(&self, _app_id: &str, _host_ref: &str) -> Result<Endpoint, AppHostError> {
        Ok(self.endpoint.clone())
    }
}
