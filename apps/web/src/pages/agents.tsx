import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { workspaceRoute, agentChatRoute, agentDetailRoute, agentEditRoute, newAgentRoute } from '@/router';
import { Button, jumpTo } from '@tulipfarm/sprout/button';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { AgentsSample, StatePanel } from '@tulipfarm/sprout/state-panel';
import {
  DataList,
  DataListActions,
  DataListCell,
  DataListLink,
  DataListRow,
  DataListSecondary,
} from '@/components/data-list';
import { AddIcon, ArchiveUpIcon, ChatIcon, SettingsIcon, UsersIcon } from '@tulipfarm/icons';
import { Alert, AlertDescription, AlertTitle } from '@tulipfarm/sprout/alert';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { agentApi, type AgentContext, type AgentDetail } from '@/features/agents/api';
import { AgentRead } from '@/features/agents/feedback';
import { KeepsEditsContext, samePage, WriteFeedback } from '@/features/tables/feedback';
import { ToggleGroup, ToggleGroupItem } from '@tulipfarm/sprout/toggle-group';
import { AgentEditor } from '@/features/agents/editor';
import { AgentPolicy } from '@/features/agents/policy';
import { RepositoryAccess } from '@/features/agents/repository-access';
import { AgentTriggerWorkflows } from '@/features/agents/agent-workflows';
import { useAgentSetupDraft } from '@/features/agents/setup-draft';
import { AgentTriggersBar } from '@/features/agents/agent-triggers-bar';
import { AgentEvals } from '@/features/agents/evals';
import { AgentLessons } from '@/features/agents/lessons';
import { AssignmentLimitsSettings } from '@/features/tables/assignment-limits';
import { useOwnMembership } from '@/features/governance/queries';
import { AgentChat } from '@/features/agents/chat';
import { TaskStart } from '@/features/tasks/composer';
import { AgentConversations } from '@/features/chat/private-conversations';
import { ConversationAccess } from '@/features/chat/conversation-access';
import { useConversationList } from '@/features/chat/queries';
import type { ConversationApi } from '@/features/chat/conversation-api';
import { AgentArchive, AgentDelete } from '@/features/agents/delete';
import { AgentActivations } from '@/features/agents/activations';
import {
  agentKeys,
  useAgentApi,
  useAgents,
  useAgentDetail,
  useAgentPage,
  useAgentPolicy,
} from '@/features/agents/queries';
import { Disclosure } from '@/components/disclosure';
import { AgentSlackChannel } from '@/features/agents/slack-channel';
import { useCatalogNavigation } from '@/lib/use-catalog-navigation';
import { AgentSetup } from '@/features/agents/readiness';
import {
  agentEditTabs,
  agentStatus,
  canEditAgent,
  visibleEditTabs,
  type AgentEditTab,
  type ExecutionCheck,
} from '@/features/agents/setup';
import { normalizeEditTab } from '@/features/agents/tab-values';
import { Badge } from '@tulipfarm/sprout/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@tulipfarm/sprout/tabs';
import { AgentBuilder } from '@/features/agents/builder';
import { continueChatDraft, useBuilderInitial } from '@/features/agents/builder-initial';
import { failedWrite, type WriteState } from '@/features/tables/request-state';
import { useFeatureRead } from '@/lib/query';
import { useAutoReview } from '@/features/settings/use-auto-review';

