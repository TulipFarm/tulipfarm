import type { FastifyInstance } from 'fastify';
import { installedResultReadable } from '@tulipfarm/agents/row-work';
import type { Pool } from 'pg';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import { createWorkspaceTableConfirmation } from '@tulipfarm/workspaces/table-confirmation';
import { chatObjectStore } from '@tulipfarm/workspaces/chat-objects';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import { createCodeSessionInTx } from '@tulipfarm/agents/code-session-store';
import { createConversations } from '@tulipfarm/conversations';
import { createAttachments } from '@tulipfarm/conversations/attachments';
import { createConversationErasure } from '@tulipfarm/conversations/erasure';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { createRowAttachments } from '@tulipfarm/agents/row-attachments';
import { pinTurnImageModels, recognitionAvailability } from '@tulipfarm/agents/image-settings';
import type { ModelContinuity } from '@tulipfarm/agents/chat';
import type { ModelFamilyEligibility } from '@tulipfarm/agents/model-policy';
import type { AgentSetupOptions } from '@tulipfarm/agents/setup';
import { chatSkills } from '@tulipfarm/agents/chat-skills';
import { createFollowUps } from '@tulipfarm/agents/follow-ups';
import { createAgentTasks } from '@tulipfarm/agents/tasks';
import { resumeOwnerEndedPlans } from '@tulipfarm/agents/plans';
import { createSystemPackages } from '@tulipfarm/agents/system-packages';
import { createTableApprovalRequests } from '@tulipfarm/tables/conversation-approvals';
import { createWorkflows, workflowCodeStepsEnabled } from '@tulipfarm/workflows';
import { createGitHubSubscriptions } from '@tulipfarm/workflows/github-triggers';
import { createGoogleWorkspaceService } from '@tulipfarm/google-workspace';
import { createGmailHeartbeat } from '@tulipfarm/google-workspace/heartbeat';
import { proactivityMemory } from '@tulipfarm/recommendations/coach';
import { slackMessageSettings } from '@tulipfarm/agents/slack-environment';
import { slackMessages } from '@tulipfarm/slack/messages';
import { calendarBusy, gmailMessages } from '@tulipfarm/google-workspace/messages';
import { createMessages } from '@tulipfarm/messages';
import { skillRuntimeEnabled } from '@tulipfarm/workflow-snippets/skill-protocol';
import type { createTemporalClient } from './temporal.ts';
import { createAgentWork, registerAgentSweeps } from './agent-sweeps.ts';
import { createFilesService } from './files-service.ts';
import { createWorkspaceExports, registerWorkspaceExportSweep } from './workspace-export.ts';
import { createKnowledgeServices, registerKnowledgeSweeps } from './knowledge-services.ts';
import type { KnowledgeAccessRenewal } from '@tulipfarm/knowledge';
import type { defaultKnowledgeStarter } from './knowledge-defaults-dispatch.ts';
import { registerKnowledgeDispatch } from './knowledge-dispatch.ts';
import { registerRecommendationDispatch } from './recommendation-dispatch.ts';
import { registerWorkflowDispatch, workflowWake } from './workflow-dispatch.ts';
import { createWorkflowGmailAccess } from '@tulipfarm/workflows/gmail-trigger-access';
import { registerSkillImportDispatch } from './skill-import-dispatch.ts';
import { createAgentEvals, registerAgentEvalDispatch } from './agent-evals.ts';
import { createInstallationRunner } from './system-package-runner.ts';
import { registerSystemPackageSweep } from './system-package-sweep.ts';
import { registerGoogleHeartbeatDispatch } from './google-heartbeat-dispatch.ts';
import { registerMessageDispatch } from './messages-dispatch.ts';
import { registerTableDispatch } from './table-dispatch.ts';
import { createReplyLearning } from './reply-learning.ts';
import { createReplyDispatch, registerConversationDispatch } from './conversation-dispatch.ts';

export type StorageServiceDependencies = {
  pool: Pool;
  temporal: ReturnType<typeof createTemporalClient>;
  runtime: WorkspaceRuntime;
  agentModel?: ModelContinuity | null | undefined;
  modelFamilyEligibility?: ModelFamilyEligibility | undefined;
  agentSetup?: AgentSetupOptions | undefined;
  defaultKnowledge?: ReturnType<typeof defaultKnowledgeStarter> | undefined;
  renewal?: KnowledgeAccessRenewal | undefined;
};

export type StorageServices = ReturnType<typeof createStorageServices>;

