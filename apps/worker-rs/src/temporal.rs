//! Temporal client & worker construction using `temporalio-sdk 1.3`.

use deadpool_postgres::Pool;
use std::str::FromStr;
use std::sync::Arc;
use temporalio_client::{Client, ClientOptions, Connection, ConnectionOptions, TlsOptions, Url};
use temporalio_common::worker::{WorkerDeploymentOptions, WorkerDeploymentVersion};
use temporalio_sdk::{Runtime, Worker, WorkerOptions};
use tulipfarm_keep::KeepClient;
use tulipfarm_keyring::Keyring;
use tulipfarm_object_storage::ObjectStore;
use tulipfarm_workspace_storage::WorkspaceRuntime;

use crate::activities::core_infra::EmailSenderConfig;
use crate::activities::{CoreActivities, KnowledgeActivities, RecommendationActivities};
use crate::config::WorkerConfig;
use crate::workflows::{
    AgentEvalRunWorkflow, AgentPlanRecoveryWorkflow, AgentPlanStepWorkflow,
    AgentTaskRecoveryWorkflow, AgentTaskStepWorkflow, AppBuildWorkflow, AppDraftHostWorkflow,
    AppProjectEdgeWorkflow, AppPublishWorkflow, AppRollbackWorkflow, AppServerPublishWorkflow,
    AppServerResizeWorkflow, AppServerRollbackWorkflow, AtlassianKnowledgeSyncWorkflow,
    BoundedAgentToolWorkflow, BusinessWorkflowV1, CodeSessionWorkflow, CodingRunWorkflow,
    ConversationMaintenanceWorkflow, ConversationReplyWorkflow, DeliverEmailWorkflow,
    ExecuteTableProposalWorkflow, GithubKnowledgeSyncWorkflow, GmailHeartbeatWorkflow,
    GoogleKnowledgeSyncWorkflow, HealthCheckWorkflow, KnowledgeDefaultsSyncWorkflow,
    KnowledgeIngestWorkflow, KnowledgeKeepSyncWorkflow, KnowledgeRetentionPurgeWorkflow,
    PlanDocumentWorkflow, PrepareAgentSaveWorkflow, RebuildRecommendationsWorkflow,
    SendEmailWorkflow, SkillImportWorkflow, SlackChannelAgentWorkflow,
    SlackDirectMessageFilesWorkflow, SlackDirectMessageWorkflow, SlackKnowledgeSyncWorkflow,
    SlackLinkPromptWorkflow, TaskCodingRunWorkflow, WorkflowCodingStepV1Workflow,
    WorkspaceMcpDiscoveryWorkflow,
};

