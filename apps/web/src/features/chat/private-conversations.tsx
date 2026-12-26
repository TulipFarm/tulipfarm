import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useRouterState, useSearch } from '@tanstack/react-router';
import { newChatSearch, workspaceChatRoute, workspaceRoute } from '@/router';
import { lazyCard } from '@/components/lazy-card';
import { takeEarlyComposer } from '@/lib/early-composer';
import { publicPackageInstallPrompt } from '@/features/packages/public-catalog';
import { ProjectScopeSelect, useWorkspaceProjects } from '@/features/projects/project-scope';
import { useAutoReview } from '@/features/settings/use-auto-review';
import { fixTaskPrompt, fixWorkflowPrompt } from '@/features/workflows/failure-guidance';
import { ApprovalDockProvider } from './approval-dock';
import { useAssistantName, useBud } from './bud-context';
import { ChatWithCanvas } from './canvas-items';
import { CanvasProvider } from './canvas-state';
import { useChatModels } from './chat-models';
import { ConversationAccess } from './conversation-access';
import { draftConversationApi, type ConversationApi } from './conversation-api';
import { ConversationDetail, type AgentChatConfig, type NewChatPrefill } from './conversation-detail';
import { ChatHeaderContext } from './header-context';
import { PendingQuestionsProvider } from './pending-question';
import { useConversationChanges } from './queries';
import { TableHandoffNotice, useTableHandoff } from './table-handoff';
import { useWorkflowHandoff, WorkflowHandoffNotice } from './workflow-handoff';
import './conversation.css';

export type { AgentChatConfig } from './conversation-detail';
export { replyContinuesBelow } from './conversation-entry';

const PendingGoogleActions = lazyCard(() =>
  import('./pending-google-actions').then(module => module.PendingGoogleActions),
);
const ApprovalPreview = import.meta.env.DEV ? lazy(() => import('./approval-mock')) : null;
const CanvasMockControls = import.meta.env.DEV ? lazy(() => import('./canvas-mock')) : null;
const WorkflowMock = import.meta.env.DEV ? lazy(() => import('@/features/workflows/workflow-mock')) : null;

export function PrivateConversations({ workspaceId }: { workspaceId: string }) {
  const assistantName = useAssistantName();
  const assistant = useBud();
  const chatId = workspaceChatRoute.useParams({ shouldThrow: false })?.chatId;
  if (WorkflowMock && window.location.pathname.startsWith('/workflow-mock/')) {
    return (
      <Suspense fallback={<p role="status">Loading workflow mock...</p>}>
        <WorkflowMock surface="chat" />
      </Suspense>
    );
  }
  if (ApprovalPreview && window.location.pathname.startsWith('/approval-mock/')) {
    return (
      <Suspense fallback={<p role="status">Loading approval mock...</p>}>
        <ApprovalPreview />
      </Suspense>
    );
  }
  if (chatId && assistant?.state?.conversationId === chatId)
    return (
      <section
        aria-label={`Private ${assistantName} conversation`}
        ref={assistant.mainHost}
        className="flex min-h-0 flex-1 flex-col"
      />
    );
  return (
    <ConversationAccess workspaceId={workspaceId}>{api => <ConversationWorkspace api={api} />}</ConversationAccess>
  );
}

export function AgentConversations({
  workspaceId,
  agent,
  chatId,
}: {
  workspaceId: string;
  agent: AgentChatConfig;
  chatId?: string | undefined;
}) {
  return (
    <ConversationAccess workspaceId={workspaceId}>
      {api => <AgentConversationWorkspace api={api} agent={agent} chatId={chatId} />}
    </ConversationAccess>
  );
}

