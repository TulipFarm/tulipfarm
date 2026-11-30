pub mod agents;
pub mod coding_apps;
pub mod core_infra;
pub mod credentials;
pub mod email_delivery;
pub mod integrations;
pub mod knowledge_keep;
pub mod knowledge_providers;
pub mod knowledge_retention;
pub mod knowledge_sync;
pub mod llm;

use deadpool_postgres::Pool;
use serde_json::Value;
use std::sync::Arc;
use temporalio_macros::activities;
use temporalio_sdk::activities::{ActivityContext, ActivityError};
use tulipfarm_keep::KeepClient;
use tulipfarm_keyring::Keyring;
use tulipfarm_object_storage::ObjectStore;
use tulipfarm_workspace_storage::WorkspaceRuntime;

use self::agents::{
    AdvanceAgentPlanResult, AdvanceWorkflowResult, AgentEvalRunInput, AgentPlanStepInput,
    AgentTaskStepInput, AgentTaskStepResult, BoundedAgentToolInput, BoundedToolStepResult,
    BusinessWorkflowInput, ConversationReplyInput, PlanDocumentInput, PlanSpecialistRequest,
    advance_agent_plan, advance_business_workflow, discover_ready_workspaces, execute_agent_tool,
    fail_plan_document, generate_conversation_title, prepare_plan_document,
    process_agent_task_step, process_conversation_reply, publish_plan_document,
    recover_workspace_page, run_agent_eval, run_plan_specialist,
};
use self::coding_apps::{
    AppOperationInput, CodeSessionInput, CodeSessionSignal, CodeSessionStepResult, CodingRunInput,
    WorkflowCodingStepInput, advance_code_session, execute_workflow_coding_step, run_app_operation,
    run_coding_turn,
};

use self::core_infra::{
    EmailMessage, EmailSenderConfig, deliver_email_by_id, prepare_agent_definition,
    publish_table_proposal, send_email,
};
pub use self::integrations::RecommendationActivities;
use self::integrations::{
    ConversationMaintenanceInput, SkillImportInput, SlackDmFilesInput, SlackFileAdmissionResult,
    WorkspaceMcpDiscoveryInput, admit_slack_direct_message_files,
    admit_slack_direct_message_unread_files, deliver_slack_channel_agent,
    deliver_slack_direct_message, deliver_slack_link_prompt, discover_workspace_mcp,
    prepare_skill_import, process_conversation_maintenance, process_gmail_heartbeat,
};

use self::knowledge_keep::{
    KnowledgeKeepBatchOutcome, KnowledgeKeepFailureKind, KnowledgeKeepOutcome, KnowledgeKeepWork,
    due_knowledge_keep, forget_knowledge_keep_batch, record_knowledge_keep_failure,
    sync_knowledge_keep,
};
use self::knowledge_retention::{KNOWLEDGE_PURGE_BATCH, purge_expired_knowledge_batch};
use self::knowledge_sync::{
    KnowledgeWork, ProviderKnowledgeWork, process_default_knowledge_work, process_knowledge_work,
    process_provider_knowledge_work,
};

#[derive(Clone)]
pub struct CoreActivities {
    pub authoring_pool: Option<Pool>,
    pub workspace_runtime: Option<Arc<WorkspaceRuntime>>,
    pub email_pool: Option<Pool>,
    pub email_keyring: Option<Arc<Keyring>>,
    pub email_sender: EmailSenderConfig,
    pub object_store: Option<Arc<ObjectStore>>,
    pub integration_keyring: Option<Arc<Keyring>>,
    pub slack_keyring: Option<Arc<Keyring>>,
    pub http: reqwest::Client,
}

impl CoreActivities {
    pub fn new(
        authoring_pool: Option<Pool>,
        workspace_runtime: Option<Arc<WorkspaceRuntime>>,
        email_pool: Option<Pool>,
        email_keyring: Option<Arc<Keyring>>,
        email_sender: EmailSenderConfig,
        object_store: Option<Arc<ObjectStore>>,
    ) -> Self {
        Self {
            authoring_pool,
            workspace_runtime,
            email_pool,
            email_keyring,
            email_sender,
            object_store,
            integration_keyring: credentials::load_integration_keyring_from_env().map(Arc::new),
            slack_keyring: credentials::load_slack_keyring_from_env().map(Arc::new),
            http: reqwest::Client::new(),
        }
    }
}

#[activities]
impl CoreActivities {
    /// Parity with `apps/worker/src/activities.ts#ping`.
    #[activity(name = "ping")]
    pub async fn ping(self: Arc<Self>, _ctx: ActivityContext) -> Result<String, ActivityError> {
        Ok("ok".to_string())
    }