export function AgentsPage() {
  const { workspace, user } = workspaceRoute.useRouteContext();
  const api = useAgentApi(workspace.id);
  const pages = useCatalogNavigation(`${user.id}/${workspace.id}/agents`);
  const { after, search, setSearch } = pages;
  const [shelf, setShelf] = useState<'current' | 'archived'>('current');
  const archived = shelf === 'archived';
  const read = useAgents(api, after, search, archived);
  const canCreate = read.state.kind === 'ready';
  const [restores, setRestores] = useState<ReadonlyMap<string, WriteState<string>>>(new Map());
  const setRestore = (id: string, state: WriteState<string>) => setRestores(current => new Map(current).set(id, state));
  async function restore(id: string) {
    if (restores.get(id)?.kind === 'sending') return;
    setRestore(id, { kind: 'sending', input: id });
    try {
      await api.restore(id);
      setRestore(id, { kind: 'accepted' });
    } catch (error) {
      setRestore(id, failedWrite(id, error));
    }
  }
  return (
    <PageContent>
      <PageHeader title="Agents" description="AI assistants with their own instructions, tools, and triggers." />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SearchField
          id="agent-search"
          label="Find agents"
          placeholder="Search agents"
          maxLength={120}
          value={search}
          onChange={setSearch}
        />
        <ToggleGroup
          aria-label="Agent filter"
          variant="outline"
          spacing={0}
          value={[shelf]}
          onValueChange={value => {
            const next = value[0];
            if ((next === 'current' || next === 'archived') && next !== shelf) {
              setSearch('');
              setShelf(next);
            }
          }}
        >
          <ToggleGroupItem value="current">Current</ToggleGroupItem>
          <ToggleGroupItem value="archived">Archived</ToggleGroupItem>
        </ToggleGroup>
        {canCreate && (
          <div className="flex shrink-0 gap-2">
            <Button
              variant="outline"
              nativeButton={false}
              render={
                <Link
                  to="/$workspaceSlug"
                  params={{ workspaceSlug: workspace.slug }}
                  search={{ intent: 'create-agent' }}
                />
              }
            >
              Build in chat
            </Button>
            <Button
              nativeButton={false}
              render={<Link to="/$workspaceSlug/agents/new" params={{ workspaceSlug: workspace.slug }} />}
            >
              <AddIcon size="md" aria-hidden="true" />
              New agent
            </Button>
          </div>
        )}
      </div>
      <AgentRead state={read.state} refresh={read.refresh}>
        {({ page }) => (
          <div className="space-y-4">
            {search && page.agents.length > 0 && page.count !== undefined && (
              <p className="text-sm text-muted-foreground">{page.count} matching agents</p>
            )}
            {!page.agents.length ? (
              archived && !search ? (
                <StatePanel
                  kind="empty"
                  icon={UsersIcon}
                  title="No archived agents"
                  description="Agents you archive appear here, ready to restore."
                />
              ) : search ? (
                <StatePanel
                  kind="empty"
                  icon={UsersIcon}
                  title="No matching agents"
                  description="Try a different name or clear your search."
                >
                  <Button variant="outline" onClick={() => setSearch('')}>
                    Clear search
                  </Button>
                </StatePanel>
              ) : (
                <StatePanel
                  kind="empty"
                  icon={UsersIcon}
                  title="No agents yet"
                  description="Describe the agent's job in chat, or configure it manually above. Review its tools and access before activation."
                  sample={<AgentsSample />}
                />
              )
            ) : archived ? (
              <DataList aria-label="Archived agents" columns="two" headings={['Name', 'Actions']}>
                {page.agents.map(agent => (
                  <ArchivedAgentRow
                    key={agent.id}
                    id={agent.id}
                    name={agent.name}
                    state={restores.get(agent.id) ?? { kind: 'idle' }}
                    restore={() => void restore(agent.id)}
                    refresh={read.refresh}
                  />
                ))}
              </DataList>
            ) : (
              <DataList aria-label="Agents" columns="three" headings={['Name', 'Instructions', 'Status']}>
                {page.agents.map(agent => (
                  <DataListRow key={agent.id}>
                    <DataListCell>
                      <MonsterAvatar agentId={agent.id} size={32} />
                      <DataListLink
                        render={
                          <Link
                            to="/$workspaceSlug/agents/$agentId"
                            params={{ workspaceSlug: workspace.slug, agentId: agent.id }}
                          />
                        }
                      >
                        {agent.name}
                      </DataListLink>
                    </DataListCell>
                    {agent.summary ? (
                      <SummaryCells
                        instructions={agent.summary.instructions}
                        active={agent.summary.active}
                        canInvoke={agent.summary.canInvoke}
                      />
                    ) : (
                      <AgentSummary api={api} id={agent.id} failed={agent.summary === null} />
                    )}
                  </DataListRow>
                ))}
              </DataList>
            )}
            {(after || page.nextCursor) && (
              <nav aria-label="Agent pages" className="flex flex-wrap items-center gap-2 pb-24">
                <Button
                  variant="outline"
                  disabled={!after || read.state.kind !== 'ready' || read.state.refreshing}
                  onClick={pages.first}
                >
                  First page
                </Button>
                <Button
                  variant="outline"
                  disabled={!after || read.state.kind !== 'ready' || read.state.refreshing}
                  onClick={pages.previous}
                >
                  Previous page
                </Button>
                <span className="text-sm text-muted-foreground">Page {pages.page}</span>
                <Button
                  variant="outline"
                  disabled={!page.nextCursor || read.state.kind !== 'ready' || read.state.refreshing}
                  onClick={() => {
                    if (page.nextCursor) pages.next(page.nextCursor);
                  }}
                >
                  Next page
                </Button>
              </nav>
            )}
          </div>
        )}
      </AgentRead>
    </PageContent>
  );
}

function ArchivedAgentRow({
  id,
  name,
  state,
  restore,
  refresh,
}: {
  id: string;
  name: string;
  state: WriteState<string>;
  restore: () => void;
  refresh: () => Promise<void>;
}) {
  return (
    <DataListRow>
      <DataListCell>
        <MonsterAvatar agentId={id} size={32} />
        {name}
      </DataListCell>
      <DataListActions>
        <Button
          size="sm"
          variant="outline"
          pendingLabel="Restoring agent…"
          onClick={restore}
          state={
            state.kind === 'sending'
              ? { kind: 'busy' }
              : state.kind === 'uncertain'
                ? { kind: 'blocked', reason: 'Check whether the agent was restored before trying again.' }
                : { kind: 'ready' }
          }
        >
          <ArchiveUpIcon size="md" aria-hidden="true" />
          Restore
        </Button>
        <WriteFeedback state={state} checkStatus={() => void refresh()} retry={restore} />
      </DataListActions>
    </DataListRow>
  );
}