function AgentConversationWorkspace({
  api,
  agent,
  chatId,
}: {
  api: ConversationApi;
  agent: AgentChatConfig;
  chatId?: string | undefined;
}) {
  const { workspace, user } = workspaceRoute.useRouteContext();
  const { workspaceSlug } = workspaceRoute.useParams();
  const models = useChatModels(workspace.id, user);
  const [draftChatId, setDraftChatId] = useState(() => crypto.randomUUID());
  const [createdDraftId, setCreatedDraftId] = useState<string | null>(null);
  const previousChatId = useRef(chatId);
  const changes = useConversationChanges();
  const draftApi = useMemo(
    () =>
      draftConversationApi(
        api,
        draftChatId,
        () => {
          setCreatedDraftId(draftChatId);
          void changes.created(draftChatId);
        },
        null,
        agent.id,
      ),
    [api, changes, draftChatId, agent.id],
  );
  const draft = !chatId;
  const activeChatId = chatId ?? draftChatId;
  const activeApi = chatId && chatId !== draftChatId ? api : draftApi;
  useLayoutEffect(() => {
    if (!chatId && previousChatId.current === draftChatId) setDraftChatId(crypto.randomUUID());
    previousChatId.current = chatId;
  }, [chatId, draftChatId]);
  return (
    <section aria-label={`Chat with ${agent.name}`} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {chatId && (
        <PendingGoogleActions
          key={`google-actions:${chatId}`}
          workspaceId={workspace.id}
          slug={workspaceSlug}
          chatId={chatId}
        />
      )}
      <CanvasProvider key={activeChatId}>
        <ApprovalDockProvider>
          <PendingQuestionsProvider>
            <ChatWithCanvas>
              <ConversationDetail
                api={activeApi}
                chatId={activeChatId}
                headerElement={null}
                models={models}
                draft={draft}
                unsaved={chatId === draftChatId && createdDraftId !== draftChatId}
                agent={agent}
              />
            </ChatWithCanvas>
          </PendingQuestionsProvider>
        </ApprovalDockProvider>
      </CanvasProvider>
    </section>
  );
}

export function BudConversation({
  workspaceId,
  chatId,
  headerElement,
  visible,
  compact,
}: {
  workspaceId: string;
  chatId: string;
  headerElement: HTMLDivElement | null;
  visible: boolean;
  compact: boolean;
}) {
  const { user, workspace } = workspaceRoute.useRouteContext();
  const models = useChatModels(workspaceId, user);
  const navigate = useNavigate();
  const openFullChat = useCallback(() => {
    void navigate({ to: '/$workspaceSlug/chat/$chatId', params: { workspaceSlug: workspace.slug, chatId } });
  }, [navigate, workspace.slug, chatId]);
  const carried = useRouterState({ select: state => state.location.state.firstChat?.prompt });
  const dropCarried = () => {
    void navigate({
      to: '/$workspaceSlug/chat/$chatId',
      params: { workspaceSlug: workspace.slug, chatId },
      replace: true,
      ignoreBlocker: true,
    });
  };
  return (
    <ConversationAccess workspaceId={workspaceId}>
      {api => (
        <CanvasProvider onOpenItem={compact ? openFullChat : undefined}>
          <ApprovalDockProvider>
            <PendingQuestionsProvider>
              <ChatWithCanvas enabled={!compact}>
                <PendingGoogleActions workspaceId={workspaceId} slug={workspace.slug} chatId={chatId} />
                <ConversationDetail
                  api={api}
                  chatId={chatId}
                  headerElement={headerElement}
                  models={models}
                  persistent
                  prefill={visible && carried ? { prompt: carried, typed: true } : null}
                  onPrefillApplied={dropCarried}
                  visible={visible}
                  compact={compact}
                />
              </ChatWithCanvas>
            </PendingQuestionsProvider>
          </ApprovalDockProvider>
        </CanvasProvider>
      )}
    </ConversationAccess>
  );
}

const improveAgentPrompt = (agentId: string, suggestion: string, auto: boolean) =>
  `Help me improve agent ${agentId}. Its earlier tasks suggest this change: "${suggestion.replace(/\s+/g, ' ').trim()}". Read the agent first, then ${auto ? 'make this change' : 'prepare a draft with this change for my review'}. Keep everything else the same.`;
const createTablePrompt = (auto: boolean) =>
  `Help me create a new table. Ask me what kind of rows it holds (for example, customers or bills) and which fields I need, then ${auto ? 'create the table' : 'propose the table for my review'}.`;
