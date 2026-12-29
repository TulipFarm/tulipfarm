import { createBudAssistant } from '@tulipfarm/conversations/bud-assistant';
import { z } from 'zod';
import { type ToolRuntime } from '@tulipfarm/observability';
import {
  AccessDenied,
  PersonalMemoryDenied,
  toolFailure,
  type HumanActor,
  type SourceDependency,
} from '@tulipfarm/access';
import { createAgentRecordTools } from './record-tools.ts';
import { withHuman } from './saved-policy.ts';
import { type AgentStorage } from './store.ts';
import { taskToolNames, tasksTableRefusal, type TaskToolCall } from './task-tools.ts';
import { type AtlassianTools } from './atlassian-tools.ts';
import { apiCallSources, providerSources, resultSources } from './tool-sources.ts';
import { readableListedAgents, requireDraftSources, requireOwnDefinitionSources } from './draft-sources.ts';
import { personalDefinitionSources } from './personal-definition-sources.ts';
import { GitHubReadError } from '@tulipfarm/github/read-contracts';
import {
  GitHubSourceDenied,
  GitHubSourceUnavailable,
  rememberFreshGitHubSources,
} from '@tulipfarm/github/source-runtime';
import { GitHubAccountError } from '@tulipfarm/github';
import { requireInvestigationToolBoundary } from './investigation-boundary.ts';
import { chatTableDefinitions, guessedChatTable, tableMissScope } from './chat-table-lookup.ts';
import { readableOtherTables, withOtherTableMatches } from './other-table-matches.ts';
import { waitForTableChange } from './table-proposals.ts';
import { createTableService } from '@tulipfarm/tables/service';
import { TableError } from '@tulipfarm/tables/service-contracts';
import { createTableImports } from '@tulipfarm/tables/imports';
import { delegateCallSchema } from './subagent-contracts.ts';
import { invokeBrowser, type ChatBrowser } from './browser-tools.ts';

import { type FrameworkCall } from './tools-catalog.ts';
import {
  githubReadRecovery,
  githubSourceRecovery,
  privateMemoryDefinition,
  rowWriteFailure,
  rowWriteTools,
  tableIdTools,
  taskRowCalls,
  tasksRefusedTools,
} from './tools-observations.ts';
import { unpublishedTableSignal } from './unpublished-table-signal.ts';
import type { ChatToolInvokeContext, createChatToolSubsystems } from './tools-subsystems.ts';
import type { ChatToolsOptions, SubagentDelegation } from './tools.ts';

type Subsystems = ReturnType<typeof createChatToolSubsystems>;

export async function waitForToolTable(
  runtime: AgentStorage,
  workspaceId: string,
  conversationId: string,
  call: { tool: string; tableId?: unknown },
  signal?: AbortSignal,
) {
  if (tableIdTools.has(call.tool) && typeof call.tableId === 'string')
    await waitForTableChange(runtime, workspaceId, conversationId, call.tableId, signal);
}