function AgentSummary({ api, id, failed }: { api: ReturnType<typeof agentApi>; id: string; failed: boolean }) {
  const [retry, setRetry] = useState(false);
  const enabled = !failed || retry;
  const read = useAgentDetail(api, id, enabled);
  if (enabled && read.state.kind === 'loading')
    return (
      <>
        <DataListSecondary>Loading purpose and activation…</DataListSecondary>
        <DataListCell />
      </>
    );
  if (!enabled || read.state.kind !== 'ready')
    return (
      <>
        <DataListCell />
        <DataListActions>
          <Button size="sm" variant="ghost" onClick={() => (enabled ? void read.refresh() : setRetry(true))}>
            Retry agent summary
          </Button>
        </DataListActions>
      </>
    );
  const { definition, activations, capabilities } = read.state.data;
  return (
    <SummaryCells
      instructions={definition.instructions}
      active={activations.length > 0}
      canInvoke={capabilities.includes('invoke')}
    />
  );
}

function SummaryCells({
  instructions,
  active,
  canInvoke,
}: {
  instructions: string;
  active: boolean;
  canInvoke: boolean;
}) {
  return (
    <>
      <DataListSecondary>{instructions}</DataListSecondary>
      <DataListCell>
        {!active ? (
          <Badge variant="secondary">Draft</Badge>
        ) : !canInvoke ? (
          <Badge variant="outline">Run access required</Badge>
        ) : (
          <Badge variant="success">Active</Badge>
        )}
      </DataListCell>
    </>
  );
}

export function NewAgentPage() {
  const search = newAgentRoute.useSearch();
  const [freshId] = useState(() => crypto.randomUUID());
  const id = search.setupAgentId ?? freshId;
  return (
    <NewAgentBuilder
      key={id}
      id={id}
      resume={!!search.setupAgentId}
      chatId={search.chatId}
      draftId={search.draftId}
      step={search.step}
    />
  );
}
function NewAgentBuilder({
  id,
  resume,
  chatId,
  draftId,
  step,
}: {
  id: string;
  resume: boolean;
  chatId?: string | undefined;
  draftId?: string | undefined;
  step?: 'skills' | 'access' | undefined;
}) {
  const { workspace, membershipId } = workspaceRoute.useRouteContext();
  const [resuming] = useState(resume);
  const [handoff] = useState(chatId && draftId ? { chatId, draftId } : null);
  const api = useAgentApi(workspace.id);
  const navigate = useNavigate();
  const read = useAgentPage(api, id, true);
  const initial = useBuilderInitial(api, workspace.id, id, resuming, handoff);
  const [context, setContext] = useState<AgentContext | null>(null);
  if (read.state.kind === 'ready' && context !== read.state.data.context) setContext(read.state.data.context);
  const loadingDraft = resuming || !!handoff;
  const builder = context && membershipId && (!loadingDraft || initial.state.kind === 'ready') && (
    <AgentBuilder
      api={api}
      workspaceId={workspace.id}
      slug={workspace.slug}
      id={id}
      membershipId={membershipId}
      context={context}
      initialStep={step}
      initial={loadingDraft && initial.state.kind === 'ready' ? initial.state.data : undefined}
      concealed={read.state.kind !== 'ready' || (loadingDraft && initial.state.kind !== 'ready')}
      refresh={read.refresh}
      onPersisted={() => {
        if (handoff) void continueChatDraft(workspace.id, handoff).catch(() => {});
        void navigate({
          to: '/$workspaceSlug/agents/new',
          params: { workspaceSlug: workspace.slug },
          search: { setupAgentId: id },
          replace: true,
          ignoreBlocker: true,
        });
      }}
    />
  );
  return (
    <KeepsEditsContext value={samePage}>
      <PageContent>
        <PageHeader
          title={resuming ? 'Continue agent setup' : 'New agent'}
          description="Name your agent, write its instructions, and optionally add triggers."
          back={{
            label: 'Back to agents',
            link: <Link to="/$workspaceSlug/agents" params={{ workspaceSlug: workspace.slug }} />,
          }}
          actions={
            <Button
              variant="outline"
              nativeButton={false}
              render={
                <Link
                  to="/$workspaceSlug"
                  params={{ workspaceSlug: workspace.slug }}
                  search={{ intent: 'create-agent' }}
                />
              }
            >
              Create in chat
            </Button>
          }
        />
        {import.meta.env.DEV && workspace.slug === 'agent-builder-mock' && (
          <p role="note" className="rounded-lg border bg-muted p-3 text-sm">
            Local design demo. Models, prices, channels, and replies are illustrative. No live model calls, Slack
            messages, or workflow runs.
          </p>
        )}
        <AgentRead state={read.state} refresh={read.refresh}>
          {() => null}
        </AgentRead>
        {loadingDraft && (
          <AgentRead state={initial.state} refresh={initial.refresh}>
            {() => null}
          </AgentRead>
        )}
        {!membershipId && (
          <StatePanel
            kind="unavailable"
            title="Workspace membership unavailable"
            description="Refresh this page to check your current membership before creating an agent."
          />
        )}
        {builder}
      </PageContent>
    </KeepsEditsContext>
  );
}
export function AgentDetailPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  const detailParams = agentDetailRoute.useParams({ shouldThrow: false });
  const chatParams = agentChatRoute.useParams({ shouldThrow: false });
  const agentId = chatParams?.agentId ?? detailParams?.agentId ?? '';
  const chatId = chatParams?.chatId;
  const legacyTab = agentDetailRoute.useSearch({ shouldThrow: false })?.tab;
  const navigate = useNavigate();

  useEffect(() => {
    if (chatId || !legacyTab || legacyTab === 'overview') return;
    const mapped = normalizeEditTab(legacyTab);
    void navigate({
      to: '/$workspaceSlug/agents/$agentId/edit',
      params: { workspaceSlug: workspace.slug, agentId },
      search: { tab: mapped.tab, sub: mapped.sub },
      replace: true,
    });
  }, [chatId, legacyTab, navigate, workspace.slug, agentId]);

  return (
    <AgentChatHome
      key={`${workspace.id}/${agentId}`}
      workspaceId={workspace.id}
      slug={workspace.slug}
      id={agentId}
      chatId={chatId}
    />
  );
}

