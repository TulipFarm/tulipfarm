use std::time::Duration;

use anyhow::{Result, ensure};
use temporalio_client::{
    Client, ClientOptions, Connection, ConnectionOptions, TlsOptions, WorkflowGetResultOptions,
    WorkflowIdReusePolicy, WorkflowStartOptions, errors::WorkflowStartError, tonic::Request,
};
use temporalio_common::{
    HasWorkflowDefinition, WorkflowDefinition,
    data_converters::MultiArgs2,
    protos::temporal::api::{
        common::v1::{Header, Payload},
        workflowservice::v1::DescribeNamespaceRequest,
    },
};
use tokio::sync::OnceCell;
use url::Url;
use uuid::Uuid;

use super::{Env, setting};
use axum::http::uri::Authority;
use tulipfarm_config::load_secret_files_map;

struct Probe(&'static str);

impl WorkflowDefinition for Probe {
    type Input = ();
    type Output = String;

    fn name(&self) -> &str {
        self.0
    }
}

impl HasWorkflowDefinition for Probe {
    type Run = Self;
}

struct SuggestNames;

impl WorkflowDefinition for SuggestNames {
    type Input = MultiArgs2<String, String>;
    type Output = ();

    fn name(&self) -> &str {
        "suggestAssistantNames"
    }
}

impl HasWorkflowDefinition for SuggestNames {
    type Run = Self;
}

fn trace_header(context: &opentelemetry::Context) -> Option<Header> {
    let mut headers = axum::http::HeaderMap::new();
    tulipfarm_telemetry::inject_http_context(context, &mut headers);
    let parent = headers.get("traceparent")?.to_str().ok()?;
    let payload = Payload {
        metadata: [("encoding".into(), b"json/plain".to_vec())].into(),
        data: serde_json::to_vec(&serde_json::json!({"traceparent":parent})).ok()?,
        ..Default::default()
    };
    Some(Header {
        fields: [("_tracer-data".into(), payload)].into(),
    })
}

pub(crate) struct Temporal {
    client: OnceCell<Client>,
    namespace: String,
    queue: String,
    storage_queue: String,
    options: Result<ConnectionOptions>,
}

fn options(env: &mut Env) -> Result<ConnectionOptions> {
    load_secret_files_map(env, &["TEMPORAL_API_KEY"])?;
    let key = env
        .get("TEMPORAL_API_KEY")
        .filter(|s| !s.is_empty())
        .cloned();
    let tls = match setting(env, "TEMPORAL_TLS", "") {
        "true" => true,
        "false" => false,
        "" => key.is_some(),
        _ => anyhow::bail!("invalid TEMPORAL_TLS"),
    };
    let address = setting(env, "TEMPORAL_ADDRESS", "127.0.0.1:7233");
    let authority = address.parse::<Authority>()?;
    let host = authority.host();
    ensure!(
        !host.is_empty() && !address.contains('@'),
        "invalid Temporal host"
    );
    let port = if address == host {
        7233
    } else {
        authority
            .port_u16()
            .ok_or_else(|| anyhow::anyhow!("invalid Temporal port"))?
    };
    let scheme = if tls { "https" } else { "http" };
    let target = Url::parse(&format!("{scheme}://{host}:{port}"))?;
    Ok(ConnectionOptions::new(target)
        .maybe_tls_options(tls.then(|| TlsOptions::builder().build()))
        .maybe_api_key(key)
        .build())
}

impl Temporal {
    pub(crate) fn new(env: &mut Env) -> Self {
        Self {
            client: OnceCell::new(),
            namespace: setting(env, "TEMPORAL_NAMESPACE", "default").to_owned(),
            queue: setting(env, "TEMPORAL_TASK_QUEUE", "tulipfarm").to_owned(),
            storage_queue: setting(env, "TEMPORAL_STORAGE_TASK_QUEUE", "tulipfarm-storage-v1")
                .to_owned(),
            options: options(env),
        }
    }

    async fn client(&self) -> Result<&Client> {
        ensure!(!self.namespace.trim().is_empty(), "missing namespace");
        self.client
            .get_or_try_init(|| async {
                let options = self
                    .options
                    .as_ref()
                    .map_err(|_| anyhow::anyhow!("invalid Temporal configuration"))?;
                let connection = Connection::connect(options.clone()).await?;
                Ok(Client::new(
                    connection,
                    ClientOptions::new(self.namespace.clone()).build(),
                )?)
            })
            .await
    }

    pub(super) async fn describe(&self) -> Result<()> {
        self.client()
            .await?
            .connection()
            .workflow_service()
            .describe_namespace(Request::new(DescribeNamespaceRequest {
                namespace: self.namespace.clone(),
                ..Default::default()
            }))
            .await?;
        Ok(())
    }

    pub(super) async fn worker(&self) -> Result<()> {
        self.execute("healthCheck", "health", &self.queue, "ok")
            .await
    }

    pub(super) async fn storage(&self) -> Result<()> {
        self.execute(
            "storageHealthCheck",
            "storage-health",
            &self.storage_queue,
            "isolated-v1",
        )
        .await
    }

    pub(crate) async fn suggest_names(
        &self,
        workspace: Uuid,
        user: Uuid,
        context: &opentelemetry::Context,
    ) -> Result<()> {
        ensure!(!self.queue.trim().is_empty(), "missing task queue");
        let options =
            WorkflowStartOptions::new(&self.queue, format!("assistant-names:{workspace}:{user}"))
                .id_reuse_policy(WorkflowIdReusePolicy::RejectDuplicate)
                .maybe_header(trace_header(context))
                .build();
        let start = async {
            let input = MultiArgs2(workspace.to_string(), user.to_string());
            match self
                .client()
                .await?
                .start_workflow(SuggestNames, input, options)
                .await
            {
                Ok(_) | Err(WorkflowStartError::AlreadyStarted { .. }) => Ok(()),
                Err(error) => Err(error.into()),
            }
        };
        tokio::time::timeout(Duration::from_secs(5), start).await?
    }

    async fn execute(
        &self,
        name: &'static str,
        prefix: &str,
        queue: &str,
        expected: &str,
    ) -> Result<()> {
        ensure!(!queue.trim().is_empty(), "missing task queue");
        let id = format!("{prefix}-{}", Uuid::new_v4());
        let options = WorkflowStartOptions::new(queue, id)
            .execution_timeout(Duration::from_secs(5))
            .build();
        let handle = self
            .client()
            .await?
            .start_workflow(Probe(name), (), options)
            .await?;
        let result = handle
            .get_result(WorkflowGetResultOptions::builder().build())
            .await?;
        ensure!(result == expected, "unexpected health result");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn temporal_cloud_and_self_hosted_targets() -> Result<()> {
        let mut env = Env::from([
            ("TEMPORAL_ADDRESS".into(), "cloud.example".into()),
            ("TEMPORAL_API_KEY".into(), "test".into()),
        ]);
        let cloud = options(&mut env)?;
        assert_eq!(cloud.target.as_str(), "https://cloud.example:7233/");
        assert!(cloud.tls_options.is_some());
        env.remove("TEMPORAL_API_KEY");
        env.insert("TEMPORAL_TLS".into(), "false".into());
        env.insert("TEMPORAL_ADDRESS".into(), "[::1]:7234".into());
        let local = options(&mut env)?;
        assert_eq!(local.target.as_str(), "http://[::1]:7234/");
        assert!(local.tls_options.is_none());
        for bad in ["https://host", "host:bad", "host/path", "user@host", ""] {
            env.insert("TEMPORAL_ADDRESS".into(), bad.into());
            assert!(options(&mut env).is_err());
        }
        Ok(())
    }
}