export function createInvokeWithSources(deps: {
  runtime: AgentStorage;
  atlassian: AtlassianTools | undefined;
  github: ChatToolsOptions['github'];
  browser: ChatBrowser | undefined;
  telemetryRuntime: ToolRuntime;
  subagents: SubagentDelegation | undefined;
  resources: ReturnType<typeof createAgentRecordTools>;
  tableService: ReturnType<typeof createTableService>;
  imports: ReturnType<typeof createTableImports> | undefined;
  withCurrentTableSources: <
    T extends {
      workspaceId: string;
      actor: HumanActor;
      origin?: { conversationId: string; sources: readonly SourceDependency[] };
    },
  >(
    context: T,
  ) => Promise<T>;
  invoke: (context: ChatToolInvokeContext, call: FrameworkCall) => Promise<unknown>;
  subsystems: Subsystems;
}) {
  const {
    runtime,
    atlassian,
    github,
    browser,
    telemetryRuntime,
    subagents,
    resources,
    tableService,
    imports,
    withCurrentTableSources,
    invoke,
    subsystems: {
      invokeKnowledge,
      readFileTool,
      browserFiles,
      runExecutionTool,
      fetchFileTool,
      readEarlierMessage,
      invokePlan,
      requestApi,
      invokeFollowUp,
      chatTasksTable,
      invokeTasks,
    },
  } = deps;
  async function invokeWithSources(context: ChatToolInvokeContext, call: FrameworkCall) {
    if (context.origin)
      await withHuman(runtime, context.workspaceId, context.actor, 'read', tx =>
        requireInvestigationToolBoundary(tx, context.origin!, call.tool),
      );
    if (
      call.tool === 'followups.notify' ||
      call.tool === 'followups.schedule' ||
      call.tool === 'followups.list' ||
      call.tool === 'followups.cancel'
    )
      return invokeFollowUp(context, call);
    if (taskToolNames.has(call.tool)) return invokeTasks(context, call as TaskToolCall);
    if (
      context.origin &&
      tasksRefusedTools.has(call.tool) &&
      !taskRowCalls.has(call) &&
      'tableId' in call &&
      typeof call.tableId === 'string' &&
      call.tableId.toLowerCase() === (await chatTasksTable(context))
    )
      return { result: tasksTableRefusal, sources: [] };
    if (call.tool === 'agents.delegate') {
      if (!subagents || !context.origin || telemetryRuntime !== 'chat') throw new AccessDenied();
      return subagents({ ...context, origin: context.origin }, delegateCallSchema.parse(call));
    }
    if (
      call.tool === 'github.investigation.account' ||
      call.tool === 'github.investigation.repositories' ||
      call.tool === 'github.investigation.read'
    ) {
      if (!github?.investigation || !context.origin) throw new AccessDenied();
      try {
        if (call.tool === 'github.investigation.account')
          return {
            result: await github.investigation.account(context.workspaceId, context.actor, context.origin),
            sources: [{ kind: 'private-conversation' as const, conversationId: context.origin.conversationId }],
          };
        const output =
          call.tool === 'github.investigation.read'
            ? await github.investigation.read(
                context.workspaceId,
                context.actor,
                context.origin,
                call.operation,
                call.sourceId,
              )
            : await github.investigation.repositories(context.workspaceId, context.actor, context.origin, {
                query: call.query,
                page: call.page,
                perPage: call.perPage,
              });
        await withHuman(runtime, context.workspaceId, context.actor, 'read', tx =>
          requireDraftSources(tx, context.actor, output.sources),
        );
        return output;
      } catch (error) {
        if (error instanceof GitHubSourceDenied)
          return {
            result: {
              provider: 'github-investigation',
              error: error.code,
              instruction: githubSourceRecovery[error.code],
            },
            sources: [],
          };
        if (!(error instanceof GitHubReadError) && !(error instanceof GitHubAccountError)) throw error;
        return {
          result: {
            provider: 'github-investigation',
            error: error.code,
            instruction:
              error.code === 'selection-required' || error.code === 'selection-conflict'
                ? 'Show github.investigation.account and wait for the human to choose a source. No read succeeded.'
                : error instanceof GitHubReadError
                  ? githubReadRecovery[error.code]
                  : 'This read failed. Preserve allowed earlier evidence, report the blocked scope, and ask the owner to check the selected integration. Never switch or fall back to another credential.',
          },
          sources: [],
        };
      }
    }
    if (call.tool === 'bud.preference.ask' || call.tool === 'bud.preference.propose') {
      if (!context.origin || telemetryRuntime !== 'chat') throw new AccessDenied();
      return {
        result: await createBudAssistant(runtime).propose(
          context.workspaceId,
          context.actor,
          context.callId,
          context.origin,
          call,
        ),
        sources: [{ kind: 'private-conversation' as const, conversationId: context.origin.conversationId }],
      };
    }
    if (call.tool === 'bud.name.set') {
      if (!context.origin || telemetryRuntime !== 'chat') throw new AccessDenied();
      return {
        result: await createBudAssistant(runtime).rename(context.workspaceId, context.actor, context.origin, call),
        sources: [{ kind: 'private-conversation' as const, conversationId: context.origin.conversationId }],
      };
    }
    if (
      call.tool === 'plans.create' ||
      call.tool === 'plans.read' ||
      call.tool === 'plans.pdf' ||
      call.tool === 'plans.update' ||
      call.tool === 'plans.claim' ||
      call.tool === 'plans.report' ||
      call.tool === 'plans.start'
    )
      return invokePlan(context, call);
    if (call.tool === 'knowledge.search' || call.tool === 'knowledge.read' || call.tool === 'knowledge.retrieve')
      return invokeKnowledge(context, call);
    if (call.tool === 'conversation.messages.read') return readEarlierMessage(context, call);
    if (call.tool === 'api.request') {
      const result = await requestApi(context, call);
      if ('provider' in result) return { result, sources: [] };
      const sources = apiCallSources(result, context.origin?.conversationId ?? null);
      await withHuman(runtime, context.workspaceId, context.actor, 'read', tx =>
        requireDraftSources(tx, context.actor, sources),
      );
      return { result, sources };
    }
    if (
      call.tool === 'browser.act' ||
      call.tool === 'browser.handoff' ||
      call.tool === 'browser.signIn' ||
      call.tool === 'browser.upload'
    ) {
      if (!browser || !context.origin || telemetryRuntime !== 'chat') throw new AccessDenied();
      return invokeBrowser(
        browser,
        { workspaceId: context.workspaceId, conversationId: context.origin.conversationId, actor: context.actor },
        call,
        browserFiles(context),
      );
    }
    if (call.tool === 'files.read') return readFileTool(context, call);
    if (call.tool === 'execution.run') return runExecutionTool(context, call);
    if (call.tool === 'web.fetch') {
      const fetched = await fetchFileTool(context, call);
      if (fetched) return fetched;
    }
    if (call.tool === 'slack.resolve') {
      if (!context.origin) throw new AccessDenied();
      const result = await invoke(context, call);
      const privateLookup =
        call.kind === 'user' ||
        !z.object({ matches: z.array(z.object({ destinationId: z.uuid() })).min(1) }).safeParse(result).success;
      const sources = privateLookup
        ? [{ kind: 'private-conversation' as const, conversationId: context.origin.conversationId }]
        : [];
      const ownMemory = context.origin.sources.some(
        source => source.kind === 'personal-memory' && source.membershipId === context.actor.membershipId,
      );
      await withHuman(runtime, context.workspaceId, context.actor, 'read', tx =>
        requireDraftSources(tx, context.actor, sources, undefined, undefined, { ownMemory }),
      );
      return { result, sources };
    }
    if (call.tool === 'github.personal.read' || call.tool === 'github.personal.download') {
      if (!github || !context.origin) throw new AccessDenied();
      let output;
      try {
        output =
          call.tool === 'github.personal.read'
            ? await github.read(context.workspaceId, context.actor, context.origin, call.operation)
            : await github.prepareDownload(
                context.workspaceId,
                context.actor,
                context.origin,
                context.callId,
                call.operation,
              );
      } catch (error) {
        if (!(error instanceof GitHubReadError) && !(error instanceof GitHubAccountError)) throw error;
        return {
          result: {
            provider: 'github-personal',
            error: error.code,
            instruction: `No read succeeded. ${error instanceof GitHubReadError ? githubReadRecovery[error.code] : 'The selected GitHub account cannot be used. Ask the human to check its status in Integrations.'} Do not select another account or retry through another transport.`,
          },
          sources: [],
        };
      }
      if (call.tool === 'github.personal.read')
        rememberFreshGitHubSources(context.workspaceId, context.actor, output.sources);
      try {
        await withHuman(runtime, context.workspaceId, context.actor, 'read', tx =>
          requireDraftSources(tx, context.actor, output.sources),
        );
      } catch (error) {
        if (!(error instanceof GitHubSourceDenied) && !(error instanceof GitHubSourceUnavailable)) throw error;
        return {
          result: { provider: 'github-personal', error: error.code, instruction: githubSourceRecovery[error.code] },
          sources: [],
        };
      }
      return output;
    }
    if (
      (call.tool === 'github.issue.read' || call.tool === 'google.read' || call.tool === 'atlassian.read') &&
      call.importSelection !== undefined
    ) {
      if (!imports || !context.origin) throw new AccessDenied();
      const { importSelection, ...readCall } = call;
      const sources: Awaited<ReturnType<typeof providerSources>> = [];
      const { origin } = await withCurrentTableSources(context);
      const reference = await imports.captureIntegration(
        runtime,
        {
          workspaceId: context.workspaceId,
          actor: context.actor,
          origin: origin!,
          resultId: context.callId,
          tool: call.tool,
        },
        JSON.parse(importSelection),
        async () => {
          const response = await invokeWithSources(context, readCall);
          sources.push(...response.sources);
          return response;
        },
      );
      return { result: { reference }, sources };
    }
    if (call.tool.startsWith('atlassian.') && !atlassian) return { result: await invoke(context, call), sources: [] };
    if (context.origin && tableIdTools.has(call.tool) && 'tableId' in call && typeof call.tableId === 'string') {
      if (!context.tableChangeChecked)
        await waitForToolTable(runtime, context.workspaceId, context.origin.conversationId, call, context.signal);
      const guessed = await guessedChatTable(
        runtime,
        resources,
        context.workspaceId,
        context.actor,
        context.origin,
        call.tableId,
        rowWriteTools.has(call.tool),
      );
      if (guessed) {
        const { error } = guessed.result;
        if (error === 'table-not-found' || error === 'table-ambiguous')
          return { ...guessed, result: { ...toolFailure('NotFound', error), ...guessed.result } };
        return guessed;
      }
    }
    let sources = await withHuman(runtime, context.workspaceId, context.actor, 'read', tx =>
      providerSources(tx, context.actor, call),
    );
    let result: unknown;
    try {
      result = await invoke(context, call);
    } catch (error) {
      const failure = rowWriteTools.has(call.tool) ? rowWriteFailure(error, call.tool.startsWith('rows.update')) : null;
      if (failure) return { result: failure, sources: [] };
      if (error instanceof PersonalMemoryDenied && /^(workflows|skills)\./.test(call.tool))
        return { result: privateMemoryDefinition, sources: [] };
      if (error instanceof TableError && error.code === 'table-not-found' && 'tableId' in call) {
        if (typeof call.tableId === 'string') {
          const unpublished = await unpublishedTableSignal(runtime, context.workspaceId, context.actor, call.tableId);
          if (unpublished) return { result: unpublished, sources: [] };
        }
        const listed = await tableService.definitions(context.workspaceId, context.actor, { limit: 50 });
        return {
          result: {
            ...toolFailure('NotFound', 'table-not-found'),
            instruction: `${tableMissScope} This is a lookup result, not a permission problem diagnosis. Use only a corrected ID from authorized discovery. Otherwise ask the person to confirm the name or team, never an ID.`,
            tables: listed.tables.map(item => ({ id: item.id, label: item.definition.label, revision: item.revision })),
          },
          sources: listed.tables.map(item => ({
            kind: 'table-schema' as const,
            tableId: item.id,
            revision: item.revision,
          })),
        };
      }
      throw error;
    }
    if (context.origin && call.tool === 'tables.definitions')
      result = await chatTableDefinitions(
        runtime,
        resources,
        context.workspaceId,
        context.actor,
        call.name,
        z
          .object({
            tables: z.array(
              z.looseObject({
                id: z.string(),
                definition: z.looseObject({ label: z.string(), owningTeamId: z.string() }),
              }),
            ),
          })
          .loose()
          .parse(result),
        sources,
      );
    if (context.origin && call.tool === 'rows.list')
      result = await withOtherTableMatches(
        { runtime, records: resources, tables: tableService },
        context.workspaceId,
        context.actor,
        context.origin,
        call,
        result,
      );
    if (
      call.tool.startsWith('google.') &&
      z.object({ provider: z.literal('google-workspace'), error: z.string() }).safeParse(result).success
    )
      return { result, sources: [] };
    if (call.tool === 'atlassian.sources') {
      const ids = z
        .object({ sources: z.array(z.object({ id: z.uuid() })) })
        .parse(result)
        .sources.map(source => source.id);
      sources = sources.filter(source => source.kind === 'atlassian-source' && ids.includes(source.sourceId));
      if (sources.length !== ids.length) throw new AccessDenied();
    }
    if (
      (call.tool === 'atlassian.execute' || call.tool === 'google.execute') &&
      z
        .object({ status: z.enum(['executing', 'failed', 'outcome-unknown']), result: z.null() })
        .safeParse(call.tool === 'google.execute' ? z.object({ data: z.unknown() }).parse(result).data : result).success
    )
      return { result, sources: [] };
    const provided = sources;
    return withHuman(runtime, context.workspaceId, context.actor, 'read', async tx => {
      const sources = [...provided];
      if (call.tool === 'google.propose') {
        const parsed = z
          .object({ data: z.object({ id: z.uuid().optional(), proposalId: z.uuid().optional() }) })
          .parse(result);
        const id = parsed.data.id ?? parsed.data.proposalId;
        if (id) sources.push(...(await providerSources(tx, context.actor, { tool: 'google.status', proposalId: id })));
      }
      if (call.tool === 'atlassian.propose') {
        const id = z.object({ id: z.uuid() }).parse(result).id;
        sources.push(...(await providerSources(tx, context.actor, { tool: 'atlassian.proposal', proposalId: id })));
      }
      if (call.tool.startsWith('google.') && !sources.length) throw new AccessDenied();
      if (call.tool === 'rows.list')
        result = await readableOtherTables(result, source => requireDraftSources(tx, context.actor, [source]));
      sources.push(
        ...(await resultSources(tx, call, result, context.actor, { conversationId: context.origin?.conversationId })),
      );
      const ownMemory = !!context.origin?.sources.some(
        source => source.kind === 'personal-memory' && source.membershipId === context.actor.membershipId,
      );
      if (call.tool === 'agents.list' && !call.archived) {
        const readable = await readableListedAgents(tx, context.actor, sources, ownMemory);
        const ids = new Set(readable.map(source => (source.kind === 'agent-definition' ? source.agentId : undefined)));
        const listed = z
          .object({ agents: z.array(z.object({ id: z.uuid() }).loose()), count: z.number().optional() })
          .loose()
          .parse(result);
        const agents = listed.agents.filter(agent => ids.has(agent.id));
        return {
          result: { ...listed, agents, ...(listed.count === undefined ? {} : { count: agents.length }) },
          sources: [...readable, ...(await personalDefinitionSources(tx, readable))],
        };
      }
      sources.push(...(await personalDefinitionSources(tx, sources)));
      try {
        if (telemetryRuntime === 'slack') await requireOwnDefinitionSources(tx, context.actor, sources, ownMemory);
        else await requireDraftSources(tx, context.actor, sources, undefined, undefined, { ownMemory });
      } catch (error) {
        if (!(error instanceof PersonalMemoryDenied)) throw error;
        return { result: privateMemoryDefinition, sources: [] };
      }
      return { result, sources };
    });
  }
  return invokeWithSources;
}