export function AgentEditPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  const { agentId } = agentEditRoute.useParams();
  const rawTab = agentEditRoute.useSearch({ select: search => search.tab });
  const rawSub = agentEditRoute.useSearch({ select: search => search.sub });
  const normalized = normalizeEditTab(rawTab);
  const tab = normalized.tab;
  const sub = rawSub ?? normalized.sub;
  const navigate = useNavigate();
  const showTab = useCallback(
    (next: AgentEditTab, nextSub?: 'evals' | 'lessons') =>
      navigate({
        to: '/$workspaceSlug/agents/$agentId/edit',
        params: { workspaceSlug: workspace.slug, agentId },
        search: {
          tab: next === 'instructions' ? undefined : next,
          sub: next === 'evals' && nextSub === 'lessons' ? 'lessons' : undefined,
        },
        replace: true,
        resetScroll: false,
      }),
    [navigate, workspace.slug, agentId],
  );
  return (
    <AgentEditWorkspace
      key={`${workspace.id}/${agentId}`}
      workspaceId={workspace.id}
      slug={workspace.slug}
      id={agentId}
      tab={tab}
      sub={sub}
      onTab={showTab}
    />
  );
}

const statusVariant = { draft: 'secondary', active: 'success', earlier: 'warning', off: 'warning' } as const;

function AgentChatHome({
  workspaceId,
  slug,
  id,
  chatId,
}: {
  workspaceId: string;
  slug: string;
  id: string;
  chatId?: string | undefined;
}) {
  const api = useAgentApi(workspaceId);
  const navigate = useNavigate();
  const read = useFeatureRead({
    key: [...agentKeys.detail(id), 'home'],
    load: signal => api.home(id, signal),
  });
  const ready = read.state.kind === 'ready';
  const home = read.state.kind === 'ready' ? read.state.data : null;
  const detail = home && !('archived' in home) ? home : null;
  const can = (capability: string) => !!detail?.capabilities.includes(capability);
  const editable = !!detail && canEditAgent(detail.capabilities);
  const policy = useAgentPolicy(api, id, ready && can('manage'));
  const execution: ExecutionCheck = !can('manage')
    ? 'hidden'
    : policy.state.kind === 'ready'
      ? policy.state.data.enabled
        ? 'on'
        : 'off'
      : policy.state.kind === 'loading'
        ? 'checking'
        : 'error';
  const status = detail && ready ? agentStatus(detail, execution) : null;
  const runnable = ready && can('invoke') && detail !== null && detail.activations.length > 0 && execution !== 'off';

  const openEditSection = (nextTab: AgentEditTab, target: string) => {
    void navigate({
      to: '/$workspaceSlug/agents/$agentId/edit',
      params: { workspaceSlug: slug, agentId: id },
      search: { tab: nextTab === 'instructions' ? undefined : nextTab },
      hash: target,
    });
  };

  const instructions = detail?.definition.instructions.trim() ?? '';
  const blockedNotice =
    !ready || !detail
      ? null
      : !can('invoke')
        ? {
            title: "You don't have run access yet",
            description: 'Ask an agent manager to grant you run access before chatting with this agent.',
            action: editable ? { label: 'Manage access', tab: 'access' as const, target: 'agent-access' } : undefined,
          }
        : status?.kind === 'draft'
          ? {
              title: 'Finish setup before chatting',
              description: 'Save and activate instructions so this agent is ready to run.',
              action: editable
                ? { label: 'Finish setup', tab: 'execution' as const, target: 'agent-activations' }
                : undefined,
            }
          : status?.kind === 'off'
            ? {
                title: 'Execution is turned off',
                description: 'Turn execution on before starting a new conversation with this agent.',
                action: editable
                  ? { label: 'Turn on execution', tab: 'execution' as const, target: 'agent-enable-execution' }
                  : undefined,
              }
            : null;

  const blockedAlert = blockedNotice ? (
    <Alert>
      <AlertTitle>{blockedNotice.title}</AlertTitle>
      <AlertDescription>{blockedNotice.description}</AlertDescription>
      {blockedNotice.action && (
        <div className="mt-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => openEditSection(blockedNotice.action!.tab, blockedNotice.action!.target)}
          >
            {blockedNotice.action.label}
          </Button>
        </div>
      )}
    </Alert>
  ) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <PageHeader
        back={{
          label: 'Back to agents',
          link: <Link to="/$workspaceSlug/agents" params={{ workspaceSlug: slug }} />,
        }}
        title={home?.name ?? 'Agent'}
        description={home && 'archived' in home ? 'Archived' : undefined}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {ready && detail && can('invoke') && (
              <AgentRecentChatsMenu workspaceId={workspaceId} slug={slug} agentId={detail.id} activeChatId={chatId} />
            )}
            {ready && editable && (
              <Button
                variant="outline"
                size="sm"
                nativeButton={false}
                render={
                  <Link to="/$workspaceSlug/agents/$agentId/edit" params={{ workspaceSlug: slug, agentId: id }} />
                }
              >
                <SettingsIcon size="md" aria-hidden="true" />
                Edit agent
              </Button>
            )}
          </div>
        }
      />
      {ready && detail && (
        <AgentTriggersBar agentId={detail.id} workspaceId={workspaceId} slug={slug} canEdit={editable} />
      )}
      {!ready && (
        <div className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-6">
          <AgentRead state={read.state} refresh={read.refresh}>
            {() => null}
          </AgentRead>
        </div>
      )}
      {ready && detail && (
        <OngoingAgentConversation
          workspaceId={workspaceId}
          chatId={chatId}
          agent={{
            id: detail.id,
            name: detail.name,
            instructions,
            canChat: runnable,
            blockedNotice: blockedAlert,
          }}
        />
      )}
    </div>
  );
}