pub struct BuiltWorkers {
    pub runtime: Runtime,
    pub client: Client,
    pub workers: Vec<(&'static str, String, Worker)>,
}

pub async fn build_workers(
    config: &WorkerConfig,
    authoring_pool: Option<Pool>,
    workspace_runtime: Option<Arc<WorkspaceRuntime>>,
    email_pool: Option<Pool>,
    email_keyring: Option<Arc<Keyring>>,
    object_store: Option<Arc<ObjectStore>>,
) -> Result<BuiltWorkers, Box<dyn std::error::Error + Send + Sync>> {
    let url = Url::from_str(&config.temporal_address)?;
    let tls_options = if config.temporal_tls || config.temporal_address.starts_with("https://") {
        Some(TlsOptions::default())
    } else {
        None
    };
    let connection_options = ConnectionOptions::new(url)
        .maybe_tls_options(tls_options)
        .maybe_api_key(config.temporal_api_key.clone())
        .build();

    let runtime = Runtime::from_current_tokio(Default::default())?;
    let connection = Connection::connect(connection_options).await?;
    let client = Client::new(
        connection,
        ClientOptions::new(config.temporal_namespace.clone()).build(),
    )?;

    let mut workers = Vec::new();

    let email_sender = match &config.email_delivery {
        Some(cfg) => EmailSenderConfig::from_transport(Some(cfg.transport.clone())),
        None => EmailSenderConfig::from_env(),
    };

    if config.role.runs_core() {
        let queue = config.core_task_queue();
        let worker_options = WorkerOptions::new(queue.clone())
            .deployment_options(
                WorkerDeploymentOptions::new(
                    WorkerDeploymentVersion::builder()
                        .deployment_name("tulipfarm-worker-rust")
                        .build_id("0.1.0-wave1")
                        .build(),
                )
                .build(),
            )
            .register_activities(CoreActivities::new(
                authoring_pool,
                workspace_runtime.clone(),
                email_pool,
                email_keyring,
                email_sender,
                object_store.clone(),
            ))
            .register_workflow::<HealthCheckWorkflow>()?
            .register_workflow::<SendEmailWorkflow>()?
            .register_workflow::<DeliverEmailWorkflow>()?
            .register_workflow::<ExecuteTableProposalWorkflow>()?
            .register_workflow::<PrepareAgentSaveWorkflow>()?
            .register_workflow::<SlackLinkPromptWorkflow>()?
            .register_workflow::<SlackDirectMessageWorkflow>()?
            .register_workflow::<SlackDirectMessageFilesWorkflow>()?
            .register_workflow::<SlackChannelAgentWorkflow>()?
            .register_workflow::<GmailHeartbeatWorkflow>()?
            .register_workflow::<WorkspaceMcpDiscoveryWorkflow>()?
            .register_workflow::<SkillImportWorkflow>()?
            .register_workflow::<ConversationMaintenanceWorkflow>()?
            .register_workflow::<KnowledgeIngestWorkflow>()?
            .register_workflow::<ConversationReplyWorkflow>()?
            .register_workflow::<BoundedAgentToolWorkflow>()?
            .register_workflow::<BusinessWorkflowV1>()?
            .register_workflow::<AgentTaskStepWorkflow>()?
            .register_workflow::<AgentTaskRecoveryWorkflow>()?
            .register_workflow::<AgentPlanStepWorkflow>()?
            .register_workflow::<AgentPlanRecoveryWorkflow>()?
            .register_workflow::<PlanDocumentWorkflow>()?
            .register_workflow::<AgentEvalRunWorkflow>()?
            .register_workflow::<CodingRunWorkflow>()?
            .register_workflow::<TaskCodingRunWorkflow>()?
            .register_workflow::<CodeSessionWorkflow>()?
            .register_workflow::<WorkflowCodingStepV1Workflow>()?
            .register_workflow::<AppBuildWorkflow>()?
            .register_workflow::<AppPublishWorkflow>()?
            .register_workflow::<AppRollbackWorkflow>()?
            .register_workflow::<AppProjectEdgeWorkflow>()?
            .register_workflow::<AppServerPublishWorkflow>()?
            .register_workflow::<AppServerRollbackWorkflow>()?
            .register_workflow::<AppServerResizeWorkflow>()?
            .register_workflow::<AppDraftHostWorkflow>()?
            .build();
        let worker = Worker::new(&runtime, client.clone(), worker_options)?;
        workers.push(("core", queue, worker));

        let rec_queue = config.recommendations_task_queue();
        let rec_options = WorkerOptions::new(rec_queue.clone())
            .deployment_options(
                WorkerDeploymentOptions::new(
                    WorkerDeploymentVersion::builder()
                        .deployment_name("tulipfarm-recommendations-worker-rust")
                        .build_id("0.4.0-wave4")
                        .build(),
                )
                .build(),
            )
            .register_activities(RecommendationActivities::new(workspace_runtime.clone()))
            .register_workflow::<RebuildRecommendationsWorkflow>()?
            .build();
        let rec_worker = Worker::new(&runtime, client.clone(), rec_options)?;
        workers.push(("recommendations", rec_queue, rec_worker));
    }

    if config.role.runs_knowledge()
        && let Some(ws_rt) = workspace_runtime
    {
        let keep_client = KeepClient::from_env()
            .map_err(|e| format!("invalid keep configuration: {e}"))?
            .map(Arc::new);
        let queue = config.knowledge_task_queue();
        let worker_options = WorkerOptions::new(queue.clone())
            .deployment_options(
                WorkerDeploymentOptions::new(
                    WorkerDeploymentVersion::builder()
                        .deployment_name("tulipfarm-knowledge-worker-rust")
                        .build_id("0.2.0-wave2")
                        .build(),
                )
                .build(),
            )
            .register_activities(KnowledgeActivities::new(
                ws_rt,
                keep_client,
                object_store,
                config.keep_live(),
                true,
            ))
            .register_workflow::<KnowledgeRetentionPurgeWorkflow>()?
            .register_workflow::<KnowledgeKeepSyncWorkflow>()?
            .register_workflow::<KnowledgeIngestWorkflow>()?
            .register_workflow::<KnowledgeDefaultsSyncWorkflow>()?
            .register_workflow::<GoogleKnowledgeSyncWorkflow>()?
            .register_workflow::<SlackKnowledgeSyncWorkflow>()?
            .register_workflow::<GithubKnowledgeSyncWorkflow>()?
            .register_workflow::<AtlassianKnowledgeSyncWorkflow>()?
            .build();
        let worker = Worker::new(&runtime, client.clone(), worker_options)?;
        workers.push(("knowledge", queue, worker));
    }

    Ok(BuiltWorkers {
        runtime,
        client,
        workers,
    })
}