export function createStorageServices(app: FastifyInstance, dependencies: StorageServiceDependencies) {
  const { pool, temporal, runtime, modelFamilyEligibility, defaultKnowledge, renewal } = dependencies;
  for (const key of [
    'WORKSPACE_PROVISIONING_DATABASE_URL',
    'WORKSPACE_MIGRATION_KEY',
    'WORKSPACE_MIGRATION_PREVIOUS_KEYS',
    'WORKSPACE_MIGRATION_REGISTRY_DATABASE_URL',
    'WORKSPACE_AUTHORING_DATABASE_URL',
  ]) {
    if (process.env[key]) throw new Error('API must not receive authoring or maintenance credentials');
  }
  const wake = workflowWake(app, temporal);
  const githubSubscriptions = createGitHubSubscriptions(pool);
  const googleService = createGoogleWorkspaceService({
    runtime,
    keyring: integrationCredentialKeyring(),
    ...(defaultKnowledge ? { defaultKnowledge: defaultKnowledge.hook } : {}),
  });
  const gmailAccess = createWorkflowGmailAccess(runtime, googleService);
  const agentSetup: AgentSetupOptions = {
    ...dependencies.agentSetup,
    workflowWake: wake,
    githubSubscriptions,
    gmailAccess,
  };
  const chatObjects = chatObjectStore();
  app.addHook('onClose', async () => {
    chatObjects?.close();
  });
  const workflows = createWorkflows(runtime, {
    keyring: integrationCredentialKeyring(),
    codeSteps: workflowCodeStepsEnabled(),
    codingSteps: workflowCodeStepsEnabled(),
    agentSteps: true,
    agentResultReadable: createAgentTasks(runtime).resultReadable,
    installedResultReadable,
    wake,
    githubSubscriptions,
    gmailAccess,
  });
  const files = chatObjects ? createFilesService(app.log, { runtime, objects: chatObjects }) : undefined;
  const knowledge = createKnowledgeServices({
    runtime,
    pool,
    googleService,
    recognitionAvailable: recognitionAvailability(runtime),
    ...(renewal ? { renewal } : {}),
    ...(files ? { files } : {}),
    ...(defaultKnowledge ? { defaultKnowledge } : {}),
  });
  const attachments = chatObjects ? createAttachments(runtime, chatObjects, files ? { files } : {}) : undefined;
  const rowAttachments = chatObjects ? createRowAttachments(runtime, commonCompatibility, chatObjects) : undefined;
  const confirmation = createWorkspaceTableConfirmation(runtime);
  app.addHook('onClose', async () => {
    await confirmation.close();
  });
  const systemPackages = createSystemPackages({
    runtime,
    identity: pool,
    objects: chatObjects ?? undefined,
    resolveConfirmationCredential: confirmation.resolveConfirmationCredential,
    modelFamilyEligibility,
    agentSetup,
    workflows: {
      keyring: integrationCredentialKeyring(),
      codeSteps: workflowCodeStepsEnabled(),
      codingSteps: workflowCodeStepsEnabled(),
      agentSteps: true,
    },
    skillRuntimeAvailable: async () => skillRuntimeEnabled(),
  });
  const conversations = createConversations(runtime, chatSkills, {
    pinTurn: (tx, _workspaceId, familyId) => pinTurnImageModels(tx, familyId),
    retryTurn: resumeOwnerEndedPlans,
    learnFromRating: createReplyLearning({
      temporal,
      taskQueue: process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm',
      log: app.log,
    }),
    startCodeSession: async (tx, input) => {
      const session = await createCodeSessionInTx(tx, {
        ownerMembershipId: input.actor.membershipId,
        originConversationId: input.conversationId,
        originTurnId: input.turnId,
        request: input.request,
        start: input.code,
      });
      return { sessionId: session.id };
    },
  });
  return {
    wake,
    githubSubscriptions,
    agentSetup,
    chatObjects,
    workflows,
    files,
    workspaceExports: createWorkspaceExports({ runtime, files, workflows, archives: chatObjects }),
    googleService,
    knowledge,
    attachments,
    rowAttachments,
    confirmation,
    systemPackages,
    runInstallation: createInstallationRunner(app, systemPackages),
    agents: createAgentWork({
      runtime,
      agentModel: dependencies.agentModel,
      modelFamilyEligibility,
      agentSetup,
    }),
    approvalRequests: createTableApprovalRequests(runtime),
    replies: createReplyDispatch({ runtime, temporal }),
    conversations,
    followUps: createFollowUps(runtime),
    gmail: createGmailHeartbeat({ runtime, integrations: googleService }),
    messages: createMessages({
      runtime,
      apps: [
        gmailMessages({ integrations: googleService }),
        slackMessages({
          runtime,
          settings: slackMessageSettings(),
          busy: calendarBusy({ runtime, integrations: googleService }),
        }),
      ],
      memory: proactivityMemory,
    }),
  };
}

export function registerStorageSweeps(
  app: FastifyInstance,
  dependencies: StorageServiceDependencies,
  services: StorageServices,
) {
  const { pool, temporal, runtime } = dependencies;
  registerWorkspaceExportSweep(app, pool, services.workspaceExports);
  registerRecommendationDispatch(app, { pool, runtime, temporal });
  registerWorkflowDispatch(app, { pool, service: services.workflows, temporal });
  if (services.chatObjects)
    registerSkillImportDispatch(app, { runtime, pool, temporal, objects: services.chatObjects });
  registerAgentEvalDispatch(app, { pool, temporal, evals: createAgentEvals(runtime) });
  registerKnowledgeSweeps(app, { pool, temporal }, services.knowledge);
  registerKnowledgeDispatch(app, { pool, service: services.knowledge.service, temporal });
  registerSystemPackageSweep(app, pool, services.systemPackages, services.runInstallation);
  registerAgentSweeps(app, pool, services.agents);
  registerGoogleHeartbeatDispatch(app, { pool, service: services.gmail, temporal });
  registerMessageDispatch(app, { pool, service: services.messages, temporal });
  registerTableDispatch(app, { pool, runtime, temporal, agentWorkflows: services.agentSetup });
  registerConversationDispatch(app, {
    pool,
    runtime,
    temporal,
    attachments: services.attachments,
    rowAttachments: services.rowAttachments,
    erasure: createConversationErasure(runtime, services.chatObjects ?? null),
    replies: services.replies,
    fireFollowUps: workspaceId => services.followUps.due(workspaceId, services.conversations.send),
    expireApprovals: async workspaceId => {
      for (const requestId of await services.approvalRequests.due(workspaceId))
        await services.confirmation.approvals.expire(workspaceId, requestId);
    },
  });
}