    #[activity(name = "sendEmail")]
    pub async fn send_email(
        self: Arc<Self>,
        _ctx: ActivityContext,
        to: String,
        message: EmailMessage,
    ) -> Result<(), ActivityError> {
        send_email(&self.http, &self.email_sender, &to, &message)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "deliverEmail")]
    pub async fn deliver_email(
        self: Arc<Self>,
        _ctx: ActivityContext,
        id: String,
    ) -> Result<(), ActivityError> {
        deliver_email_by_id(
            self.email_pool.as_ref(),
            self.email_keyring.as_deref(),
            &self.http,
            &self.email_sender,
            &id,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    /// Cross-queue activity executed by `storage-worker` (`advanceTableProposal`).
    #[activity(name = "advanceTableProposal")]
    pub async fn advance_table_proposal(
        self: Arc<Self>,
        _ctx: ActivityContext,
        _workspace_id: String,
        _proposal_id: String,
    ) -> Result<String, ActivityError> {
        Err(ActivityError::from(std::io::Error::other(
            "advanceTableProposal must be dispatched to the storage task queue",
        )))
    }

    #[activity(name = "publishTableProposal")]
    pub async fn publish_table_proposal(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
        proposal_id: String,
    ) -> Result<(), ActivityError> {
        let Some(rt) = &self.workspace_runtime else {
            return Err(ActivityError::from(std::io::Error::other(
                "workspace runtime not configured",
            )));
        };
        publish_table_proposal(rt, &workspace_id, &proposal_id)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "prepareAgentDefinition")]
    pub async fn prepare_agent_definition(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
        command_id: String,
    ) -> Result<String, ActivityError> {
        let Some(rt) = &self.workspace_runtime else {
            return Err(ActivityError::from(std::io::Error::other(
                "workspace runtime not configured",
            )));
        };
        prepare_agent_definition(rt, &workspace_id, &command_id)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "deliverSlackLinkPrompt")]
    pub async fn deliver_slack_link_prompt(
        self: Arc<Self>,
        _ctx: ActivityContext,
        payload: Value,
    ) -> Result<(), ActivityError> {
        deliver_slack_link_prompt(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.integration_keyring.as_deref(),
            self.slack_keyring.as_deref(),
            &payload,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "deliverSlackDirectMessage")]
    pub async fn deliver_slack_direct_message(
        self: Arc<Self>,
        _ctx: ActivityContext,
        payload: Value,
    ) -> Result<(), ActivityError> {
        deliver_slack_direct_message(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.integration_keyring.as_deref(),
            self.slack_keyring.as_deref(),
            &payload,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "admitSlackDirectMessageFiles")]
    pub async fn admit_slack_direct_message_files(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: SlackDmFilesInput,
    ) -> Result<SlackFileAdmissionResult, ActivityError> {
        admit_slack_direct_message_files(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            self.integration_keyring.as_deref(),
            self.slack_keyring.as_deref(),
            &input,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "admitSlackDirectMessageUnreadFiles")]
    pub async fn admit_slack_direct_message_unread_files(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: SlackDmFilesInput,
    ) -> Result<u32, ActivityError> {
        admit_slack_direct_message_unread_files(self.workspace_runtime.as_deref(), &input)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "deliverSlackChannelAgent")]
    pub async fn deliver_slack_channel_agent(
        self: Arc<Self>,
        _ctx: ActivityContext,
        payload: Value,
    ) -> Result<(), ActivityError> {
        deliver_slack_channel_agent(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.integration_keyring.as_deref(),
            self.slack_keyring.as_deref(),
            &payload,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processGmailHeartbeat")]
    pub async fn process_gmail_heartbeat(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
    ) -> Result<(), ActivityError> {
        process_gmail_heartbeat(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.integration_keyring.as_deref(),
            &workspace_id,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "discoverWorkspaceMcp")]
    pub async fn discover_workspace_mcp(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: WorkspaceMcpDiscoveryInput,
    ) -> Result<(), ActivityError> {
        discover_workspace_mcp(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.integration_keyring.as_deref(),
            &input,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "prepareSkillImport")]
    pub async fn prepare_skill_import(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: SkillImportInput,
    ) -> Result<(), ActivityError> {
        prepare_skill_import(self.workspace_runtime.as_deref(), &self.http, &input)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processConversationMaintenance")]
    pub async fn process_conversation_maintenance(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: ConversationMaintenanceInput,
    ) -> Result<(), ActivityError> {
        process_conversation_maintenance(self.workspace_runtime.as_deref(), &input)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processConversationReply")]
    pub async fn process_conversation_reply(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: ConversationReplyInput,
    ) -> Result<(), ActivityError> {
        process_conversation_reply(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "deliverConversationReply")]
    pub async fn deliver_conversation_reply(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: ConversationReplyInput,
    ) -> Result<(), ActivityError> {
        process_conversation_reply(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "generateConversationTitle")]
    pub async fn generate_conversation_title(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
        conversation_id: String,
    ) -> Result<bool, ActivityError> {
        generate_conversation_title(
            self.workspace_runtime.as_deref(),
            &self.http,
            &workspace_id,
            &conversation_id,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "executeAgentTool")]
    pub async fn execute_agent_tool(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: BoundedAgentToolInput,
    ) -> Result<BoundedToolStepResult, ActivityError> {
        execute_agent_tool(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "advanceWorkflow")]
    pub async fn advance_workflow(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: BusinessWorkflowInput,
    ) -> Result<AdvanceWorkflowResult, ActivityError> {
        advance_business_workflow(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processAgentTask")]
    pub async fn process_agent_task(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: AgentTaskStepInput,
    ) -> Result<AgentTaskStepResult, ActivityError> {
        process_agent_task_step(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processAgentTaskStep")]
    pub async fn process_agent_task_step(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: AgentTaskStepInput,
    ) -> Result<AgentTaskStepResult, ActivityError> {
        process_agent_task_step(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "discoverAgentTaskWorkspaces")]
    pub async fn discover_agent_task_workspaces(
        self: Arc<Self>,
        _ctx: ActivityContext,
        after: Option<String>,
        limit: i64,
    ) -> Result<Vec<String>, ActivityError> {
        discover_ready_workspaces(self.authoring_pool.as_ref(), after, limit)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "recoverAgentTaskPage")]
    pub async fn recover_agent_task_page(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
    ) -> Result<u32, ActivityError> {
        recover_workspace_page(
            self.workspace_runtime.as_deref(),
            &workspace_id,
            "agent-task",
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "advanceAgentPlan")]
    pub async fn advance_agent_plan(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: AgentPlanStepInput,
    ) -> Result<AdvanceAgentPlanResult, ActivityError> {
        advance_agent_plan(self.workspace_runtime.as_deref(), &input)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "runPlanSpecialist")]
    pub async fn run_plan_specialist(
        self: Arc<Self>,
        _ctx: ActivityContext,
        req: PlanSpecialistRequest,
    ) -> Result<(), ActivityError> {
        run_plan_specialist(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &req,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "discoverAgentPlanWorkspaces")]
    pub async fn discover_agent_plan_workspaces(
        self: Arc<Self>,
        _ctx: ActivityContext,
        after: Option<String>,
        limit: i64,
    ) -> Result<Vec<String>, ActivityError> {
        discover_ready_workspaces(self.authoring_pool.as_ref(), after, limit)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "recoverAgentPlanPage")]
    pub async fn recover_agent_plan_page(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
    ) -> Result<u32, ActivityError> {
        recover_workspace_page(
            self.workspace_runtime.as_deref(),
            &workspace_id,
            "agent-plan",
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "preparePlanDocument")]
    pub async fn prepare_plan_document(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: PlanDocumentInput,
    ) -> Result<Value, ActivityError> {
        prepare_plan_document(self.workspace_runtime.as_deref(), &input)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "renderPlanDocument")]
    pub async fn render_plan_document(
        self: Arc<Self>,
        _ctx: ActivityContext,
        _prepared: Value,
    ) -> Result<Value, ActivityError> {
        Err(ActivityError::from(std::io::Error::other(
            "renderPlanDocument must be dispatched to the render task queue",
        )))
    }

    #[activity(name = "publishPlanDocument")]
    pub async fn publish_plan_document(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: PlanDocumentInput,
        rendered: Value,
    ) -> Result<(), ActivityError> {
        publish_plan_document(
            self.workspace_runtime.as_deref(),
            self.object_store.as_deref(),
            &input,
            &rendered,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "failPlanDocument")]
    pub async fn fail_plan_document(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: PlanDocumentInput,
        reason: String,
    ) -> Result<(), ActivityError> {
        fail_plan_document(self.workspace_runtime.as_deref(), &input, &reason)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "runAgentEval")]
    pub async fn run_agent_eval(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: AgentEvalRunInput,
    ) -> Result<(), ActivityError> {
        run_agent_eval(self.workspace_runtime.as_deref(), &self.http, &input)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "runCodingTurn")]
    pub async fn run_coding_turn(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: CodingRunInput,
    ) -> Result<(), ActivityError> {
        run_coding_turn(
            self.workspace_runtime.as_deref(),
            &self.http,
            &input,
            "coding",
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "runTaskCodingTurn")]
    pub async fn run_task_coding_turn(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: CodingRunInput,
    ) -> Result<(), ActivityError> {
        run_coding_turn(
            self.workspace_runtime.as_deref(),
            &self.http,
            &input,
            "task-coding",
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "advanceCodeSession")]
    pub async fn advance_code_session(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: CodeSessionInput,
        signal: Option<CodeSessionSignal>,
    ) -> Result<CodeSessionStepResult, ActivityError> {
        advance_code_session(
            self.workspace_runtime.as_deref(),
            &self.http,
            &input,
            signal.as_ref(),
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "executeWorkflowCodingStep")]
    pub async fn execute_workflow_coding_step(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: WorkflowCodingStepInput,
    ) -> Result<(), ActivityError> {
        execute_workflow_coding_step(self.workspace_runtime.as_deref(), &self.http, &input)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "runAppBuild")]
    pub async fn run_app_build(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: AppOperationInput,
    ) -> Result<(), ActivityError> {
        run_app_operation(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
            "build",
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "runAppPublish")]
    pub async fn run_app_publish(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: AppOperationInput,
    ) -> Result<(), ActivityError> {
        run_app_operation(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
            "publish",
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "runAppRollback")]
    pub async fn run_app_rollback(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: AppOperationInput,
    ) -> Result<(), ActivityError> {
        run_app_operation(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
            "rollback",
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "runAppProjectEdge")]
    pub async fn run_app_project_edge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: AppOperationInput,
    ) -> Result<(), ActivityError> {
        run_app_operation(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
            "project-edge",
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "runAppServerPublish")]
    pub async fn run_app_server_publish(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: AppOperationInput,
    ) -> Result<(), ActivityError> {
        run_app_operation(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
            "server-publish",
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "runAppServerRollback")]
    pub async fn run_app_server_rollback(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: AppOperationInput,
    ) -> Result<(), ActivityError> {
        run_app_operation(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
            "server-rollback",
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "runAppServerResize")]
    pub async fn run_app_server_resize(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: AppOperationInput,
    ) -> Result<(), ActivityError> {
        run_app_operation(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
            "server-resize",
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "runAppDraftHost")]
    pub async fn run_app_draft_host(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: AppOperationInput,
    ) -> Result<(), ActivityError> {
        run_app_operation(
            self.workspace_runtime.as_deref(),
            &self.http,
            self.object_store.as_deref(),
            &input,
            "draft-host",
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }
}