function OngoingAgentConversation({
  workspaceId,
  agent,
  chatId,
}: {
  workspaceId: string;
  agent: {
    id: string;
    name: string;
    instructions: string;
    canChat: boolean;
    blockedNotice: ReactNode;
  };
  chatId?: string | undefined;
}) {
  return (
    <ConversationAccess workspaceId={workspaceId}>
      {api => <OngoingAgentConversationResolver workspaceId={workspaceId} api={api} agent={agent} chatId={chatId} />}
    </ConversationAccess>
  );
}

function OngoingAgentConversationResolver({
  workspaceId,
  api,
  agent,
  chatId,
}: {
  workspaceId: string;
  api: ConversationApi;
  agent: {
    id: string;
    name: string;
    instructions: string;
    canChat: boolean;
    blockedNotice: ReactNode;
  };
  chatId?: string | undefined;
}) {
  const list = useConversationList(api, false, '', 1, null, agent.id, 'scoped', agent.canChat && !chatId);
  if (!chatId && agent.canChat && list.state.kind === 'loading') {
    return (
      <div
        className="flex min-h-0 flex-1 items-center justify-center p-8"
        role="status"
        aria-label="Loading conversation"
      >
        <p className="text-sm text-muted-foreground">Opening ongoing conversation…</p>
      </div>
    );
  }
  const resolvedChatId = chatId ?? (list.state.kind === 'ready' ? list.state.data.chats[0]?.id : undefined);
  return <AgentConversations workspaceId={workspaceId} agent={agent} chatId={resolvedChatId} />;
}

function AgentRecentChatsMenu({
  workspaceId,
  slug,
  agentId,
  activeChatId,
}: {
  workspaceId: string;
  slug: string;
  agentId: string;
  activeChatId?: string | undefined;
}) {
  return (
    <ConversationAccess workspaceId={workspaceId}>
      {api => <AgentRecentChatsDropdown api={api} slug={slug} agentId={agentId} activeChatId={activeChatId} />}
    </ConversationAccess>
  );
}