const reviewWordedIntents = new Set<string | undefined>([
  'improve-agent',
  'edit-skill',
  'create-table',
  'edit-table',
  'add-rows',
  'add-status',
  'edit-workflow',
]);

function ConversationWorkspace({ api }: { api: ConversationApi }) {
  const { workspace, user } = workspaceRoute.useRouteContext();
  const searchIntent = newChatSearch.parse(Object.fromEntries(new URLSearchParams(window.location.search)));
  const models = useChatModels(
    workspace.id,
    user,
    searchIntent.intent === 'create-agent' ||
      searchIntent.intent === 'create-skill' ||
      searchIntent.intent === 'improve-agent',
  );
  const chatId = workspaceChatRoute.useParams({ shouldThrow: false })?.chatId;
  const { workspaceSlug } = workspaceRoute.useParams();
  const navigate = useNavigate();
  const headerElement = useContext(ChatHeaderContext);
  const project = useSearch({ strict: false, select: search => search.project ?? null });
  const skillIntent = {
    intent: searchIntent.intent,
    id: searchIntent.skillId,
    revision: searchIntent.skillRevision,
    version: searchIntent.skillVersion,
  };
  const intent = skillIntent.intent;
  const review = useAutoReview(workspace.id, reviewWordedIntents.has(intent));
  const tableHandoff = useTableHandoff(
    workspace.id,
    intent === 'edit-table' || intent === 'add-rows' || intent === 'add-status' ? intent : null,
    searchIntent.tableId ?? null,
    review.auto,
  );
  const workflowHandoff = useWorkflowHandoff(
    workspace.id,
    intent === 'edit-workflow',
    searchIntent.workflowId ?? null,
    review.auto,
  );
  const [early, setEarly] = useState(takeEarlyComposer);
  const firstChat = useRouterState({
    select: ({ location }) => (location.pathname === `/${workspaceSlug}` ? location.state.firstChat : undefined),
  });
  const prefill: NewChatPrefill | null =
    review.loading && reviewWordedIntents.has(intent)
      ? null
      : intent === 'install-package' && searchIntent.packageName && searchIntent.packageVersion
        ? {
            prompt: publicPackageInstallPrompt(searchIntent.packageName, searchIntent.packageVersion),
            autoSend: true,
          }
        : intent === 'fix-workflow' && searchIntent.workflowId
          ? {
              prompt: fixWorkflowPrompt({
                workflowId: searchIntent.workflowId,
                runId: searchIntent.runId,
                error: searchIntent.error,
                stepId: searchIntent.stepId,
              }),
              autoSend: true,
            }
          : intent === 'fix-task' && searchIntent.taskId
            ? {
                prompt: fixTaskPrompt(searchIntent.taskId),
                autoSend: true,
              }
            : intent === 'create-agent'
              ? {
                  prompt: '',
                  placeholder: 'Describe the job, for example "Answer questions about my Customers table"',
                  skill: { id: 'agent-authoring', revision: 'latest' },
                }
              : intent === 'create-skill'
                ? {
                    prompt: '',
                    placeholder: 'Describe the task, for example "Write a weekly customer update"',
                    skill: { id: 'workspace-skill-authoring', revision: 'latest' },
                  }
                : intent === 'improve-agent' && searchIntent.agentId && searchIntent.suggestion
                  ? {
                      prompt: improveAgentPrompt(searchIntent.agentId, searchIntent.suggestion, review.auto),
                      skill: { id: 'agent-authoring', revision: 'latest' },
                    }
                  : intent === 'edit-skill' && skillIntent.id && skillIntent.version
                    ? {
                        prompt: `Help me edit skill ${skillIntent.id}, starting from saved version ${skillIntent.version}. Read the skill first, ask what I want to change, and preserve unrelated files. ${review.auto ? 'Then save the changes.' : 'Prepare the changes for my review.'}`,
                      }
                    : intent === 'use-skill' && skillIntent.id && skillIntent.revision
                      ? { prompt: '', skill: { id: skillIntent.id, revision: skillIntent.revision } }
                      : intent === 'create-table'
                        ? { prompt: createTablePrompt(review.auto) }
                        : intent === 'create-workflow'
                          ? {
                              prompt: 'Help me create a workflow',
                              skill: { id: 'workflow-authoring', revision: 'latest' },
                            }
                          : workflowHandoff?.kind === 'ready'
                            ? { prompt: workflowHandoff.prompt, workflow: workflowHandoff.reference }
                            : tableHandoff?.kind === 'ready'
                              ? { prompt: tableHandoff.prompt }
                              : early
                                ? { prompt: early.text, autoSend: early.send, typed: true }
                                : firstChat?.prompt || searchIntent.prompt || searchIntent.mode === 'app'
                                  ? {
                                      prompt: firstChat?.prompt ?? searchIntent.prompt ?? '',
                                      typed: true,
                                      ...(searchIntent.mode ? { mode: searchIntent.mode } : {}),
                                    }
                                  : null;
  const consumePrefill = () => {
    void navigate({
      to: '/$workspaceSlug',
      params: { workspaceSlug },
      search: project ? { project } : {},
      replace: true,
      ignoreBlocker: true,
    });
  };
  const [draftChatId, setDraftChatId] = useState(() => crypto.randomUUID());
  const [createdDraftId, setCreatedDraftId] = useState<string | null>(null);
  const previousChatId = useRef(chatId);
  const changes = useConversationChanges();
  const projects = useWorkspaceProjects(workspace.id);
  const draftApi = useMemo(
    () =>
      draftConversationApi(
        api,
        draftChatId,
        () => {
          setCreatedDraftId(draftChatId);
          void changes.created(draftChatId);
        },
        project,
      ),
    [api, changes, draftChatId, project],
  );
  const draft = !chatId;
  useEffect(() => {
    if (chatId) setEarly(null);
  }, [chatId]);
  const activeChatId = chatId ?? draftChatId;
  const activeApi = chatId && chatId !== draftChatId ? api : draftApi;
  useLayoutEffect(() => {
    if (!chatId && previousChatId.current === draftChatId) setDraftChatId(crypto.randomUUID());
    previousChatId.current = chatId;
  }, [chatId, draftChatId]);
  const scope = (disabled: boolean) => (
    <ProjectScopeSelect
      id="new-chat-project"
      label="Start this chat in"
      badge
      disabled={disabled}
      state={projects.state}
      refresh={projects.refresh}
      value={project}
      onChange={id =>
        void navigate({ to: '/$workspaceSlug', params: { workspaceSlug }, search: id ? { project: id } : {} })
      }
      onNewProject={() =>
        void navigate({ to: '/$workspaceSlug/projects', params: { workspaceSlug }, search: { new: true } })
      }
    />
  );
  return (
    <section aria-label="Personal conversations" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {CanvasMockControls && workspaceSlug === 'canvas-mock' && (
        <Suspense>
          <CanvasMockControls />
        </Suspense>
      )}
      {chatId && (
        <PendingGoogleActions
          key={`google-actions:${chatId}`}
          workspaceId={workspace.id}
          slug={workspaceSlug}
          chatId={chatId}
        />
      )}
      <CanvasProvider key={activeChatId}>
        <ApprovalDockProvider>
          <PendingQuestionsProvider>
            <ChatWithCanvas>
              <ConversationDetail
                api={activeApi}
                chatId={activeChatId}
                headerElement={headerElement}
                models={models}
                draft={draft}
                unsaved={chatId === draftChatId && createdDraftId !== draftChatId}
                draftProjectId={project}
                scope={draft ? scope : undefined}
                prefill={draft ? prefill : null}
                firstChat={draft && !!firstChat && !firstChat.prompt}
                onPrefillApplied={early ? () => setEarly(null) : consumePrefill}
                notice={
                  draft && tableHandoff ? (
                    <TableHandoffNotice handoff={tableHandoff} workspaceSlug={workspaceSlug} />
                  ) : draft && workflowHandoff ? (
                    <WorkflowHandoffNotice handoff={workflowHandoff} />
                  ) : null
                }
              />
            </ChatWithCanvas>
          </PendingQuestionsProvider>
        </ApprovalDockProvider>
      </CanvasProvider>
    </section>
  );
}