#[derive(Clone)]
pub struct KnowledgeActivities {
    pub workspace_runtime: Arc<WorkspaceRuntime>,
    pub keep_client: Option<Arc<KeepClient>>,
    pub object_store: Option<Arc<ObjectStore>>,
    pub keep_live: bool,
    pub retention_purge_enabled: bool,
    pub integration_keyring: Option<Arc<Keyring>>,
    pub slack_keyring: Option<Arc<Keyring>>,
    pub http: reqwest::Client,
}

impl KnowledgeActivities {
    pub fn new(
        workspace_runtime: Arc<WorkspaceRuntime>,
        keep_client: Option<Arc<KeepClient>>,
        object_store: Option<Arc<ObjectStore>>,
        keep_live: bool,
        retention_purge_enabled: bool,
    ) -> Self {
        Self {
            workspace_runtime,
            keep_client,
            object_store,
            keep_live,
            retention_purge_enabled,
            integration_keyring: credentials::load_integration_keyring_from_env().map(Arc::new),
            slack_keyring: credentials::load_slack_keyring_from_env().map(Arc::new),
            http: reqwest::Client::new(),
        }
    }
}

#[activities]
impl KnowledgeActivities {
    /// Parity with `apps/worker/src/knowledge-retention-activities.ts#purgeExpiredKnowledge`.
    #[activity(name = "purgeExpiredKnowledge")]
    pub async fn purge_expired_knowledge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
    ) -> Result<i64, ActivityError> {
        if !self.retention_purge_enabled {
            return Ok(0);
        }
        purge_expired_knowledge_batch(
            &self.workspace_runtime,
            &workspace_id,
            KNOWLEDGE_PURGE_BATCH,
            self.keep_live,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "dueKnowledgeKeep")]
    pub async fn due_knowledge_keep(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
        after: Option<String>,
        limit: i64,
    ) -> Result<Vec<KnowledgeKeepWork>, ActivityError> {
        due_knowledge_keep(
            &self.workspace_runtime,
            self.keep_client.as_deref(),
            &workspace_id,
            after.as_deref(),
            limit,
        )
        .await
        .map_err(|e| {
            ActivityError::from(std::io::Error::other(format!("{}: {e}", e.failure_type())))
        })
    }

    #[activity(name = "syncKnowledgeKeep")]
    pub async fn sync_knowledge_keep(
        self: Arc<Self>,
        ctx: ActivityContext,
        workspace_id: String,
        document_id: String,
    ) -> Result<KnowledgeKeepOutcome, ActivityError> {
        let _ = ctx.record_heartbeat(()).await;
        sync_knowledge_keep(
            &self.workspace_runtime,
            self.keep_client.as_deref(),
            &workspace_id,
            &document_id,
            || {},
        )
        .await
        .map_err(|e| {
            ActivityError::from(std::io::Error::other(format!("{}: {e}", e.failure_type())))
        })
    }

    #[activity(name = "forgetKnowledgeKeep")]
    pub async fn forget_knowledge_keep(
        self: Arc<Self>,
        ctx: ActivityContext,
        workspace_id: String,
        documents: Vec<String>,
    ) -> Result<KnowledgeKeepBatchOutcome, ActivityError> {
        let _ = ctx.record_heartbeat(()).await;
        forget_knowledge_keep_batch(
            &self.workspace_runtime,
            self.keep_client.as_deref(),
            &workspace_id,
            &documents,
            || {},
        )
        .await
        .map_err(|e| {
            ActivityError::from(std::io::Error::other(format!("{}: {e}", e.failure_type())))
        })
    }

    #[activity(name = "recordKnowledgeKeepFailure")]
    pub async fn record_knowledge_keep_failure(
        self: Arc<Self>,
        _ctx: ActivityContext,
        workspace_id: String,
        document_id: String,
        error: String,
        kind: KnowledgeKeepFailureKind,
    ) -> Result<KnowledgeKeepFailureKind, ActivityError> {
        record_knowledge_keep_failure(
            &self.workspace_runtime,
            &workspace_id,
            &document_id,
            &error,
            kind,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processKnowledge")]
    pub async fn process_knowledge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        work: KnowledgeWork,
    ) -> Result<(), ActivityError> {
        process_knowledge_work(&self.workspace_runtime, self.object_store.as_deref(), &work)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processDefaultKnowledge")]
    pub async fn process_default_knowledge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        work: ProviderKnowledgeWork,
    ) -> Result<(), ActivityError> {
        process_default_knowledge_work(&self.workspace_runtime, &work)
            .await
            .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processGoogleKnowledge")]
    pub async fn process_google_knowledge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        work: ProviderKnowledgeWork,
    ) -> Result<(), ActivityError> {
        process_provider_knowledge_work(
            &self.workspace_runtime,
            &self.http,
            self.integration_keyring.as_deref(),
            self.slack_keyring.as_deref(),
            "google",
            &work,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processSlackKnowledge")]
    pub async fn process_slack_knowledge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        work: ProviderKnowledgeWork,
    ) -> Result<(), ActivityError> {
        process_provider_knowledge_work(
            &self.workspace_runtime,
            &self.http,
            self.integration_keyring.as_deref(),
            self.slack_keyring.as_deref(),
            "slack",
            &work,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processGitHubKnowledge")]
    pub async fn process_github_knowledge(
        self: Arc<Self>,
        ctx: ActivityContext,
        work: ProviderKnowledgeWork,
    ) -> Result<(), ActivityError> {
        let _ = ctx.record_heartbeat(()).await;
        process_provider_knowledge_work(
            &self.workspace_runtime,
            &self.http,
            self.integration_keyring.as_deref(),
            self.slack_keyring.as_deref(),
            "github",
            &work,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }

    #[activity(name = "processAtlassianKnowledge")]
    pub async fn process_atlassian_knowledge(
        self: Arc<Self>,
        _ctx: ActivityContext,
        work: ProviderKnowledgeWork,
    ) -> Result<(), ActivityError> {
        process_provider_knowledge_work(
            &self.workspace_runtime,
            &self.http,
            self.integration_keyring.as_deref(),
            self.slack_keyring.as_deref(),
            "atlassian",
            &work,
        )
        .await
        .map_err(|e| ActivityError::from(std::io::Error::other(e)))
    }
}