function AgentRecentChatsDropdown({
  api,
  slug,
  agentId,
  activeChatId,
}: {
  api: ConversationApi;
  slug: string;
  agentId: string;
  activeChatId?: string | undefined;
}) {
  const list = useConversationList(api, false, '', 1, null, agentId);
  if (list.state.kind !== 'ready') return null;
  const chats = list.state.data.chats.slice(0, 8);
  if (!chats.length) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="sm">
            <ChatIcon size="md" aria-hidden="true" />
            Recent chats
          </Button>
        }
      />
      <DropdownMenuContent align="end" size="menu">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Recent chats</DropdownMenuLabel>
          {chats.map(chat => (
            <DropdownMenuItem
              key={chat.id}
              render={
                <Link
                  to="/$workspaceSlug/agents/$agentId/chats/$chatId"
                  params={{ workspaceSlug: slug, agentId, chatId: chat.id }}
                />
              }
            >
              <span className={chat.id === activeChatId ? 'truncate font-medium' : 'truncate'}>{chat.title}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AgentEditWorkspace({
  workspaceId,
  slug,
  id,
  tab,
  sub,
  onTab,
}: {
  workspaceId: string;
  slug: string;
  id: string;
  tab: AgentEditTab;
  sub?: 'evals' | 'lessons' | undefined;
  onTab: (next: AgentEditTab, nextSub?: 'evals' | 'lessons') => Promise<void>;
}) {
  const api = useAgentApi(workspaceId);
  const { auto } = useAutoReview(workspaceId);
  const [snapshot, setSnapshot] = useState<{ context: AgentContext; detail: AgentDetail | null } | null>(null);
  const [removed, setRemoved] = useState<'archived' | 'deleted' | null>(null);
  const deleted = removed !== null;
  const read = useAgentPage(api, id, false);
  if (
    read.state.kind === 'ready' &&
    (snapshot?.context !== read.state.data.context || snapshot?.detail !== read.state.data.detail)
  )
    setSnapshot(read.state.data);
  const refresh = read.refresh;
  const ready = read.state.kind === 'ready';
  const detail = snapshot?.detail ?? null;
  const can = (capability: string) => !!detail?.capabilities.includes(capability);
  const tabs = detail ? visibleEditTabs(detail.capabilities) : [];
  const editable = tabs.length > 0;
  const concealed = !ready || (!!detail && !can('edit'));
  const membership = useOwnMembership(workspaceId);
  const admin = membership.state.kind === 'ready' && membership.state.data.role === 'admin';
  const [suggestedModel, setSuggestedModel] = useState<{ id: string; at: number } | null>(null);
  const active = tabs.some(item => item.value === tab) ? tab : (tabs[0]?.value ?? 'instructions');
  const evalsSub: 'evals' | 'lessons' =
    sub === 'lessons' && can('edit') ? 'lessons' : can('invoke') ? 'evals' : 'lessons';

  const open = (next: AgentEditTab, target: string) => {
    void onTab(next).then(() =>
      requestAnimationFrame(() => {
        if (document.getElementById(target)) jumpTo(target);
      }),
    );
  };

  const policy = useAgentPolicy(api, id, ready && can('manage'));
  const policyLoaded = policy.state.kind === 'ready';
  useEffect(() => {
    if (!ready || !window.location.hash) return;
    const target = window.location.hash.slice(1);
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      if (document.getElementById(target)) jumpTo(target);
    });
    return () => cancelAnimationFrame(frame);
  }, [ready, active, policyLoaded]);

  const execution: ExecutionCheck = !can('manage')
    ? 'hidden'
    : policy.state.kind === 'ready'
      ? policy.state.data.enabled
        ? 'on'
        : 'off'
      : policy.state.kind === 'loading'
        ? 'checking'
        : 'error';
  const status = detail && ready && !deleted ? agentStatus(detail, execution) : null;

  const advancedTabRequested = tab !== 'instructions' && tab !== 'triggers';
  const [advancedOpen, setAdvancedOpen] = useState(advancedTabRequested);
  useEffect(() => {
    if (advancedTabRequested) setAdvancedOpen(true);
  }, [advancedTabRequested]);
  const panel = (value: AgentEditTab, children: ReactNode) => {
    const meta = agentEditTabs.find(item => item.value === value);
    const heading = value === 'instructions' ? 'Model, skills & tools' : value === 'triggers' ? 'Slack' : meta?.label;
    return (
      <TabsContent key={value} value={value} keepMounted>
        <div className="grid max-w-3xl gap-6">
          {heading && (
            <div className="grid gap-1 border-b pb-4">
              <h2 className="text-base font-medium text-foreground">{heading}</h2>
              {meta && <p className="text-sm text-muted-foreground">{meta.description}</p>}
            </div>
          )}
          {children}
        </div>
      </TabsContent>
    );
  };

  return (
    <KeepsEditsContext value={samePage}>
      <PageContent>
        <PageHeader
          back={{
            label: detail ? `Back to ${detail.name}` : 'Back to agent',
            link: <Link to="/$workspaceSlug/agents/$agentId" params={{ workspaceSlug: slug, agentId: id }} />,
          }}
          title={ready && detail ? `Edit ${detail.name}` : 'Edit agent'}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              {status && <Badge variant={statusVariant[status.kind]}>{status.label}</Badge>}
              {ready && detail && !deleted && can('invoke') && (
                <Button
                  variant="outline"
                  nativeButton={false}
                  render={<Link to="/$workspaceSlug/agents/$agentId" params={{ workspaceSlug: slug, agentId: id }} />}
                >
                  Open chat
                </Button>
              )}
            </div>
          }
        />
        {removed === 'archived' ? (
          <StatePanel
            kind="success"
            title="Agent archived"
            description="The agent is paused and its triggers are archived. Restore it anytime from Archived on the Agents page."
          />
        ) : deleted ? (
          <StatePanel
            kind="success"
            title="Agent deleted"
            description="This agent and its triggers have been removed."
          />
        ) : (
          <>
            <AgentRead state={read.state} refresh={read.refresh}>
              {() => null}
            </AgentRead>
            {ready && detail && !editable && (
              <StatePanel
                kind="unavailable"
                title="You cannot edit this agent"
                description="Ask an agent manager or editor to make changes, or return to the agent page to chat with it."
              >
                <Button
                  variant="outline"
                  nativeButton={false}
                  render={<Link to="/$workspaceSlug/agents/$agentId" params={{ workspaceSlug: slug, agentId: id }} />}
                >
                  Back to agent
                </Button>
              </StatePanel>
            )}
            {snapshot && detail && editable && (
              <div hidden={!ready} className="grid w-full min-w-0 gap-8">
                <div className="grid min-w-0 items-start gap-6 lg:flex">
                  {can('edit') && (
                    <div className="min-w-0 flex-1">
                      <AgentEditor
                        api={api}
                        workspaceId={workspaceId}
                        slug={slug}
                        id={id}
                        context={snapshot.context}
                        detail={detail}
                        concealed={concealed}
                        refresh={refresh}
                        suggestedModel={suggestedModel}
                        section="basics"
                      />
                    </div>
                  )}
                  <aside className="min-w-0 shrink-0 lg:sticky lg:top-6 lg:w-96 xl:w-1/3 xl:max-w-lg">
                    <AgentTriggerWorkflows
                      agentId={id}
                      workspaceId={workspaceId}
                      slug={slug}
                      context={snapshot.context}
                      detail={detail}
                      canEdit={can('edit') && can('manage')}
                    />
                  </aside>
                </div>
                <Disclosure title="Advanced settings" defaultOpen={advancedOpen} key={advancedOpen ? 'open' : 'closed'}>
                  <Tabs
                    value={active}
                    onValueChange={value => {
                      const next = tabs.find(item => item.value === value);
                      if (next) void onTab(next.value);
                    }}
                  >
                    <div className="grid gap-6">
                      <div className="max-w-full overflow-x-auto pb-1">
                        <TabsList variant="line" aria-label="Advanced agent settings">
                          {tabs.map(item => (
                            <TabsTrigger key={item.value} value={item.value}>
                              {item.value === 'instructions'
                                ? 'Model & tools'
                                : item.value === 'triggers'
                                  ? 'Slack'
                                  : item.label}
                            </TabsTrigger>
                          ))}
                        </TabsList>
                      </div>
                      <div className="min-w-0">
                        {can('manage') ? (
                          <AgentPolicy
                            api={api}
                            id={id}
                            workspaceId={workspaceId}
                            slug={slug}
                            teams={snapshot.context.teams}
                            inactiveRevision={detail.activations.length ? null : detail.definitionRevision}
                            concealed={!ready}
                            refresh={refresh}
                          >
                            {parts => (
                              <>
                                {parts.notice}
                                {panel('access', parts.access)}
                                {panel(
                                  'execution',
                                  <div className="grid gap-6">
                                    {can('edit') && status?.kind !== 'active' && (
                                      <ContinueAgentSetup api={api} id={id} slug={slug} />
                                    )}
                                    {ready && (
                                      <AgentSetup
                                        detail={detail}
                                        execution={execution}
                                        workspaceId={workspaceId}
                                        slug={slug}
                                        hideWhenReady
                                        open={open}
                                      />
                                    )}
                                    {parts.execution}
                                    {ready &&
                                      detail.definition.tools.includes('coding.run') &&
                                      (status?.kind === 'active' && execution === 'on' ? (
                                        <RepositoryAccess
                                          key={`${workspaceId}:${id}:${detail.definitionRevision}`}
                                          target={{
                                            workspaceId,
                                            agentId: id,
                                            revision: detail.definitionRevision,
                                            client: api.repositoryGrants,
                                          }}
                                        />
                                      ) : (
                                        <p className="text-sm">
                                          Enable execution and activate this revision to manage repository grants.
                                        </p>
                                      ))}
                                    <AgentActivations
                                      api={api}
                                      detail={detail}
                                      workspaceId={workspaceId}
                                      concealed={!ready}
                                      refresh={refresh}
                                    />
                                  </div>,
                                )}
                                {panel(
                                  'triggers',
                                  <div className="grid gap-4">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <div className="grid gap-1">
                                        <h3
                                          id="agent-slack-section-title"
                                          className="text-sm font-medium text-foreground"
                                        >
                                          Slack
                                        </h3>
                                        <p className="text-sm text-muted-foreground">
                                          {detail.definition.responseRule === 'every-message'
                                            ? 'Responds to every new message in attached channels.'
                                            : 'Responds when mentioned in attached channels.'}
                                        </p>
                                      </div>
                                      {can('edit') && (
                                        <Button
                                          variant="outline"
                                          size="sm"
                                          onClick={() => open('instructions', 'agent-slack-response')}
                                        >
                                          Change response rule
                                        </Button>
                                      )}
                                    </div>
                                    {ready && can('invoke') && (
                                      <AgentSlackChannel workspaceId={workspaceId} agentId={id} />
                                    )}
                                    {parts.slack}
                                  </div>,
                                )}
                              </>
                            )}
                          </AgentPolicy>
                        ) : (
                          can('invoke') &&
                          panel(
                            'triggers',
                            <div className="grid gap-4">
                              {ready && <AgentSlackChannel workspaceId={workspaceId} agentId={id} />}
                            </div>,
                          )
                        )}
                        {panel(
                          'instructions',
                          <AgentEditor
                            api={api}
                            workspaceId={workspaceId}
                            slug={slug}
                            id={id}
                            context={snapshot.context}
                            detail={detail}
                            concealed={concealed}
                            refresh={refresh}
                            suggestedModel={suggestedModel}
                            section="advanced"
                          />,
                        )}
                        {(can('invoke') || can('edit')) &&
                          panel(
                            'evals',
                            <div className="grid gap-6">
                              {can('invoke') && can('edit') && (
                                <div>
                                  <ToggleGroup
                                    aria-label="Quality section"
                                    variant="outline"
                                    spacing={0}
                                    value={[evalsSub]}
                                    onValueChange={value => {
                                      const next = value[0];
                                      if (next === 'evals' || next === 'lessons') void onTab('evals', next);
                                    }}
                                  >
                                    <ToggleGroupItem value="evals">Evals</ToggleGroupItem>
                                    <ToggleGroupItem value="lessons">Lessons</ToggleGroupItem>
                                  </ToggleGroup>
                                </div>
                              )}
                              {evalsSub === 'evals' && can('invoke') ? (
                                <AgentEvals
                                  workspaceId={workspaceId}
                                  agentId={id}
                                  tools={detail.definition.tools}
                                  enabled={ready && active === 'evals' && evalsSub === 'evals'}
                                  onUseModel={model => {
                                    setSuggestedModel({ id: model, at: Date.now() });
                                    open('instructions', 'agent-model-family');
                                  }}
                                />
                              ) : (
                                can('edit') && (
                                  <AgentLessons
                                    workspaceId={workspaceId}
                                    workspaceSlug={slug}
                                    agentId={id}
                                    enabled={ready && active === 'evals' && evalsSub === 'lessons'}
                                  />
                                )
                              )}
                            </div>,
                          )}
                        {panel(
                          'settings',
                          <div className="grid gap-6">
                            {ready && admin && <AssignmentLimitsSettings workspaceId={workspaceId} agentId={id} />}
                            {can('invoke') && (
                              <Disclosure title="Run as a one-off task">
                                <TaskStart
                                  workspaceId={workspaceId}
                                  slug={slug}
                                  detail={detail}
                                  concealed={!ready || !can('invoke')}
                                  addTableAccess={can('manage') ? () => open('access', 'agent-data-scope') : undefined}
                                />
                              </Disclosure>
                            )}
                            {can('invoke') && (
                              <Disclosure title="Single-step request test">
                                <AgentChat
                                  api={api}
                                  workspaceId={workspaceId}
                                  detail={detail}
                                  concealed={!ready || !can('invoke')}
                                  canSaveEval={can('edit')}
                                />
                              </Disclosure>
                            )}
                            <Disclosure title="Revision details">
                              <dl className="space-y-2 break-all text-sm">
                                <dt className="text-muted-foreground">Saved revision</dt>
                                <dd>{detail.savedRevision}</dd>
                                <dt className="text-muted-foreground">Definition revision</dt>
                                <dd>{detail.definitionRevision}</dd>
                              </dl>
                            </Disclosure>
                            {can('delete') && (
                              <div className="grid gap-6 border-t pt-6">
                                <AgentArchive
                                  api={api}
                                  auto={auto}
                                  id={id}
                                  concealed={!ready || !can('delete')}
                                  onArchived={() => setRemoved('archived')}
                                  refresh={refresh}
                                />
                                <AgentDelete
                                  api={api}
                                  auto={auto}
                                  id={id}
                                  concealed={!ready || !can('delete')}
                                  onDeleted={() => setRemoved('deleted')}
                                  refresh={refresh}
                                />
                              </div>
                            )}
                          </div>,
                        )}
                      </div>
                    </div>
                  </Tabs>
                </Disclosure>
              </div>
            )}
          </>
        )}
      </PageContent>
    </KeepsEditsContext>
  );
}

function ContinueAgentSetup({ api, id, slug }: { api: ReturnType<typeof agentApi>; id: string; slug: string }) {
  const read = useAgentSetupDraft(api, id);
  return (
    <AgentRead state={read.state} refresh={read.refresh}>
      {draft =>
        draft && (
          <div>
            <Button
              variant="outline"
              nativeButton={false}
              render={
                <Link to="/$workspaceSlug/agents/new" params={{ workspaceSlug: slug }} search={{ setupAgentId: id }} />
              }
            >
              Continue setup
            </Button>
          </div>
        )
      }
    </AgentRead>
  );
}
