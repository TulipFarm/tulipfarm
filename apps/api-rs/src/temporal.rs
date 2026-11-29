//! Temporal workflow dispatch for workspace provisioning (`initializeIsolatedWorkspace`).

use std::future::Future;
use std::pin::Pin;
use std::str::FromStr;
use std::sync::Arc;
use std::time::Duration;
use temporalio_client::{
    Client, ClientOptions, Connection, ConnectionOptions, TlsOptions, UntypedWorkflow, Url,
    WorkflowIdConflictPolicy, WorkflowIdReusePolicy, WorkflowStartOptions,
};
use temporalio_common::data_converters::RawValue;
use temporalio_common::protos::coresdk::AsJsonPayloadExt;
use tokio::sync::OnceCell;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Abstraction over Temporal workflow dispatch so HTTP tests can stub it without a live Temporal server.
pub trait TemporalDispatcher: Send + Sync {
    fn dispatch_workspace_init(&self, workspace_id: String) -> BoxFuture<'_, Result<(), String>>;

    fn start_workflow(
        &self,
        _workflow_type: String,
        _workflow_id: String,
        _task_queue: String,
        _args: Vec<serde_json::Value>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err("temporal is not configured".to_string()) })
    }

    fn signal_with_start_workflow(
        &self,
        workflow_type: String,
        workflow_id: String,
        task_queue: String,
        args: Vec<serde_json::Value>,
        _signal_name: String,
        _signal_args: Vec<serde_json::Value>,
    ) -> BoxFuture<'_, Result<(), String>> {
        self.start_workflow(workflow_type, workflow_id, task_queue, args)
    }
}

/// No-op dispatcher used when `TEMPORAL_ADDRESS` is not configured.
#[derive(Debug, Default)]
pub struct DisabledTemporalDispatcher;

impl TemporalDispatcher for DisabledTemporalDispatcher {
    fn dispatch_workspace_init(&self, _workspace_id: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Err("temporal is not configured".to_string()) })
    }
}

/// Live Temporal dispatcher matching `apps/api/src/workspaces.ts`:
/// starts `initializeIsolatedWorkspace` with workflowId `workspace-storage-v1-{id}`,
/// `USE_EXISTING` conflict policy, `ALLOW_DUPLICATE` reuse policy, and 10s deadline.
pub struct LiveTemporalDispatcher {
    address: String,
    namespace: String,
    api_key: Option<String>,
    tls: bool,
    task_queue: String,
    client: OnceCell<Client>,
}

impl LiveTemporalDispatcher {
    pub fn new(
        address: String,
        namespace: String,
        api_key: Option<String>,
        tls: bool,
        task_queue: String,
    ) -> Arc<Self> {
        Arc::new(Self {
            address,
            namespace,
            api_key,
            tls,
            task_queue,
            client: OnceCell::new(),
        })
    }

    async fn get_client(&self) -> Result<&Client, String> {
        self.client
            .get_or_try_init(|| async {
                let raw_url = if self.address.starts_with("http://")
                    || self.address.starts_with("https://")
                {
                    self.address.clone()
                } else if self.tls {
                    format!("https://{}", self.address)
                } else {
                    format!("http://{}", self.address)
                };
                let url =
                    Url::from_str(&raw_url).map_err(|e| format!("invalid temporal url: {e}"))?;
                let tls_options = if self.tls || raw_url.starts_with("https://") {
                    Some(TlsOptions::default())
                } else {
                    None
                };
                let conn_opts = ConnectionOptions::new(url)
                    .maybe_tls_options(tls_options)
                    .maybe_api_key(self.api_key.clone())
                    .build();
                let connection = Connection::connect(conn_opts)
                    .await
                    .map_err(|e| format!("temporal connect failed: {e}"))?;
                Client::new(
                    connection,
                    ClientOptions::new(self.namespace.clone()).build(),
                )
                .map_err(|e| format!("temporal client init failed: {e}"))
            })
            .await
    }
}

impl TemporalDispatcher for LiveTemporalDispatcher {
    fn dispatch_workspace_init(&self, workspace_id: String) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let fut = async {
                let client = self.get_client().await?;
                let payload = workspace_id
                    .as_json_payload()
                    .map_err(|e| format!("payload encode failed: {e}"))?;
                let opts = WorkflowStartOptions::new(
                    self.task_queue.clone(),
                    format!("workspace-storage-v1-{workspace_id}"),
                )
                .id_conflict_policy(WorkflowIdConflictPolicy::UseExisting)
                .id_reuse_policy(WorkflowIdReusePolicy::AllowDuplicate)
                .build();
                client
                    .start_workflow(
                        UntypedWorkflow::new("initializeIsolatedWorkspace"),
                        RawValue::new(vec![payload]),
                        opts,
                    )
                    .await
                    .map(|_| ())
                    .map_err(|e| format!("start_workflow failed: {e}"))
            };
            tokio::time::timeout(Duration::from_secs(10), fut)
                .await
                .map_err(|_| "temporal dispatch timed out".to_string())?
        })
    }

    fn start_workflow(
        &self,
        workflow_type: String,
        workflow_id: String,
        task_queue: String,
        args: Vec<serde_json::Value>,
    ) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let fut = async {
                let client = self.get_client().await?;
                let mut payloads = Vec::with_capacity(args.len());
                for arg in args {
                    payloads.push(
                        arg.as_json_payload()
                            .map_err(|e| format!("payload encode failed: {e}"))?,
                    );
                }
                let opts = WorkflowStartOptions::new(task_queue, workflow_id)
                    .id_conflict_policy(WorkflowIdConflictPolicy::UseExisting)
                    .id_reuse_policy(WorkflowIdReusePolicy::AllowDuplicate)
                    .build();
                client
                    .start_workflow(
                        UntypedWorkflow::new(workflow_type),
                        RawValue::new(payloads),
                        opts,
                    )
                    .await
                    .map(|_| ())
                    .map_err(|e| format!("start_workflow failed: {e}"))
            };
            tokio::time::timeout(Duration::from_secs(10), fut)
                .await
                .map_err(|_| "temporal dispatch timed out".to_string())?
        })
    }
}
