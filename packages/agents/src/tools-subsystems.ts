import { setTimeout } from 'node:timers/promises';
import { invokeBoundedKnowledge } from './knowledge-retrieval.ts';
import { z } from 'zod';
import { type ToolRuntime } from '@tulipfarm/observability';
import { AccessDenied, denyMcpEgress, type HumanActor, type SourceDependency } from '@tulipfarm/access';
import {
  apiCallLedger,
  proposeApiCall,
  resumeApiCall,
  readMethods,
  sendApiCall,
  type ApiCallFiles,
  type ApiCallOrigin,
  type ApiCallSecrets,
  type SendApiCallOptions,
} from '@tulipfarm/api-calls';
import { isOwnServiceUrl, ownServiceRefusal } from './own-service.ts';
import {
  isAutoWorkspace,
  planReviewRequested,
  verifyChatPlanApproval,
  verifyChatPreApproval,
} from './chat-action-review.ts';
import { withHuman } from './saved-policy.ts';
import { createAuthoringDrafts } from './drafts.ts';
import { createFollowUps } from './follow-ups.ts';
import { agentCompatibility, relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { decideAssigneeSharing, markTaskPrivate, mayShareTask } from '@tulipfarm/tables/task-privacy';
import { recordTaskOrigin } from '@tulipfarm/tables/task-origin';
import { createRowWork } from './row-work.ts';
import { TaskReminderError, tasksTableId } from './task-reminders.ts';
import {
  getTask,
  listTasks,
  readableTasks,
  taskTableRefusal,
  taskOfKey,
  TaskToolError,
  taskValues,
  type TaskToolCall,
} from './task-tools.ts';
import { publicSourceUrl } from './tool-sources.ts';
import { requireDraftSources } from './draft-sources.ts';
import type { SlackActionsFactory } from './slack-actions.ts';
import { chatFileBytes, chatJobMs, chatMachineMs, chatRunBytes, type ChatExecution } from './chat-execution.ts';
import { readRecord } from '@tulipfarm/tables/store';
import { formatTaskKey, taskNumberOf } from '@tulipfarm/tables/task-keys';
import { taskFields, TaskTableError } from '@tulipfarm/tables/tasks-table';
import { parseActorKey } from '@tulipfarm/tables/definition';
import { canReadFileSources, createProgramOutput, machineFileSources } from '@tulipfarm/conversations/file-outputs';
import type { FileSource } from '@tulipfarm/conversations/file-references';
import { readChatFile, readChatFileBytes, readFetchedFile } from '@tulipfarm/conversations/turn-files';
import { readConversationMessage } from '@tulipfarm/conversations/compaction';
import { standaloneTurn } from '@tulipfarm/conversations/turn-requester';
import { knowledgeToolsUnavailable } from './knowledge-tool-contracts.ts';
import { createAgentPlans } from './plans.ts';
import { createPlanRuntime } from './plan-runtime.ts';
import { AgentPlanError, PlanGraphError } from './plan-contracts.ts';
import { createPlanDocumentStore, type SavedPlanPdf } from './plan-document-store.ts';
import { saveBrowserDownload, type BrowserFiles } from './browser-tools.ts';

import {
  fetchedFileChars,
  frameworkCallSchema,
  inputName,
  numbered,
  outputFailures,
  ownDomains,
  type FrameworkCall,
  type KnowledgeToolsFactory,
} from './tools-catalog.ts';
import {
  planErrorInstructions,
  planPdfInstructions,
  planStateInstruction,
  privateChatResults,
  taskReminderInstructions,
  taskRowAttachments,
  taskRowCalls,
  unreviewableSourceKinds,
  usedUntrustedContent,
} from './tools-observations.ts';
import { autoPolicyWrite, type PrivateBudReview } from './chat-action-review.ts';
import { borrowChatAttachments } from './row-attachments.ts';
import { postComment } from './row-work.ts';
import type { ChatFileOutputs, ChatFiles } from './tools.ts';

export type ChatToolInvokeContext = {
  workspaceId: string;
  actor: HumanActor;
  callId: string;
  task?: boolean;
  agentId?: string;
  deadlineAt?: number;
  signal?: AbortSignal;
  knowledgeAttemptId?: string;
  tableChangeChecked?: boolean;
  origin?: Parameters<ReturnType<typeof createAuthoringDrafts>['propose']>[3] & {
    files?: readonly FileSource[] | undefined;
    generation?: number;
    epoch?: number;
  };
};

export function createChatToolSubsystems(deps: {
  runtime: AgentStorage;
  privateBud?: PrivateBudReview | undefined;
  slack: SlackActionsFactory | undefined;
  knowledge: KnowledgeToolsFactory | undefined;
  knowledgeBudgetRuntime: AgentStorage | undefined;
  outputs: ChatFileOutputs | undefined;
  chatExecution: ChatExecution | undefined;
  telemetryRuntime: ToolRuntime;
  shareExistingTasks: boolean;
  wakePlan: ((workspaceId: string, planId: string) => Promise<unknown>) | undefined;
  chatFiles: ChatFiles | undefined;
  apiSecrets:
    | ((holder: { workspaceId: string; actor: HumanActor; conversationId: string }) => ApiCallSecrets)
    | undefined;
  apiApprovals: boolean | undefined;
  apiPrivateHosts: SendApiCallOptions['privateHosts'];
  plans: ReturnType<typeof createAgentPlans>;
  invokeWithSources: (
    context: ChatToolInvokeContext,
    call: FrameworkCall,
  ) => Promise<{ result: unknown; sources: SourceDependency[] }>;
}) {
  const {
    runtime,
    slack,
    knowledge,
    knowledgeBudgetRuntime,
    outputs,
    chatExecution,
    telemetryRuntime,
    shareExistingTasks,
    wakePlan,
    chatFiles,
    apiSecrets,
    apiApprovals,
    apiPrivateHosts,
    plans,
    invokeWithSources,
  } = deps;
  async function importedSkillPackages(workspaceId: string, actor: HumanActor, conversationId: string) {
    return withHuman(runtime, workspaceId, actor, 'read', async tx =>
      Boolean(
        (
          await tx.client.query(
            `SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')} t JOIN ${relation(tx, 'tf_conversation_tool_calls')} c ON c.turn_id=t.id WHERE t.conversation_id=$1 AND c.tool IN ('skills.import','skills.import.status','skills.import.select') LIMIT 1`,
            [conversationId],
          )
        ).rowCount,
      ),
    );
  }
  async function invokeKnowledge(
    context: ChatToolInvokeContext,
    call: Extract<FrameworkCall, { tool: 'knowledge.search' | 'knowledge.read' | 'knowledge.retrieve' }>,
  ) {
    if (!knowledge) return { result: knowledgeToolsUnavailable, sources: [] };
    return invokeBoundedKnowledge(
      runtime,
      knowledge,
      context.workspaceId,
      context.actor,
      call,
      {
        commandId: context.callId,
        ...(context.origin ? { turnId: context.origin.turnId } : {}),
        ...(context.knowledgeAttemptId ? { attemptId: context.knowledgeAttemptId } : {}),
        ...(context.deadlineAt ? { deadlineAt: context.deadlineAt } : {}),
        ...(context.signal ? { signal: context.signal } : {}),
      },
      knowledgeBudgetRuntime,
    );
  }
  async function readFileTool(context: ChatToolInvokeContext, call: Extract<FrameworkCall, { tool: 'files.read' }>) {
    const origin = context.origin;
    if (!origin || !chatFiles || telemetryRuntime !== 'chat') throw new AccessDenied();
    const { source, pages, sheet, range } = call;
    const output = await readChatFile({
      workspaceId: context.workspaceId,
      conversationId: origin.conversationId,
      turnId: origin.turnId,
      actor: context.actor,
      call: { source, pages, sheet, range },
      transaction: operation => withHuman(runtime, context.workspaceId, context.actor, 'read', operation),
      files: chatFiles.files,
      google: chatFiles.google,
      turnFiles: chatFiles.turnFiles,
      imageInput: chatFiles.imageInput,
    });
    return output;
  }
  function browserFiles(context: ChatToolInvokeContext): BrowserFiles | undefined {
    const origin = context.origin;
    if (!origin || !chatFiles || !outputs) return undefined;
    const { workspaceId, actor } = context;
    return {
      read: source =>
        readChatFileBytes({
          workspaceId,
          conversationId: origin.conversationId,
          turnId: origin.turnId,
          actor,
          source,
          transaction: operation => withHuman(runtime, workspaceId, actor, 'read', operation),
          files: chatFiles.files,
          attachments: chatFiles.turnFiles.attachments,
        }),
      save: (download, folderId) =>
        saveBrowserDownload(
          outputs.files,
          { workspaceId, actor, autonomous: outputs.autonomous, origin, callId: context.callId, inputs: [] },
          download,
          folderId,
        ),
    };
  }
  async function runExecutionTool(
    context: ChatToolInvokeContext,
    call: Extract<FrameworkCall, { tool: 'execution.run' }>,
  ): Promise<{ result: unknown; sources: SourceDependency[] }> {
    const origin = context.origin;
    if (!chatExecution || !origin) throw new AccessDenied();
    const { workspaceId, actor } = context;
    const requested = call.outputs ?? [];
    if (requested.length && (!outputs || (outputs.autonomous && !call.folderId)))
      return {
        result: {
          error: 'destination-required',
          instruction:
            'Nothing ran. Work that no person requested in a private chat must name a Files folder the requester can add to for its outputs. Ask for a destination folder.',
        },
        sources: [],
      };
    if (call.inputs?.length && !chatFiles) throw new AccessDenied();
    const earlier = await withHuman(runtime, workspaceId, actor, 'read', tx =>
      machineFileSources(tx, origin.conversationId, chatMachineMs + chatJobMs),
    );
    const fresh =
      earlier.length > 0 &&
      !(await withHuman(runtime, workspaceId, actor, 'read', tx => canReadFileSources(tx, actor, earlier)));
    const kept = fresh ? [] : earlier;
    const inputs: string[] = [];
    const sources: SourceDependency[] = [];
    const names = new Set<string>();
    let inputBytes = 0;
    let refusal: { error: string; source?: string; instruction: string } | undefined;
    const files: { id: string; name: string; path: string }[] = [];
    const missing: { path: string; error: string; instruction?: string }[] = [];
    const unique = <T>(list: T[]) => [...new Map(list.map(source => [JSON.stringify(source), source])).values()];
    const fileSources = () =>
      unique([
        ...kept,
        ...sources.filter(
          (source): source is FileSource => source.kind === 'tulipfarm-file' || source.kind === 'library-file',
        ),
      ]);
    const run = await chatExecution(
      {
        workspaceId,
        conversationId: origin.conversationId,
        language: call.language,
        code: call.code,
        outputs: requested,
        fresh,
        stage: async write => {
          for (const source of call.inputs ?? []) {
            const read = await readChatFileBytes({
              workspaceId,
              conversationId: origin.conversationId,
              turnId: origin.turnId,
              actor,
              source,
              transaction: operation => withHuman(runtime, workspaceId, actor, 'read', operation),
              files: chatFiles!.files,
              attachments: chatFiles!.turnFiles.attachments,
            });
            if ('error' in read) {
              refusal = {
                error: read.error,
                source,
                instruction:
                  read.error === 'file-trashed'
                    ? `Nothing ran. File ${source} is in Trash. Restore it, then try again.`
                    : read.error === 'file-busy'
                      ? 'Nothing ran. Files is busy. Try again shortly.'
                      : read.error === 'file-unsupported'
                        ? `Nothing ran. ${source} is a Google file, which a program can't open. Read it with files.read instead.`
                        : `Nothing ran. No file you may read has the id ${source}. Use an attachment-id or file-id from a file block of this chat, or a file ID from files.list.`,
              };
              return false;
            }
            if (read.bytes.byteLength > chatFileBytes) {
              refusal = {
                error: 'inputs-too-large',
                source,
                instruction: `Nothing ran. ${read.name} is over the 10 MB limit for one file.`,
              };
              return false;
            }
            inputBytes += read.bytes.byteLength;
            if (inputBytes > chatRunBytes) {
              refusal = {
                error: 'inputs-too-large',
                instruction: 'Nothing ran. Inputs are limited to 200 MiB per run.',
              };
              return false;
            }
            const base = inputName(read.name);
            let name = base;
            for (let copy = 2; names.has(name); copy++) name = numbered(base, copy);
            names.add(name);
            sources.push(...read.sources);
            await write(`inputs/${name}`, read.bytes);
            inputs.push(`inputs/${name}`);
          }
          return true;
        },
        save: async output => {
          if ('error' in output) {
            missing.push({ path: output.path, error: output.error, instruction: outputFailures[output.error] });
            return;
          }
          const saved = await createProgramOutput(
            outputs!.files,
            {
              workspaceId,
              actor,
              autonomous: outputs!.autonomous,
              origin,
              callId: context.callId,
              inputs: fileSources(),
            },
            { path: output.path, bytes: output.bytes, folderId: call.folderId },
          );
          if ('error' in saved) missing.push({ path: output.path, error: saved.error, instruction: saved.instruction });
          else files.push({ id: saved.file.id, name: saved.file.name, path: output.path });
        },
      },
      context.signal,
    );
    if (!run) return { result: refusal, sources: [] };
    return {
      result: {
        ...run,
        ...(fresh
          ? {
              machine: 'new',
              notice:
                'This run started on a new computer because the person can no longer read a file an earlier run used. Files and tools from earlier runs are gone.',
            }
          : {}),
        ...(inputs.length ? { inputs } : {}),
        ...(requested.length ? { files, missing } : {}),
        ...(files.length || missing.length
          ? {
              instruction: [
                ...(files.length
                  ? [
                      'The saved files are shown as download cards under your reply. Refer to them by name; do not paste their content or a link.',
                      ...(files.some(file => /\.(?:csv|xlsx)$/i.test(file.name))
                        ? [
                            'To import a saved CSV or XLSX into a table, call tables.import.file with its id as fileId; the person does not need to attach it.',
                          ]
                        : []),
                    ]
                  : []),
                ...(missing.length
                  ? [
                      'The files in missing were not saved; never say they were. Fix the cause, such as an output path that differs from where the program wrote the file or an input read from the wrong place (paths are relative to /workspace; inputs are at the paths in inputs), and run again, or tell the person.',
                    ]
                  : []),
              ].join(' '),
            }
          : {}),
      },
      sources: unique([...kept, ...sources]),
    };
  }
  async function fetchFileTool(context: ChatToolInvokeContext, call: Extract<FrameworkCall, { tool: 'web.fetch' }>) {
    const origin = context.origin;
    const links = chatFiles?.turnFiles.links;
    if (!origin || !chatFiles || !links || telemetryRuntime !== 'chat') return null;
    const probe = await links.fetch(call.url, context.signal ?? new AbortController().signal);
    if (probe.kind !== 'file') return null;
    const wrap = (outcome: 'read' | 'partial' | 'unreadable', file: string) => ({
      kind: 'public-web' as const,
      status: outcome === 'read' ? 'success' : outcome === 'partial' ? 'partial' : 'failed',
      sources: [{ url: call.url, title: probe.filename.slice(0, 500), description: '', publishedAt: null }],
      pages: [],
      window: 'any' as const,
      widened: false,
      retrievedAt: new Date().toISOString(),
      untrusted: true as const,
      instruction:
        outcome === 'partial'
          ? 'This link served a file, read in the file block. Only part of it is included; say so and do not guess the rest.'
          : 'This link served a file, read in the file block.',
      file,
    });
    const read = await readFetchedFile({
      workspaceId: context.workspaceId,
      conversationId: origin.conversationId,
      turnId: origin.turnId,
      actor: context.actor,
      file: { url: probe.url, name: probe.filename, mediaType: probe.mediaType, bytes: probe.bytes },
      transaction: operation => withHuman(runtime, context.workspaceId, context.actor, 'read', operation),
      turnFiles: chatFiles.turnFiles,
      imageInput: chatFiles.imageInput,
      maxChars: fetchedFileChars - JSON.stringify(wrap('partial', '')).length,
      signal: context.signal,
    });
    const result = wrap(read.outcome, read.file);
    return {
      result,
      sources: [{ kind: 'public-web' as const, url: call.url }],
      ...(read.images ? { images: read.images } : {}),
    };
  }
  async function readEarlierMessage(
    context: ChatToolInvokeContext,
    call: Extract<FrameworkCall, { tool: 'conversation.messages.read' }>,
  ) {
    const origin = context.origin;
    if (!origin) throw new AccessDenied();
    const output = await withHuman(runtime, context.workspaceId, context.actor, 'read', async tx =>
      (await standaloneTurn(tx, origin.conversationId, origin.turnId))
        ? null
        : readConversationMessage(tx, context.actor, origin.conversationId, call.messageId, call.offset),
    );
    return (
      output ?? {
        result: {
          error: 'message-not-found',
          instruction:
            'No readable earlier message of this chat has that id. Use a messageId from the working summary.',
        },
        sources: [],
      }
    );
  }
  const planDocuments = createPlanDocumentStore(runtime);
  async function savePlanPdf(
    context: ChatToolInvokeContext,
    planId: string,
    inChat: (planId: string) => Promise<unknown>,
  ) {
    const { workspaceId, actor, signal } = context;
    const until = Math.min(Date.now() + 60_000, (context.deadlineAt ?? Infinity) - 5_000);
    try {
      await inChat(planId);
      const requested = await planDocuments.save(workspaceId, actor.userId, planId);
      let state: SavedPlanPdf = requested.status === 'ready' ? requested : { status: 'saving' };
      if (state.status === 'saving') await wakePlan?.(workspaceId, planId).catch(() => undefined);
      while (state.status === 'saving' && Date.now() < until) {
        await setTimeout(1000, undefined, { signal });
        state = await planDocuments.saved(workspaceId, actor.userId, planId);
      }
      if (state.status === 'failed') return { error: state.error, instruction: planPdfInstructions[state.error] };
      if (state.status === 'saving')
        return {
          status: 'saving',
          instruction: 'The PDF is still being saved. Call plans.pdf again with the same planId to get its fileId.',
        };
      return {
        status: 'ready',
        fileId: state.fileId,
        version: state.version,
        instruction: state.current
          ? 'The PDF is in the plans folder of their Files. Nobody was given access by this call.'
          : 'The PDF is in the plans folder of their Files, but the plan changed while it was being saved. Call plans.pdf again before sharing it.',
      };
    } catch (error) {
      if (!(error instanceof AgentPlanError)) throw error;
      if (error.code === 'not-starter')
        return {
          error: error.code,
          instruction: 'No PDF was saved. Only the person who started this plan can save it.',
        };
      if (error.code === 'document-unavailable')
        return { error: error.code, instruction: 'No PDF was saved. Plan PDFs are not available in this workspace.' };
      throw error;
    }
  }
  async function invokePlan(context: ChatToolInvokeContext, call: Extract<FrameworkCall, { tool: `plans.${string}` }>) {
    if (!context.origin) throw new AccessDenied();
    const { workspaceId, actor, callId, origin } = context;
    const chat = [{ kind: 'private-conversation' as const, conversationId: origin.conversationId }];
    const inChat = async (planId: string) => {
      const view = await plans.read(workspaceId, actor.userId, planId);
      if (view.chatId !== origin.conversationId) throw new AccessDenied();
      return view;
    };
    try {
      const planOnly = await withHuman(runtime, workspaceId, actor, 'read', async tx =>
        Boolean(
          (
            await tx.client.query(
              `SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')} t WHERE id=$1 AND conversation_id=$2 AND COALESCE((to_jsonb(t)->>'planning_mode')::boolean,false)`,
              [origin.turnId, origin.conversationId],
            )
          ).rowCount,
        ),
      );
      if (planOnly && call.tool === 'plans.create' && call.execution !== 'plan-only')
        throw new PlanGraphError('plan-only');
      if (planOnly && call.tool === 'plans.update' && (await inChat(call.planId)).lifecycle !== 'draft')
        throw new PlanGraphError('plan-only');
      if (planOnly && ['plans.claim', 'plans.report', 'plans.start'].includes(call.tool))
        throw new PlanGraphError('plan-only');
      if (call.tool === 'plans.read') {
        const planId = call.planId ?? (await plans.list(workspaceId, actor.userId, origin.conversationId))[0]?.id;
        if (!planId)
          return {
            result: { plan: null, instruction: 'This chat has no plan. Use plans.create for multi-step work.' },
            sources: chat,
          };
        const view = await inChat(planId);
        const results = view.canControl ? await plans.results(workspaceId, actor.userId, planId) : [];
        const allowed =
          (await withHuman(runtime, workspaceId, actor, 'read', async tx => {
            try {
              await requireDraftSources(
                tx,
                actor,
                results.flatMap(item => item.sources),
              );
              return results;
            } catch (error) {
              if (!(error instanceof AccessDenied)) throw error;
              return null;
            }
          })) ??
          (
            await Promise.all(
              results.map(item =>
                withHuman(runtime, workspaceId, actor, 'read', async tx => {
                  try {
                    await requireDraftSources(tx, actor, item.sources);
                    return item;
                  } catch (error) {
                    if (!(error instanceof AccessDenied)) throw error;
                    return null;
                  }
                }),
              ),
            )
          ).filter(item => item !== null);
        const shown = new Set(allowed.map(item => item.key));
        return {
          result: {
            plan: view,
            results: allowed.map(({ key, result }) => ({ key, result })),
            withheld: results.filter(item => !shown.has(item.key)).map(item => item.key),
          },
          sources: [...chat, ...allowed.flatMap(item => item.sources)],
        };
      }
      if (call.tool === 'plans.pdf') return { result: await savePlanPdf(context, call.planId, inChat), sources: chat };
      let receipt;
      if (call.tool === 'plans.claim' || call.tool === 'plans.report') {
        const { tool, ...command } = call;
        const source = {
          conversationId: origin.conversationId,
          turnId: origin.turnId,
          generation: origin.generation,
          epoch: origin.epoch,
          callId,
        };
        const coordinator = createPlanRuntime(runtime);
        const result =
          tool === 'plans.claim'
            ? await coordinator.claimCoordinator(workspaceId, actor.userId, source, command)
            : await coordinator.reportCoordinator(workspaceId, actor.userId, source, command);
        return { result, sources: chat };
      } else if (call.tool === 'plans.start') {
        await inChat(call.planId);
        const approved = await verifyChatPlanApproval(runtime, workspaceId, actor, origin, call.planId);
        receipt = await plans.control(
          workspaceId,
          actor.userId,
          call.planId,
          {
            ...(approved ? { action: 'approve', ...approved } : { action: 'start' }),
            expectedVersion: call.expectedVersion,
            requestId: callId,
          },
          origin.turnId,
        );
      } else if (call.tool === 'plans.create') {
        const { tool: _tool, ...input } = call;
        if (
          input.execution === 'execute' &&
          (await withHuman(runtime, workspaceId, actor, 'read', tx =>
            planReviewRequested(tx, origin.conversationId, origin.turnId, actor),
          ))
        )
          input.execution = 'plan-only';
        receipt = await plans.create(workspaceId, actor.userId, origin.conversationId, callId, input, origin.turnId);
      } else {
        const { tool: _tool, planId, ...update } = call;
        await inChat(planId);
        receipt = await plans.update(workspaceId, actor.userId, planId, callId, update, undefined, origin.turnId);
      }
      await wakePlan?.(workspaceId, receipt.id).catch(() => undefined);
      const saved = await plans.read(workspaceId, actor.userId, receipt.id).catch(() => null);
      return {
        result: {
          planId: receipt.id,
          version: receipt.version,
          added: receipt.added,
          ...(saved ? { lifecycle: saved.lifecycle, instruction: planStateInstruction(saved) } : {}),
        },
        sources: chat,
      };
    } catch (error) {
      if (error instanceof PlanGraphError)
        return {
          result: {
            error: error.code,
            ...(error.key ? { key: error.key } : {}),
            ...(error.path ? { path: error.path } : {}),
            ...(error.reason ? { reason: error.reason } : {}),
            instruction: `Nothing changed. ${error.instruction}`,
          },
          sources: chat,
        };
      if (error instanceof AgentPlanError)
        return { result: { error: error.code, instruction: planErrorInstructions[error.code] }, sources: chat };
      throw error;
    }
  }
  async function requestApi(context: ChatToolInvokeContext, call: Extract<FrameworkCall, { tool: 'api.request' }>) {
    denyMcpEgress();
    if (isOwnServiceUrl(call.url, ownDomains)) return ownServiceRefusal;
    const origin = context.origin;
    const chat: ApiCallOrigin | undefined =
      origin?.generation !== undefined
        ? {
            kind: 'chat',
            conversationId: origin.conversationId,
            turnId: origin.turnId,
            generation: origin.generation,
          }
        : undefined;
    const secrets =
      origin && apiSecrets
        ? apiSecrets({ workspaceId: context.workspaceId, actor: context.actor, conversationId: origin.conversationId })
        : undefined;
    const privateResults = origin
      ? () => privateChatResults(runtime, context.workspaceId, context.actor, origin.conversationId)
      : undefined;
    const keep = chatFiles?.turnFiles.apiFiles?.keep;
    const files: ApiCallFiles | undefined =
      origin && keep && telemetryRuntime === 'chat'
        ? {
            save: async file =>
              (await keep(context.workspaceId, {
                conversationId: origin.conversationId,
                turnId: origin.turnId,
                callId: context.callId,
                membershipId: context.actor.membershipId,
                filename: file.name,
                mediaType: file.mediaType,
                bytes: file.bytes,
                sourceUrl: file.private ? null : publicSourceUrl(file.url),
              }))
                ? { source: context.callId }
                : null,
          }
        : undefined;
    if (chat && apiApprovals && !readMethods.has(call.method)) {
      const proposed = await proposeApiCall(runtime, {
        workspaceId: context.workspaceId,
        membershipId: context.actor.membershipId,
        origin: chat,
        callId: context.callId,
        call,
        secrets,
        privateHosts: apiPrivateHosts,
        privateResults,
      });
      if (
        !('provider' in proposed) ||
        !(await verifyChatPreApproval(runtime, context.workspaceId, context.actor, origin))
      )
        return proposed;
      const resumed = await resumeApiCall(runtime, context.workspaceId, context.callId, {
        files,
        secrets,
        privateHosts: apiPrivateHosts,
        privateResults,
        signal: context.signal,
        withoutAsking: true,
      });
      return resumed.state === 'waiting' ? proposed : resumed.result;
    }
    return sendApiCall(call, {
      files,
      workspaceId: context.workspaceId,
      secrets,
      privateHosts: apiPrivateHosts,
      privateResults,
      calls: chat
        ? apiCallLedger(runtime, {
            workspaceId: context.workspaceId,
            membershipId: context.actor.membershipId,
            origin: chat,
          })
        : undefined,
      signal: context.signal,
    });
  }
  async function invokeFollowUp(
    context: ChatToolInvokeContext,
    call: Extract<
      FrameworkCall,
      { tool: 'followups.notify' | 'followups.schedule' | 'followups.list' | 'followups.cancel' }
    >,
  ) {
    const sources: SourceDependency[] = [];
    if (!context.origin)
      return {
        result: {
          error: 'follow-up-chat-required',
          instruction:
            'Follow-ups can be scheduled only from a chat or a Slack thread. Nothing was scheduled; tell the person and do not do the deferred work now.',
        },
        sources,
      };
    const followUps = createFollowUps(runtime, dependencies => sources.push(...dependencies));
    const origin = context.origin;
    const result =
      call.tool === 'followups.schedule' || call.tool === 'followups.notify'
        ? await followUps.schedule(context.workspaceId, context.actor, context.callId, origin, call)
        : call.tool === 'followups.list'
          ? await followUps.list(context.workspaceId, context.actor, origin)
          : await followUps.cancel(context.workspaceId, context.actor, origin, call.followUpId);
    return { result, sources };
  }

  async function chatTasksTable(context: ChatToolInvokeContext) {
    if (!context.origin) return null;
    return withHuman(runtime, context.workspaceId, context.actor, 'read', tx => tasksTableId(tx));
  }
  async function invokeTasks(
    context: ChatToolInvokeContext,
    call: TaskToolCall,
  ): Promise<{ result: unknown; sources: SourceDependency[] }> {
    const { workspaceId, actor } = context;
    const origin = context.origin;
    const rowWork = createRowWork(runtime, agentCompatibility);
    const read = <T>(operation: (tx: AgentTransaction) => Promise<T>) =>
      withHuman(runtime, workspaceId, actor, 'read', tx => operation(tx));
    const failure = (error: unknown) => {
      if (error instanceof TaskToolError) return { result: error.result, sources: [] };
      if (error instanceof TaskReminderError)
        return {
          result: {
            error: error.code,
            instruction: taskReminderInstructions[error.code] ?? 'The reminder was not changed.',
          },
          sources: [],
        };
      if (error instanceof TaskTableError) return { result: taskTableRefusal(error), sources: [] };
      throw error;
    };
    const untrusted = async () =>
      origin
        ? usedUntrustedContent([...origin.sources, ...(origin.files ?? [])], actor) ||
          (await importedSkillPackages(workspaceId, actor, origin.conversationId))
        : false;
    try {
      switch (call.tool) {
        case 'tasks.list': {
          const { tableId, revision, ...result } = await read(tx => listTasks(tx, actor, call));
          return { result, sources: [{ kind: 'table-rows', tableId, revision }] };
        }
        case 'tasks.get':
          return await read(async tx => {
            const task = await taskOfKey(tx, actor, call.key);
            return {
              result: await getTask(tx, actor, call.key),
              sources: [{ kind: 'table-rows', tableId: task.tableId, revision: task.generation.revision }],
            };
          });
        case 'tasks.create':
        case 'tasks.update':
        case 'tasks.assign': {
          if (!origin && call.tool !== 'tasks.assign' && call.attachments?.length)
            throw new TaskToolError(
              'attachments-unavailable',
              'Chat attachments can only be attached from a conversation.',
            );
          const effectiveCall =
            call.tool === 'tasks.create' && !call.reporter && context.agentId
              ? { ...call, reporter: `agent:${context.agentId}` }
              : call;
          const target = await read(async tx => {
            const task = effectiveCall.tool === 'tasks.create' ? null : await taskOfKey(tx, actor, effectiveCall.key);
            const tasks = task ?? (await readableTasks(tx, actor));
            const values = await taskValues(tx, tasks.tableId, effectiveCall, { defaultToBud: true });
            const assignee =
              effectiveCall.tool === 'tasks.assign' && effectiveCall.assignee
                ? parseActorKey(effectiveCall.assignee)
                : null;
            if (
              task &&
              assignee?.type === 'member' &&
              (await decideAssigneeSharing(tx, {
                tableId: tasks.tableId,
                rowId: task.record.id,
                actor,
                actorMembershipId: actor.membershipId,
                assigneeMembershipId: assignee.id,
                mayShare: shareExistingTasks,
              })) === 'refuse'
            )
              throw new TaskTableError('task-not-shared');
            return {
              tableId: tasks.tableId,
              revision: tasks.generation.revision,
              record: task?.record ?? null,
              values,
            };
          });
          if (call.tool === 'tasks.update' && !Object.keys(target.values).length)
            throw new TaskToolError(
              'nothing-to-change',
              'Name at least one thing to change. To add only files, post them in a comment with tasks.comment.',
            );
          const parsed = frameworkCallSchema.safeParse(
            target.record
              ? {
                  tool: 'rows.update',
                  tableId: target.tableId,
                  expectedAppliedRevision: target.revision,
                  recordId: target.record.id,
                  expectedToken: target.record.token,
                  values: target.values,
                }
              : {
                  tool: 'rows.create',
                  tableId: target.tableId,
                  expectedAppliedRevision: target.revision,
                  values: target.values,
                },
          );
          if (!parsed.success)
            throw new TaskToolError(
              'invalid-values',
              `The task values are not valid: ${z.prettifyError(parsed.error)}. Use field IDs and value shapes from tasks.get.`,
            );
          taskRowCalls.add(parsed.data);
          if (call.tool !== 'tasks.assign' && call.attachments?.length)
            taskRowAttachments.set(parsed.data, call.attachments);
          const written = await invokeWithSources(context, parsed.data);
          const rowId = target.record?.id ?? context.callId;
          const key = await read(async tx => {
            const tasks = await readableTasks(tx, actor);
            const number = await taskNumberOf(tx, tasks.tableId, rowId);
            const record = number !== null ? await readRecord(tx, tasks.generation, rowId) : null;
            if (record && call.tool === 'tasks.create' && context.origin?.conversationId) {
              const conv = (
                await tx.client.query<{ kind: string }>(
                  `SELECT kind FROM ${relation(tx, 'tf_conversations')} WHERE id=$1`,
                  [context.origin.conversationId],
                )
              ).rows[0];
              if (conv?.kind === 'private') {
                const assignee = record.values[taskFields.assignee];
                await markTaskPrivate(tx, {
                  tableId: tasks.tableId,
                  rowId,
                  ownerMembershipId: actor.membershipId,
                  originConversationId: context.origin.conversationId,
                  assigneeMembershipId:
                    assignee?.kind === 'actor' &&
                    assignee.actor.type === 'member' &&
                    (await mayShareTask(tx, actor, tasks.tableId))
                      ? assignee.actor.id
                      : null,
                });
              }
              await recordTaskOrigin(tx, {
                tableId: tasks.tableId,
                rowId,
                conversationId: context.origin.conversationId,
                creatorMembershipId: actor.membershipId,
              });
            }
            return record && number !== null ? formatTaskKey(number) : null;
          });
          const result: Record<string, unknown> = {
            ...(written.result && typeof written.result === 'object' ? written.result : { result: written.result }),
            ...(key && { key }),
          };
          if (call.tool === 'tasks.create' && call.reminder) {
            const assignee = call.assignee?.startsWith('member:') ? call.assignee.slice('member:'.length) : null;
            if (!key)
              result.reminder = {
                error: 'reminder-not-set',
                instruction: 'Set the reminder with tasks.remind once the task exists.',
              };
            else if (!assignee)
              result.reminder = { error: 'reminder-target', instruction: 'A reminder needs a person assignee.' };
            else
              result.reminder = await rowWork
                .createReminder(workspaceId, actor.userId, target.tableId, rowId, {
                  membershipId: assignee,
                  ...call.reminder,
                })
                .then(
                  reminders => ({ set: true, reminders: reminders.reminders.filter(item => item.status === 'active') }),
                  error => failure(error).result,
                );
          }
          return { result, sources: written.sources };
        }
        case 'tasks.comment':
        case 'tasks.remind': {
          const task = await read(async tx => {
            const found = await taskOfKey(tx, actor, call.key);
            return {
              tableId: found.tableId,
              rowId: found.record.id,
              key: found.key,
              revision: found.generation.revision,
              assignee: (() => {
                const value = found.record.values[taskFields.assignee];
                return value?.kind === 'actor' && value.actor.type === 'member' ? value.actor.id : null;
              })(),
            };
          });
          const sources: SourceDependency[] = [{ kind: 'table-rows', tableId: task.tableId, revision: task.revision }];
          const isUntrusted = (await untrusted()) && !(await isAutoWorkspace(runtime, workspaceId, actor));
          if (!origin && call.tool === 'tasks.comment' && call.attachments?.length)
            throw new TaskToolError(
              'attachments-unavailable',
              'Chat attachments can only be attached from a conversation.',
            );
          if (origin && call.tool === 'tasks.comment' && (call.attachments?.length || isUntrusted)) {
            if (call.attachments?.length && !isUntrusted) {
              const applied = await autoPolicyWrite(runtime, deps.privateBud, context, async (_bound, tx) => {
                const existing = await tx.client.query(
                  `SELECT 1 FROM ${relation(tx, 'tf_row_thread_items')} WHERE id=$1`,
                  [context.callId],
                );
                if (!existing.rowCount) {
                  const attachmentIds = await borrowChatAttachments(
                    tx,
                    actor,
                    origin.conversationId,
                    task.tableId,
                    call.attachments!,
                  );
                  await postComment(
                    tx,
                    actor,
                    task.tableId,
                    task.rowId,
                    { body: call.body, mentions: call.mentions ?? [], attachmentIds },
                    { agentId: context.agentId ?? null, typed: false },
                    context.callId,
                  );
                }
                return { key: task.key, posted: true, decision: 'workspace-policy' };
              });
              if (applied && 'result' in applied) return { result: applied.result, sources };
            }
            const draftSources = [...origin.sources, ...(origin.files ?? [])];
            const turnAudience = draftSources.some(source => source.kind === 'shared-slack-turn')
              ? slack?.(runtime).turnAudience
              : undefined;
            if (
              draftSources.some(source => unreviewableSourceKinds.has(source.kind)) ||
              (!turnAudience && draftSources.some(source => source.kind === 'shared-slack-turn'))
            )
              return {
                result: {
                  error: 'review-unavailable',
                  instruction:
                    'Nothing was changed. This comment cannot be reviewed here. Ask the person to post it on the task.',
                },
                sources: [],
              };
            const result = await createAuthoringDrafts(runtime, undefined, undefined, undefined, turnAudience).propose(
              workspaceId,
              actor,
              context.callId,
              { ...origin, sources: draftSources },
              {
                kind: 'task-comment',
                input: {
                  tableId: task.tableId,
                  rowId: task.rowId,
                  key: task.key,
                  body: call.body,
                  mentions: call.mentions ?? [],
                  attachments: call.attachments ?? [],
                },
              },
            );
            return { result, sources };
          }
          if (isUntrusted)
            return {
              result: {
                error: 'review-unavailable',
                instruction:
                  'Nothing was changed. This chat used outside content, so task comments and reminders are unavailable here. Ask the person to make the change on the task.',
              },
              sources: [],
            };
          if (call.tool === 'tasks.comment') {
            await rowWork.comment(
              workspaceId,
              actor.userId,
              task.tableId,
              task.rowId,
              {
                body: call.body,
                mentions: call.mentions ?? [],
              },
              { id: context.callId, agentId: context.agentId ?? null },
            );
            return { result: { key: task.key, posted: true }, sources };
          }
          if (call.action === 'cancel') {
            if (!call.reminderId)
              throw new TaskToolError('reminder-required', 'Give the reminderId from tasks.get to cancel.');
            await rowWork.cancelReminder(workspaceId, actor.userId, task.tableId, task.rowId, call.reminderId);
            return { result: { key: task.key, cancelled: call.reminderId }, sources };
          }
          const membershipId = call.membershipId ?? task.assignee;
          if (!membershipId || !call.schedule)
            throw new TaskToolError(
              'reminder-input',
              'Give a schedule, and a membershipId when the task has no person assignee.',
            );
          const reminders = await rowWork.createReminder(workspaceId, actor.userId, task.tableId, task.rowId, {
            membershipId,
            schedule: call.schedule,
            ...(call.timeZone && { timeZone: call.timeZone }),
          });
          return {
            result: {
              key: task.key,
              set: true,
              reminders: reminders.reminders.filter(item => item.status === 'active'),
            },
            sources,
          };
        }
      }
    } catch (error) {
      return failure(error);
    }
  }

  return {
    importedSkillPackages,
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
  };
}
