import { useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { featureKey, useFeatureChanges, useFeatureRead, useFeatureScope, type QueryKey } from '@/lib/query';
import { TableRequestError, type ReadState } from '@/features/tables/request-state';
import { agentApi, type AgentDetail } from '@/features/agents/api';
import { useAgentDetail, combineAgentReads } from '@/features/agents/queries';
import type { conversationApi } from '@/features/chat/conversation-api';
import { taskApi, type TaskSummary, type TaskProposal } from './api';
import { taskKeys } from './keys';

export { taskKeys };

type Api = ReturnType<typeof taskApi>;
type Chats = ReturnType<typeof conversationApi>;
export const taskReads = {
  list: (api: Api, after?: string, search = '') => ({
    key: taskKeys.list(after, search),
    load: (signal: AbortSignal) => api.list(signal, after, search),
  }),
  summary: (api: Api, id: string) => ({
    key: taskKeys.summary(id),
    load: (signal: AbortSignal) => api.read(id, signal),
  }),
  context: (api: Api, id: string) => ({
    key: taskKeys.context(id),
    load: (signal: AbortSignal) => api.context(id, signal),
  }),
  history: (api: Api, id: string, after = -1) => ({
    key: taskKeys.history(id, after),
    load: (signal: AbortSignal) => api.history(id, signal, after),
  }),
  proposals: (api: Api, id: string, after?: string) => ({
    key: taskKeys.proposalPage(id, after),
    load: (signal: AbortSignal) => api.proposals(id, signal, after),
  }),
  proposal: (api: Api, id: string, proposalId: string) => ({
    key: taskKeys.proposal(id, proposalId),
    load: (signal: AbortSignal) => api.proposal(id, proposalId, signal),
  }),
};

export const taskAcceptsMessage = (status: TaskSummary['status']) =>
  ['waiting-clarification', 'paused', 'failed', 'completed'].includes(status);
const truncateTitle = (text: string) => (text.length > 160 ? `${text.slice(0, 157)}…` : text);

function parseAssignedRowPrompt(
  text: string,
): { tableName: string; tableId: string; rowId: string; title: string } | null {
  const header =
    /^You are .+?, assigned to a row in the table "(.+)" \((?:task [^,()]+, )?table ([0-9a-f-]+), row ([0-9a-f-]+)\)\./i.exec(
      text.trim(),
    );
  if (!header) return null;
  const titleMatch = /^(?:-\s*)?Title:\s*(.+)$/m.exec(text);
  const firstFieldMatch = /^Row fields:\s*\n-\s*[^:]+:\s*(.+)$/m.exec(text);
  const rawTitle = (titleMatch?.[1] ?? firstFieldMatch?.[1] ?? `${header[1]} item`).replace(/\s+/g, ' ').trim();
  return { tableName: header[1]!, tableId: header[2]!, rowId: header[3]!, title: truncateTitle(rawTitle) };
}

const requestTitle = (messages: readonly { role: string; text: string }[]) => {
  const raw = messages.find(message => message.role === 'owner')?.text ?? '';
  const assigned = parseAssignedRowPrompt(raw);
  if (assigned) return assigned.title;
  const request = raw.replace(/\s+/g, ' ').trim() || 'Private task';
  return truncateTitle(request);
};

export function useTaskDestinations(api: Api, search: string) {
  return useFeatureRead({
    key: [...taskKeys.lists, 'destinations', { search }],
    staleTime: 0,
    load: async signal => {
      const page = await api.list(signal, undefined, search);
      const tasks = await Promise.all(
        page.tasks
          .filter(
            task =>
              task.agentLifecycle === 'active' && taskAcceptsMessage(task.status) && task.historyAvailable !== false,
          )
          .map(async task => {
            try {
              return {
                id: task.id,
                status: task.status,
                title: requestTitle((await api.history(task.id, signal)).messages),
              };
            } catch (error) {
              if (error instanceof TableRequestError && [403, 404].includes(error.status)) return null;
              throw error;
            }
          }),
      );
      return tasks.filter(task => task !== null);
    },
  });
}
export type TaskDestination = { id: string; status: TaskSummary['status']; title: string };

export function taskPending(task: TaskSummary) {
  return task.agentLifecycle === 'active' && task.status !== 'completed' && task.status !== 'failed';
}
export function taskAccountingChanged(previous: TaskSummary | undefined, task: TaskSummary) {
  return (
    !previous ||
    previous.generation !== task.generation ||
    previous.agentLifecycle !== task.agentLifecycle ||
    previous.status !== task.status ||
    previous.cost.chargedCreditUnits !== task.cost.chargedCreditUnits ||
    previous.cost.heldCreditUnits !== task.cost.heldCreditUnits
  );
}
const creditKeys = [
  ['credits', 'balance'],
  ['credits', 'usage'],
] as const;
export function taskChangeKeys(id: string): readonly QueryKey[] {
  return [taskKeys.detail(id), taskKeys.lists, taskKeys.sources, ...creditKeys];
}
export function useTasks(api: Api, after?: string, search = '') {
  const client = useQueryClient(),
    scope = useFeatureScope();
  const { change } = useFeatureChanges();
  const key = taskKeys.list(after, search);
  return useFeatureRead({
    ...taskReads.list(api, after, search),
    load: async signal => {
      const page = await api.list(signal, after, search);
      signal.throwIfAborted();
      const previous = client.getQueryData<Awaited<ReturnType<Api['list']>>>(featureKey(scope, key));
      if (
        page.tasks.some(task =>
          taskAccountingChanged(
            previous?.tasks.find(value => value.id === task.id),
            task,
          ),
        )
      )
        void change({ keys: creditKeys });
      return page;
    },
  });
}
export function useTaskDetail(api: Api, id: string) {
  const client = useQueryClient(),
    scope = useFeatureScope();
  const { change } = useFeatureChanges();
  return useFeatureRead({
    ...taskReads.summary(api, id),
    pollWhile: taskPending,
    interval: 500,
    maxChecks: 120,
    load: async signal => {
      const task = await api.read(id, signal);
      signal.throwIfAborted();
      const previous = client.getQueryData<TaskSummary>(featureKey(scope, taskKeys.summary(id)));
      if (taskAccountingChanged(previous, task))
        void change({
          keys: [
            ...(previous
              ? [
                  taskKeys.context(id),
                  taskKeys.history(id),
                  taskKeys.proposals(id),
                  taskKeys.slack(id),
                  taskKeys.lists,
                  taskKeys.sources,
                ]
              : []),
            ...creditKeys,
          ],
        });
      return task;
    },
  });
}
export function useTaskHistory(api: Api, id: string, task: TaskSummary) {
  return useFeatureRead({
    ...taskReads.context(api, id),
    pollWhile: () => ['pending', 'waiting-approval'].includes(task.status),
  });
}
export function useTaskIdentity(
  workspaceId: string,
  taskId: string,
  agentId: string,
  lifecycle: TaskSummary['agentLifecycle'],
  historyAvailable = true,
) {
  const api = useTaskApi(workspaceId);
  const agents = useMemo(() => agentApi(workspaceId), [workspaceId]);
  const history = useFeatureRead({ ...taskReads.history(api, taskId), enabled: historyAvailable });
  const agent = useAgentDetail(agents, agentId, lifecycle === 'active');
  const agentState: ReadState<AgentDetail | null> =
    lifecycle !== 'active' || (agent.state.kind === 'unavailable' && agent.state.status !== 401)
      ? { kind: 'ready' as const, data: null, refreshing: false, error: null }
      : agent.state;
  return {
    state: combineAgentReads(history.state, agentState, (history, agent) => ({
      title: requestTitle(history.messages),
      agent: lifecycle === 'active' ? (agent?.name ?? 'Agent no longer available') : `Agent ${lifecycle}`,
    })),
    refresh: async () => {
      await Promise.all([history.refresh(), ...(lifecycle === 'active' ? [agent.refresh()] : [])]);
    },
  };
}
export function useTaskProposals(api: Api, id: string, after: string | undefined, running: boolean) {
  return useFeatureRead({ ...taskReads.proposals(api, id, after), pollWhile: () => running });
}
export function useTaskProposal(api: Api, id: string, proposalId: string) {
  const client = useQueryClient(),
    scope = useFeatureScope();
  const { change } = useFeatureChanges();
  const key = taskKeys.proposal(id, proposalId);
  return useFeatureRead<TaskProposal>({
    ...taskReads.proposal(api, id, proposalId),
    pollWhile: proposal =>
      proposal.status.decision === 'approve' &&
      !proposal.status.superseded &&
      proposal.status.actions.some(action => action.status === 'unattempted'),
    load: async signal => {
      const proposal = await api.proposal(id, proposalId, signal);
      signal.throwIfAborted();
      const previous = client.getQueryData<TaskProposal>(featureKey(scope, key));
      const completed = proposal.status.actions
        .filter(action => action.status === 'completed')
        .map(action => action.id)
        .sort()
        .join(',');
      const prior = previous?.status.actions
        .filter(action => action.status === 'completed')
        .map(action => action.id)
        .sort()
        .join(',');
      if (completed && completed !== prior)
        void change({ keys: [taskKeys.summary(id), taskKeys.context(id), taskKeys.lists, ['tables'], ...creditKeys] });
      return proposal;
    },
  });
}
export function useTaskSlackActions(api: ReturnType<typeof agentApi>, id: string) {
  return useFeatureRead({ key: taskKeys.slack(id), load: signal => api.slackTaskActions(id, signal) });
}
export function useTaskAttachment(api: Chats, chatId: string, id: string) {
  return useFeatureRead({ key: taskKeys.attachment(chatId, id), load: signal => api.attachment(chatId, id, signal) });
}
export function useTaskSources(api: Api, after: string | undefined, exclude: string | undefined, enabled: boolean) {
  return useFeatureRead({
    key: taskKeys.sourceTasks(after, exclude),
    enabled,
    load: async signal => {
      const page = await api.list(signal, after);
      const tasks = await Promise.all(
        page.tasks
          .filter(task => task.id !== exclude)
          .map(async task => {
            try {
              const history = await api.context(task.id, signal);
              return {
                kind: 'available' as const,
                id: task.id,
                title: requestTitle(history),
                sequence: history.at(-1)?.sequence ?? 0,
              };
            } catch (error) {
              if (error instanceof TableRequestError && [403, 404].includes(error.status))
                return { kind: 'unavailable' as const, id: task.id };
              throw error;
            }
          }),
      );
      return { tasks, nextCursor: page.nextCursor };
    },
  });
}
export function useTaskSourceChats(api: Chats, enabled: boolean) {
  return useFeatureRead({ key: taskKeys.sourceChats, enabled, load: signal => api.list(signal, false, '', 1) });
}
export function useTaskSourceFiles(api: Chats, chatId: string, enabled: boolean) {
  return useFeatureRead({
    key: taskKeys.sourceFiles(chatId),
    enabled: enabled && !!chatId,
    load: async signal => {
      const history = await api.history(chatId, signal, 1);
      const ids = [
        ...new Set(
          history.messages.flatMap(message =>
            message.parts.flatMap(part => (part.kind === 'attachment' ? [part.attachmentId] : [])),
          ),
        ),
      ];
      return Promise.all(ids.map(id => api.attachment(chatId, id, signal)));
    },
  });
}
export function useTaskApi(workspaceId: string) {
  const { change } = useFeatureChanges();
  return useMemo(() => {
    const api = taskApi(workspaceId);
    return {
      ...api,
      command: async (...args: Parameters<Api['command']>) => {
        try {
          const result = await api.command(...args);
          void change({ keys: taskChangeKeys(result.id) });
          return result;
        } catch (error) {
          if (error instanceof TableRequestError && error.code === 'credits-exhausted')
            void change({ keys: creditKeys });
          if (error instanceof TableRequestError && error.code === 'model-family-unavailable')
            void change({ keys: [['models', 'catalog']] });
          throw error;
        }
      },
      action: async (...args: Parameters<Api['action']>) => {
        const result = await api.action(...args);
        void change({ keys: [...taskChangeKeys(args[0]), ...(args[2].kind === 'execute' ? [['tables']] : [])] });
        return result;
      },
    };
  }, [workspaceId, change]);
}
