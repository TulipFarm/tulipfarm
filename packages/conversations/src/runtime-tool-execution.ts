import { API_CALL_LIMITS } from '@tulipfarm/api-calls/contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { closeUnavailableDraft } from './activity.ts';
import { createConversationRequests } from './requests.ts';
import { presentChoiceSchema } from './request-contracts.ts';
import { z } from 'zod';
import { defaultCallTimeoutMs } from '@tulipfarm/config/timeouts';
import {
  privateQuestionActivity,
  storedToolPresentation,
  tableProposalSupersededCondition,
  teamChoiceActivity,
} from './tool-activity-history.ts';
import { toolOutcomeStatus, toolPresentation } from './tool-activity.ts';
import {
  AccessDenied,
  ProjectAudienceDenied,
  SourceAuthorizationUnavailable,
  TurnSuperseded,
  currentMember,
  deferRemoteSourceChecks,
  flushDeferredRemoteSourceChecks,
  lockAuthorization,
  uuidSchema,
  toolFailure,
  type AuthorizationTransaction,
} from '@tulipfarm/access';

import { explainedDenial } from './explained-denials.ts';
import { afterCommit, afterCommitMark, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { chatToolCallLimit } from './contracts.ts';
import { notifyConversationTool } from './event-publisher.ts';
import { conversationResultSchema, mergeSources, type SourceDependency } from './results.ts';
import { turnRequester } from './turn-requester.ts';
import {
  requireFileSources,
  requireGitHubSources,
  requireGoogleFileSources,
  requireGoogleSources,
  requireKnowledgeSources,
  requireWorkflowSources,
  requireResultSources,
  requireReplyMcpSources,
  requireChatReviewSources,
} from './source-access.ts';
import { type FileSource } from './file-references.ts';

import { readPersonalMemoryContext } from './personal-memory.ts';

import { isCalendarReadCall } from '@tulipfarm/google-workspace/calendar-events';
import { errorType, log, observeChatTool, sourceKinds, toolFailureLogged } from '@tulipfarm/observability';

import {
  ExternalActionWaiting,
  apiCallWaitSchema,
  changed,
  codingRunWaitSchema,
  conversationToolNameAllowed,
  failureFallbacks,
  head,
  inactiveReplyDenial,
  mcpWaitSchema,
  namedTeamChoices,
  ownerTeamChoices,
  requireProjectAudience,
  protectedOutputSchema,
  canRetryRolledBackWrite,
  enrollmentRepairId,
  rolledBackWriteResult,
  readableDrafts,
  renewConversationReplyLease,
  retryableDatabaseConflict,
  runAuthorizedTransaction,
  skillFailure,
  staged,
  table,
  toolHeartbeatMs,
  type ConversationPlanning,
  type ConversationReply,
  type ConversationRuntime,
  type ConversationSecrets,
  type ConversationToolContext,
  type ExternalConversationContext,
  type ReplyFence,
  type ResumeApiCall,
  type ResumeCodingRun,
  type RootConversation,
  type RuntimeTransaction,
  type RuntimeTransactionRunner,
} from './runtime-helpers.ts';
import type { TurnContext } from './runtime-context.ts';
import { readOnlyTool, repairableToolFailure, retryToolRead } from './tool-errors.ts';
import { turnToolRecovery } from './tool-recovery.ts';

const boundTransactionScope = new AsyncLocalStorage<{ tx: RuntimeTransaction; queue: Promise<unknown> }>();

export function createTurnToolExecutor(deps: {
  runtime: ConversationRuntime;
  transaction: RuntimeTransactionRunner;
  root: (tx: RuntimeTransaction, work: ReplyFence) => Promise<RootConversation | null>;
  externalContext?: ExternalConversationContext | undefined;
  planning?: ConversationPlanning | undefined;
  secrets?: ConversationSecrets | undefined;
  resumeApiCall?: ResumeApiCall | undefined;
  resumeCodingRun?: ResumeCodingRun | undefined;
  fence: ReplyFence;
  source: TurnContext;
  durable: boolean;
  interactiveChat: boolean;
  inheritedSources: SourceDependency[];
  changedKnowledge: Set<string>;
  unchangedKnowledge: (list: SourceDependency[]) => SourceDependency[];
  fileSources: FileSource[];
}) {
  const {
    runtime,
    transaction,
    root,
    externalContext,
    planning,
    secrets,
    resumeApiCall,
    resumeCodingRun,
    fence,
    source,
    durable,
    interactiveChat,
    inheritedSources,
    changedKnowledge,
    unchangedKnowledge,
    fileSources,
  } = deps;
  let calls = source.priorTools.length;
  let apiCalls = source.priorTools.filter(call => call.tool === 'api.request').length;
  let memoryUsed = false;
  const preloadedPersonalMemory = async () => {
    if (source.personalMemory?.content && !memoryUsed) {
      memoryUsed = true;
      inheritedSources.push({ kind: 'personal-memory', membershipId: source.requester.membershipId });
    }
    return source.personalMemory;
  };
  const earlierProposals =
    source.tableProposals.filter(proposal => proposal.status === 'pending').length +
    source.openGoogleProposals.filter(proposal => !proposal.approved).length;
  const waitingCards = () =>
    transaction(fence.workspaceId, async tx => {
      const drafts = await readableDrafts(tx, fence, source.requester);
      return drafts.readable + earlierProposals;
    });
  const requestCards = (ids: readonly string[]) =>
    transaction(fence.workspaceId, async tx => {
      const row = (
        await tx.client.query<{ drafts: number; uncounted: number }>(
          `SELECT (SELECT count(*)::int FROM ${table(tx, 'tf_chat_authoring_drafts')} d WHERE d.id=ANY($1::uuid[]) AND d.membership_id=$2
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_chat_authoring_decisions')} c WHERE c.draft_id=d.id)) AS drafts,
          (SELECT count(*)::int FROM ${table(tx, 'tf_table_proposals')} p WHERE p.id=ANY($1::uuid[]) AND p.membership_id=$2 AND p.expires_at>clock_timestamp()
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_table_proposal_decisions')} c WHERE c.proposal_id=p.id)
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_table_proposal_controls')} c WHERE c.proposal_id=p.id AND c.operation='cancel')
            AND NOT ${tableProposalSupersededCondition(name => table(tx, name))})
          +(SELECT count(*)::int FROM ${table(tx, 'tf_google_proposals')} p WHERE p.id=ANY($1::uuid[]) AND p.membership_id=$2 AND p.expires_at>clock_timestamp()
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_google_decisions')} c WHERE c.proposal_id=p.id))
          +(SELECT count(*)::int FROM ${table(tx, 'tf_github_batches')} p WHERE p.id=ANY($1::uuid[]) AND p.membership_id=$2 AND p.expires_at>clock_timestamp()
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_github_batch_decisions')} c WHERE c.batch_id=p.id))
          +(SELECT count(*)::int FROM ${table(tx, 'tf_api_calls')} p WHERE p.id=ANY($1::uuid[]) AND p.membership_id=$2 AND p.status='awaiting-approval' AND p.expires_at>clock_timestamp())
          +(SELECT count(*)::int FROM ${table(tx, 'tf_skill_imports')} p WHERE p.id=ANY($1::uuid[]) AND p.membership_id=$2 AND p.status IN ('pending-review','reviewing','ready') AND p.expires_at>clock_timestamp()) AS uncounted`,
          [ids.filter(id => uuidSchema.safeParse(id).success), source.requester.membershipId],
        )
      ).rows[0]!;
      return { open: row.drafts + row.uncounted, uncounted: row.uncounted };
    });
  const waitingRowCards = () =>
    transaction(fence.workspaceId, async tx =>
      (
        await tx.client.query<{ table: string | null; input: unknown }>(
          `SELECT g.definition->>'label' AS table, d.proposal->'input' AS input FROM ${table(tx, 'tf_chat_authoring_drafts')} d
            LEFT JOIN ${table(tx, 'tf_table_generations')} g ON g.table_id::text=d.proposal->'input'->>'tableId' AND g.state='active'
            WHERE d.conversation_id=$1 AND d.membership_id=$2 AND d.user_id=$3 AND d.turn_id<>$4 AND d.proposal->>'kind'='row'
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_chat_authoring_decisions')} c WHERE c.draft_id=d.id)
            ORDER BY d.created_at DESC LIMIT 3`,
          [fence.conversationId, source.requester.membershipId, source.requester.userId, fence.turnId],
        )
      ).rows.flatMap(row => (row.table ? [{ table: row.table, input: row.input }] : [])),
    );
  const currentPersonalMemory = () =>
    staged('memory', () =>
      transaction(fence.workspaceId, async tx => {
        const chat = await root(tx, fence);
        const turn = await head(tx, fence.conversationId);
        if (
          !chat ||
          !turn ||
          turn.id !== fence.turnId ||
          turn.generation !== fence.generation ||
          turn.attempt_epoch !== fence.epoch ||
          turn.status !== 'processing' ||
          !turn.lease_live
        )
          throw new AccessDenied();
        if (chat.project_id || chat.slack || chat.context) return undefined;
        await requireGitHubSources(tx, chat.requester, inheritedSources);
        await requireGoogleSources(tx, chat.requester, inheritedSources);
        await requireKnowledgeSources(tx, chat.requester, inheritedSources);
        await requireGoogleFileSources(tx, chat.requester, inheritedSources);
        await requireFileSources(tx, chat.requester, fileSources);
        await requireReplyMcpSources(tx, chat.requester, fence.conversationId, inheritedSources);
        flushDeferredRemoteSourceChecks();
        const memory = await readPersonalMemoryContext(tx, chat.requester, source.currentMessage.text, chat.agent_id);
        if (memory?.content)
          afterCommit(tx.client, () => {
            inheritedSources.push({ kind: 'personal-memory', membershipId: chat.requester.membershipId });
          });
        return memory;
      }),
    );
  const recovery = turnToolRecovery(planning?.readOnlyCall);
  const repairId = enrollmentRepairId(source.executionSteps);
  for (const receipt of source.priorTools) {
    if (repairId && receipt.id === repairId && receipt.status === 'blocked' && receipt.tool === 'agents.draft')
      continue;
    const step = source.executionSteps.find(step => step.call_id === receipt.id);
    if (step && canRetryRolledBackWrite(source.continued, step)) continue;
    recovery.restore(receipt.tool, receipt.status, step?.call, step?.output);
  }
  const runTool = async (stop: unknown, ...args: Parameters<Parameters<ConversationReply>[0]['executeTool']>) => {
    const [name, external, operation, dependencies = [], call, activity, narration, beforeRun] = args;
    let insideWrite = false;
    let awaitingCommit = false;
    if (name === 'api.request' && apiCalls++ >= API_CALL_LIMITS.callsPerScope)
      return {
        result: {
          status: 'failed',
          code: 'call-limit',
          message:
            'I stopped after 50 API calls, the limit for one request. Some work may not be finished. Ask me to continue.',
        },
        sources: [],
      };
    const leaseMs = name.startsWith('knowledge.') ? defaultCallTimeoutMs + 60_000 : 60_000;
    const captureOutput =
      durable ||
      name === 'present.choice' ||
      name === 'secrets.request' ||
      name === 'secrets.list' ||
      name === 'agents.delegate' ||
      name === 'followups.schedule' ||
      name === 'followups.notify' ||
      [
        'rows.list',
        'rows.create',
        'rows.create.batch',
        'rows.update',
        'rows.update.batch',
        'tasks.create',
        'tasks.update',
        'tasks.assign',
      ].includes(name) ||
      (interactiveChat &&
        (isCalendarReadCall(name, call) ||
          name === 'web.fetch' ||
          name === 'web.search' ||
          name === 'api.request' ||
          name === 'files.create'));
    const currentSources = conversationResultSchema.shape.sources.parse(dependencies);
    const toolCallLimit = source.toolCallLimit ?? chatToolCallLimit;
    if (++calls > toolCallLimit || !conversationToolNameAllowed(name))
      throw Object.assign(new Error('conversation-tool-unavailable'), { code: 'tool-unavailable' });
    const callId = randomUUID();
    const toolStarted = performance.now();
    let sequence = calls;
    let sequenceReserved = false;
    async function guarded<T>(
      action: (tx: RuntimeTransaction, context: ConversationToolContext) => Promise<T>,
      mode: 'read' | 'write' = 'read',
      maxConflictRetries?: number,
    ) {
      const execute = async (tx: RuntimeTransaction) => {
        const chat = await root(tx, fence);
        const turn = await head(tx, fence.conversationId);
        if (
          !chat ||
          !turn ||
          turn.id !== fence.turnId ||
          turn.generation !== fence.generation ||
          turn.attempt_epoch !== fence.epoch ||
          turn.status !== 'processing' ||
          !turn.lease_live
        )
          throw await inactiveReplyDenial(tx, fence.turnId);
        if (chat.slack) await requireResultSources(tx, chat.requester, fence.conversationId, currentSources);
        await requireGitHubSources(tx, chat.requester, [...inheritedSources, ...currentSources]);
        await requireGoogleSources(tx, chat.requester, [...inheritedSources, ...currentSources]);
        await requireKnowledgeSources(tx, chat.requester, unchangedKnowledge([...inheritedSources, ...currentSources]));
        await requireGoogleFileSources(tx, chat.requester, inheritedSources);
        await requireFileSources(tx, chat.requester, fileSources);
        await requireReplyMcpSources(tx, chat.requester, fence.conversationId, [
          ...inheritedSources,
          ...currentSources,
        ]);
        if (chat.context && externalContext) await externalContext(tx, fence, currentSources);
        flushDeferredRemoteSourceChecks();
        if (!sequenceReserved) {
          sequence = Number(
            (
              await tx.client.query(
                `SELECT COALESCE(max(sequence),0)+1 AS sequence FROM ${table(tx, 'tf_conversation_tool_calls')} WHERE turn_id=$1`,
                [fence.turnId],
              )
            ).rows[0]?.sequence,
          );
        }
        if (
          (
            await tx.client.query(
              `SELECT 1 FROM ${table(tx, 'tf_conversation_tool_calls')} WHERE turn_id = $1 AND sequence = $2 AND id <> $3`,
              [fence.turnId, sequence, callId],
            )
          ).rowCount
        )
          throw new AccessDenied();
        let savepointSeq = 0;
        const topLevelScope = { tx, queue: Promise.resolve() as Promise<unknown> };
        const runBound = async <R>(
          workspace: string,
          range: { minimum: number; maximum: number },
          nested: (tx: RuntimeTransaction) => Promise<R>,
        ): Promise<R> => {
          if (workspace !== fence.workspaceId || tx.commonVersion < range.minimum || tx.commonVersion > range.maximum)
            throw new AccessDenied();
          if (chat.slack) await requireResultSources(tx, chat.requester, fence.conversationId, currentSources);
          if (chat.context && externalContext) await externalContext(tx, fence, currentSources);
          const savepoint = `tf_bound_tx_${++savepointSeq}`;
          await tx.client.query(`SAVEPOINT ${savepoint}`);
          const queued = afterCommitMark(tx.client);
          try {
            const childScope = { tx, queue: Promise.resolve() as Promise<unknown> };
            const value = await boundTransactionScope.run(childScope, () => nested(tx));
            await tx.client.query(`RELEASE SAVEPOINT ${savepoint}`);
            return value;
          } catch (error) {
            await tx.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => undefined);
            await tx.client.query(`RELEASE SAVEPOINT ${savepoint}`).catch(() => undefined);
            queued.drop();
            throw error;
          }
        };
        const bound: ConversationRuntime = {
          transaction: (workspace, range, nested) => {
            const active = boundTransactionScope.getStore();
            const parent = active?.tx === tx ? active : topLevelScope;
            const next = parent.queue.then(() => runBound(workspace, range, nested));
            parent.queue = next.catch(() => undefined);
            return next;
          },
        };
        const result = await action(tx, {
          runtime: bound,
          workspaceId: fence.workspaceId,
          actor: chat.requester,
          callId,
          origin: {
            conversationId: fence.conversationId,
            ...(source.operation && { previousTableId: source.operation.facts.tableId }),
            turnId: fence.turnId,
            generation: fence.generation,
            epoch: fence.epoch,
            sources: mergeSources([...inheritedSources, ...currentSources]),
            files: fileSources,
          },
        });
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET lease_until = clock_timestamp() + $2*interval '1 millisecond' WHERE id = $1 AND status='processing'`,
          [fence.turnId, leaseMs],
        );
        return result;
      };
      return transaction(fence.workspaceId, execute, mode, maxConflictRetries);
    }
    async function receipt(
      tx: AuthorizationTransaction & { commonVersion: number },
      status: 'running' | 'completed' | 'blocked' | 'failed',
      note?: { status?: 'completed'; detail: string },
    ) {
      const label = [
        ...(
          await storedToolPresentation(
            tx,
            await turnRequester(tx, fence.conversationId, fence.turnId),
            name,
            call,
            activity,
            callId,
          )
        ).label,
      ]
        .slice(0, 120)
        .join('');
      const stored = tx.commonVersion >= 23 ? narration : undefined;
      const saved = await tx.client.query(
        `INSERT INTO ${table(tx, 'tf_conversation_tool_calls')} (id, conversation_id, turn_id, tool, status, sequence${stored === undefined ? '' : ', narration'}${label === undefined ? '' : ', activity'}) VALUES ($1,$2,$3,$4,$5,$6${stored === undefined ? '' : ',$7'}${label === undefined ? '' : `,$${stored === undefined ? 7 : 8}`}) ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status WHERE ${table(tx, 'tf_conversation_tool_calls')}.status = 'running' RETURNING id`,
        [
          callId,
          fence.conversationId,
          fence.turnId,
          name,
          status,
          sequence,
          ...(stored === undefined ? [] : [stored]),
          ...(label === undefined ? [] : [label]),
        ],
      );
      if (!saved.rowCount) throw new Error('tool-receipt-terminal');
      afterCommit(tx.client, () => {
        sequenceReserved = true;
      });
      await notifyConversationTool(tx, {
        workspaceId: fence.workspaceId,
        conversationId: fence.conversationId,
        turnId: fence.turnId,
        generation: fence.generation,
        epoch: fence.epoch,
        id: callId,
        tool: name,
        sequence,
        status,
        ...(note ? { ...(note.status ? { activityStatus: note.status } : {}), activityDetail: note.detail } : {}),
        presentation: toolPresentation(name, name === 'api.request' ? call : undefined),
      });
      await changed(tx, fence);
      if ((captureOutput || interactiveChat) && call !== undefined)
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_conversation_execution_steps')} (call_id,turn_id,call,sources) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
          [
            callId,
            fence.turnId,
            JSON.stringify(call),
            JSON.stringify(mergeSources(unchangedKnowledge([...inheritedSources, ...currentSources]))),
          ],
        );
    }
    async function saveOutput(tx: AuthorizationTransaction, output: unknown, rolledBack = false) {
      const protectedOutput = protectedOutputSchema.safeParse(output);
      const knowledgeChange =
        name.startsWith('knowledge.') &&
        protectedOutput.success &&
        z.object({ status: z.literal('applied'), documentId: uuidSchema }).safeParse(protectedOutput.data.result);
      if (knowledgeChange && knowledgeChange.success) {
        const documentId = knowledgeChange.data.documentId;
        afterCommit(tx.client, () => {
          changedKnowledge.add(documentId);
          const kept = unchangedKnowledge(inheritedSources);
          inheritedSources.splice(0, inheritedSources.length, ...kept);
        });
      }
      if (protectedOutput.success) {
        const requester = await turnRequester(tx, fence.conversationId, fence.turnId);
        await requireGoogleSources(tx, requester, protectedOutput.data.sources);
        await requireKnowledgeSources(tx, requester, protectedOutput.data.sources);
        await requireWorkflowSources(tx, requester, protectedOutput.data.sources);
        const retainedSources = protectedOutput.data.sources.filter(
          source =>
            source.kind === 'google-integration' ||
            source.kind === 'knowledge-document' ||
            source.kind === 'workflow-definition' ||
            source.kind === 'workflow-provider',
        );
        if (retainedSources.length > 0)
          afterCommit(tx.client, () => {
            inheritedSources.push(...retainedSources);
          });
      }
      if ((captureOutput || (interactiveChat && protectedOutput.success)) && call !== undefined) {
        const parsed = protectedOutputSchema.parse(output);
        const stored = JSON.stringify(rolledBack ? { ...parsed, rolledBack: true } : parsed);
        if (Buffer.byteLength(stored) > 2 * 1024 * 1024) throw new Error('tool-result-limit');
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_execution_steps')} SET output=$2 WHERE call_id=$1 AND output IS NULL`,
          [callId, stored],
        );
      }
    }
    try {
      if (source.planningMode && !planning?.allowsResearch(name, call)) {
        const output = {
          result: {
            error: 'plan-only',
            instruction:
              'Plan mode permits research and a plan-only draft, not business writes, business drafts, activation, or dispatch. Save the plan and wait for an explicit Start action.',
          },
          sources: [],
        };
        await guarded(async tx => {
          await receipt(tx, 'blocked');
          await saveOutput(tx, output);
        });
        return output;
      }
      if (stop)
        return await guarded(async tx => {
          await planning?.authorizeTool?.(tx, fence, name, callId, call);
          return { result: stop, sources: [] };
        }, 'read');
      if (name === 'present.choice') {
        if (!interactiveChat || external) throw new AccessDenied();
        const choice = presentChoiceSchema.parse(call);
        await guarded(async (tx, context) => {
          const offered = choice.from ? await ownerTeamChoices(tx, context.actor) : choice.choices;
          if (!offered || offered.length < 2) throw new AccessDenied();
          const choices = choice.from ? offered : await namedTeamChoices(tx, context.actor, offered, choice.prompt);
          if (source.project)
            await requireProjectAudience(tx, source.project.projectId, fence.conversationId, [
              ...context.origin.sources,
              ...fileSources,
            ]);
          await receipt(tx, 'running');
          const request = await createConversationRequests(context.runtime).createForChat(
            fence,
            {
              producerId: callId,
              prompt: choice.prompt,
              answerSchema: {
                kind: 'choices',
                choices,
                multiple: false,
                allowText: true,
                ...((choice.searchable || choice.from) && { searchable: true }),
              },
            },
            mergeSources([...context.origin.sources, ...fileSources]),
          );
          await receipt(tx, 'completed');
          await saveOutput(tx, {
            result: request,
            sources: mergeSources([...context.origin.sources, ...fileSources]),
          });
        });
        throw new ExternalActionWaiting();
      }
      if (name === 'secrets.request' || name === 'secrets.list') {
        if (!interactiveChat || external || source.project || !secrets?.enabled()) throw new AccessDenied();
        if (name === 'secrets.list')
          return await guarded(async (tx, context) => {
            await receipt(tx, 'running');
            const output = {
              result: await secrets.list(tx, context.actor.membershipId, fence.conversationId),
              sources: [],
            };
            await receipt(tx, 'completed');
            await saveOutput(tx, output);
            return output;
          });
        const prepared = secrets.prepare(call);
        if (!prepared.ok) {
          const output = { result: prepared.result, sources: [] };
          await guarded(async tx => {
            await receipt(tx, 'failed');
            await saveOutput(tx, output);
          });
          return output;
        }
        if (secrets.preflight) {
          const check = await guarded(async (tx, context) =>
            secrets.preflight!(tx, {
              workspaceId: fence.workspaceId,
              conversationId: fence.conversationId,
              turnId: fence.turnId,
              membershipId: context.actor.membershipId,
              request: prepared.request,
            }),
          );
          if (!check.ok) {
            const output = { result: check.result, sources: [] };
            await guarded(async tx => {
              await receipt(tx, 'failed');
              await saveOutput(tx, output);
            });
            return output;
          }
        }
        await guarded(async (tx, context) => {
          await receipt(tx, 'running');
          const secretRequestId = randomUUID();
          const request = await createConversationRequests(context.runtime).createForChat(
            fence,
            {
              producerId: callId,
              prompt: prepared.prompt,
              answerSchema: { kind: 'secrets', secretRequestId },
            },
            context.origin.sources,
          );
          const result = await secrets.create(tx, {
            id: secretRequestId,
            membershipId: context.actor.membershipId,
            origin: {
              kind: 'chat',
              conversationId: fence.conversationId,
              turnId: fence.turnId,
              conversationRequestId: request.requestId,
            },
            request: prepared.request,
          });
          await receipt(tx, 'completed');
          await saveOutput(tx, { result, sources: [] });
        });
        throw new ExternalActionWaiting();
      }
      if (external) {
        const context = await guarded(async (tx, context) => {
          await receipt(tx, 'running');
          await planning?.authorizeTool?.(tx, fence, name, callId, call);
          const guardedRuntime: ConversationRuntime = {
            transaction: async (workspace, range, action) =>
              runAuthorizedTransaction(
                lockMode =>
                  deferRemoteSourceChecks(() =>
                    runtime.transaction(workspace, range, async current => {
                      if (workspace !== fence.workspaceId) throw new AccessDenied();
                      await lockAuthorization(current, lockMode);
                      const chat = await root(current, fence);
                      if (!chat) throw new AccessDenied();
                      await renewConversationReplyLease(current, fence, leaseMs);
                      if (chat.slack)
                        await requireResultSources(current, chat.requester, fence.conversationId, currentSources);
                      if (name !== 'github.personal.execute')
                        await requireGitHubSources(current, chat.requester, [...inheritedSources, ...currentSources]);
                      await requireGoogleSources(current, chat.requester, [...inheritedSources, ...currentSources]);
                      await requireKnowledgeSources(
                        current,
                        chat.requester,
                        unchangedKnowledge([...inheritedSources, ...currentSources]),
                      );
                      await requireGoogleFileSources(current, chat.requester, [...inheritedSources, ...fileSources]);
                      await requireReplyMcpSources(current, chat.requester, fence.conversationId, [
                        ...inheritedSources,
                        ...currentSources,
                      ]);
                      if (chat.context && externalContext) await externalContext(current, fence, currentSources);
                      await planning?.authorizeTool?.(current, fence, name, callId, call);
                      flushDeferredRemoteSourceChecks();
                      return action(current);
                    }),
                  ),
                'read',
                0,
              ),
          };
          return { ...context, runtime: guardedRuntime };
        });
        const live = new AbortController();
        let beating = false;
        const heartbeat = setInterval(() => {
          if (beating || live.signal.aborted) return;
          beating = true;
          context.runtime
            .transaction(fence.workspaceId, commonCompatibility, async () => {})
            .catch(error => {
              if (error instanceof AccessDenied) live.abort(error);
            })
            .finally(() => {
              beating = false;
            });
        }, toolHeartbeatMs);
        heartbeat.unref?.();
        const result = await retryToolRead(
          name,
          async () => {
            live.signal.throwIfAborted();
            return observeChatTool(() => operation({ ...context, signal: live.signal }));
          },
          true,
        ).finally(() => clearInterval(heartbeat));
        const mcp = mcpWaitSchema.safeParse(result);
        if (mcp.success) {
          if (!source.durable || mcp.data.result.actionId !== callId || name !== 'mcp.call') throw new AccessDenied();
          await guarded(async tx => {
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='mcp-action-waiting' WHERE id=$1`,
              [fence.turnId],
            );
            await changed(tx, fence, true);
          });
          throw new ExternalActionWaiting();
        }
        const apiCall = apiCallWaitSchema.safeParse(result);
        if (apiCall.success) {
          if (!source.durable || !resumeApiCall || apiCall.data.result.callId !== callId || name !== 'api.request')
            throw new AccessDenied();
          await guarded(async tx => {
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='api-call-waiting' WHERE id=$1`,
              [fence.turnId],
            );
            await changed(tx, fence, true);
          });
          throw new ExternalActionWaiting();
        }
        const codingRun = codingRunWaitSchema.safeParse(result);
        if (codingRun.success) {
          if (!source.durable || !resumeCodingRun || codingRun.data.result.runId !== callId || name !== 'coding.run')
            throw new AccessDenied();
          await guarded(async tx => {
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='coding-run-waiting' WHERE id=$1`,
              [fence.turnId],
            );
            await changed(tx, fence, true);
          });
          throw new ExternalActionWaiting();
        }
        const slack = z
          .object({ result: z.object({ provider: z.literal('slack'), status: z.string() }) })
          .safeParse(result);
        if (slack.success && ['pending', 'retry', 'sending', 'approved'].includes(slack.data.result.status)) {
          await guarded(async tx => {
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='slack-action-waiting' WHERE id=$1`,
              [fence.turnId],
            );
            await changed(tx, fence, true);
          });
          throw new ExternalActionWaiting();
        }
        return await guarded(async tx => {
          await receipt(tx, 'completed');
          await saveOutput(tx, result);
          return result;
        });
      }
      await guarded(tx => receipt(tx, 'running'));
      await beforeRun?.();
      const toolLockMode: 'read' | 'write' =
        name === 'tables.propose' ||
        name === 'agents.draft' ||
        name === 'skills.draft' ||
        name === 'workflows.draft' ||
        name === 'rows.create' ||
        name === 'rows.create.batch' ||
        name === 'rows.update' ||
        name === 'rows.update.batch' ||
        name === 'rows.delete' ||
        name === 'tasks.create' ||
        name === 'tasks.update' ||
        name === 'tasks.assign' ||
        name === 'plan.save'
          ? 'write'
          : 'read';
      if (readOnlyTool(name)) {
        const result = await retryToolRead(
          name,
          () =>
            guarded(
              async (tx, context) => {
                await planning?.authorizeTool?.(tx, fence, name, callId, call);
                return observeChatTool(() => operation(context));
              },
              'read',
              0,
            ),
          true,
        );
        return await guarded(async tx => {
          await receipt(tx, 'completed');
          await saveOutput(tx, result);
          return result;
        });
      }
      return await guarded(async (tx, context) => {
        awaitingCommit = false;
        insideWrite = true;
        await planning?.authorizeTool?.(tx, fence, name, callId, call);
        let result = await observeChatTool(() => operation(context));
        const review = z
          .object({
            result: z.object({ draftId: uuidSchema.optional(), waitingDraftId: uuidSchema.optional() }),
          })
          .safeParse(result);
        const draftId = review.success && (review.data.result.draftId ?? review.data.result.waitingDraftId);
        if (draftId) {
          const draft = (
            await tx.client.query(
              `SELECT id,turn_id,proposal->>'kind' AS kind,sources FROM ${table(tx, 'tf_chat_authoring_drafts')} WHERE id=$1 AND conversation_id=$2 AND membership_id=$3 AND user_id=$4`,
              [draftId, fence.conversationId, context.actor.membershipId, context.actor.userId],
            )
          ).rows[0];
          try {
            if (!draft) throw new AccessDenied();
            await requireChatReviewSources(
              tx,
              context.actor,
              conversationResultSchema.shape.sources.parse(draft.sources),
              draft.kind === 'row',
            );
          } catch (error) {
            if (error instanceof SourceAuthorizationUnavailable) throw error;
            if (!(error instanceof AccessDenied)) throw error;
            if (draft)
              await closeUnavailableDraft(
                tx,
                { ...fence, turnId: uuidSchema.parse(draft.turn_id) },
                context.actor,
                draftId,
              );
            result = {
              result: {
                error: 'review-unavailable',
                ...(draft?.kind === 'row' &&
                draft.turn_id !== fence.turnId &&
                review.success &&
                review.data.result.waitingDraftId === draftId
                  ? { priorReviewClosed: true }
                  : {}),
                instruction:
                  'The review card could not be opened and is not waiting for approval. Do not point the person to it. Explain that the review failed and ask for a fresh request.',
              },
              sources: [],
            };
          }
        }
        await receipt(tx, 'completed');
        await saveOutput(tx, result);
        insideWrite = false;
        const prepared = protectedOutputSchema.safeParse(result);
        awaitingCommit =
          toolLockMode === 'write' &&
          prepared.success &&
          ['completed', 'waiting'].includes(toolOutcomeStatus(prepared.data.result, name));
        return result;
      }, toolLockMode);
    } catch (error) {
      if (error instanceof ExternalActionWaiting) throw error;
      const authoringFailure = z
        .object({
          name: z.literal('AgentError'),
          code: z.enum(['agent-table-access-unavailable', 'draft-stale', 'agent-team-assignment-required']),
          details: z
            .object({
              reason: z.enum(['requester-access-denied', 'enrolled-team-grant-incompatible', 'team-not-assignable']),
              assetId: z.uuid().optional(),
              permission: z.string().optional(),
              compatibleTeams: z.array(z.object({ id: z.uuid(), name: z.string() })),
            })
            .optional(),
        })
        .safeParse(name === 'agents.draft' && error instanceof Error ? error : null);
      const planningFailure = planning?.failure?.(error);
      const failure = repairableToolFailure(error);
      const repairableFailure =
        !(error instanceof AccessDenied) &&
        (!failure || failure.category === 'Retryable') &&
        retryableDatabaseConflict(error)
          ? readOnlyTool(name)
            ? {
                ...toolFailure('Retryable', 'tool-temporarily-unavailable'),
                retryable: false,
                instruction: 'Read retries are exhausted. Stop and explain that this step is temporarily unavailable.',
              }
            : !external
              ? toolFailure('Conflict', 'transaction-conflict')
              : failure
          : failure;
      if (name === 'mcp.call' && durable && !planningFailure) {
        await guarded(async tx => {
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_conversation_turns')} SET status=$2,lease_until=NULL,error_code=$3 WHERE id=$1`,
            [
              fence.turnId,
              error instanceof AccessDenied ? 'blocked' : 'waiting',
              error instanceof AccessDenied ? 'requester-unavailable' : 'mcp-action-waiting',
            ],
          );
          await changed(tx, fence, true);
        });
        throw new ExternalActionWaiting();
      }
      const status =
        error instanceof AccessDenied ||
        repairableFailure?.category === 'Denied' ||
        planningFailure ||
        (authoringFailure.success && authoringFailure.data.code !== 'draft-stale')
          ? 'blocked'
          : 'failed';
      const interruptedWrite =
        (insideWrite || awaitingCommit) &&
        !external &&
        status === 'failed' &&
        retryableDatabaseConflict(error) &&
        repairableFailure?.error === 'transaction-conflict';
      const recorded = await staged('tool-recovery', () =>
        guarded(async tx => {
          if (
            (
              await tx.client.query(
                `SELECT 1 FROM ${table(tx, 'tf_conversation_tool_calls')} WHERE id = $1 AND status = 'completed'`,
                [callId],
              )
            ).rowCount
          )
            throw new Error('tool-outcome-already-committed');
          await receipt(
            tx,
            status,
            authoringFailure.success && status === 'blocked'
              ? teamChoiceActivity({
                  error: authoringFailure.data.code,
                  repairable: authoringFailure.data.details?.reason !== 'requester-access-denied',
                  details: authoringFailure.data.details,
                })
              : error instanceof ProjectAudienceDenied
                ? { detail: privateQuestionActivity.detail }
                : undefined,
          );
          if (interruptedWrite)
            await saveOutput(
              tx,
              {
                result: rolledBackWriteResult,
                sources: mergeSources([...inheritedSources, ...currentSources]),
              },
              true,
            );
          return true;
        }).catch(async (denied: unknown) => {
          if (!(denied instanceof AccessDenied)) throw denied;
          await transaction(fence.workspaceId, async tx => {
            const chat = await root(tx, fence);
            const turn = await head(tx, fence.conversationId);
            if (
              !chat ||
              !turn ||
              turn.id !== fence.turnId ||
              turn.generation !== fence.generation ||
              turn.attempt_epoch !== fence.epoch ||
              turn.status !== 'processing' ||
              !turn.lease_live
            )
              throw denied;
            if (
              (
                await tx.client.query(
                  `UPDATE ${table(tx, 'tf_conversation_tool_calls')} SET status = $2 WHERE id = $1 AND status = 'running'`,
                  [callId, status],
                )
              ).rowCount
            )
              await changed(tx, fence);
          });
          return false;
        }),
      );
      if (name === 'agents.draft' && error instanceof z.ZodError)
        log('warn', 'tool', 'call_failed', {
          operation: 'chat.agent-draft-validation',
          'error.type': 'invalid-arguments',
          'error.issues': error.issues.map(issue => `${issue.path.join('.')}:${issue.code}`),
        });
      const explained = explainedDenial(error);
      const superseded = error instanceof TurnSuperseded;
      if (!toolFailureLogged(error))
        log(superseded ? 'info' : 'error', 'tool', superseded ? 'call_completed' : 'call_failed', {
          tool: name,
          runtime: 'chat',
          operation: name,
          outcome: superseded ? 'stopped' : status === 'blocked' ? 'blocked' : 'error',
          'error.type': errorType(error),
          ...(explained ? { 'error.code': explained.error } : {}),
          ...(authoringFailure.success ? { 'error.code': authoringFailure.data.code } : {}),
          ...(repairableFailure
            ? { 'error.code': repairableFailure.error, 'error.category': repairableFailure.category }
            : {}),
          ...(error instanceof z.ZodError
            ? { 'error.issues': error.issues.map(issue => `${issue.path.join('.')}:${issue.code}`) }
            : {}),
        });
      const admin =
        !planningFailure && !explained && !(error instanceof SourceAuthorizationUnavailable)
          ? await transaction(
              fence.workspaceId,
              async tx =>
                (await currentMember(tx, await turnRequester(tx, fence.conversationId, fence.turnId))).role === 'admin',
            ).catch(() => false)
          : false;
      if (admin && error instanceof AccessDenied)
        log('error', 'activity', 'call_failed', {
          operation: 'chat.admin-access-denied',
          tool: name,
          runtime: 'chat',
          outcome: 'blocked',
          'error.code': 'admin-access-denied',
          'error.type': errorType(error),
        });
      const output = {
        ...(insideWrite && recorded ? { rolledBack: true } : {}),
        result: planningFailure
          ? { error: planningFailure.code, instruction: planningFailure.instruction }
          : ((name === 'agents.draft' && error instanceof z.ZodError
              ? {
                  error: 'invalid-arguments',
                  issues: error.issues.map(({ path, code }) => ({ path, code })),
                  instruction:
                    'The draft was not created. Repair only these invalid fields and retry once. Do not repeat completed reads, delegate setup, or broaden permissions.',
                }
              : null) ??
            (authoringFailure.success
              ? {
                  error: authoringFailure.data.code,
                  repairable: authoringFailure.data.details?.reason !== 'requester-access-denied',
                  ...(authoringFailure.data.details ? { details: authoringFailure.data.details } : {}),
                  instruction:
                    authoringFailure.data.details?.reason === 'requester-access-denied'
                      ? 'The draft was not created because the requester cannot use the indicated table permission. Stop and explain the missing capability. Do not retry, change teams or grants, broaden access, or silently remove requested capabilities.'
                      : authoringFailure.data.code === 'draft-stale'
                        ? 'The draft was not created because its context changed. Refresh agents.context for the same agent, including any selected channels and triggers. For an existing agent, read its current saved revision with agents.read. Reconcile the requested changes with the current state and retry agents.draft once using the fresh version guards. Never overwrite newer changes without review.'
                        : 'The draft was not created. Refresh agents.context for the same agent and repair enrollment or scope using only its effective tableCapabilities and assignable teams, then retry agents.draft once. Do not change grants, broaden permissions, silently drop requested capabilities, or bypass a requester-access-denied result. If no compatible selection satisfies the request, explain the missing capability and stop.',
                }
              : null) ??
            skillFailure(name, error) ??
            repairableFailure ??
            explained ??
            (error instanceof SourceAuthorizationUnavailable
              ? {
                  ...toolFailure('Retryable', 'source-unavailable'),
                  error: 'source-unavailable',
                  instruction:
                    'A source this request depends on could not be verified right now, for example GitHub rate-limited or was unavailable, so the request was refused. This is not a permission denial. Tell the human the source is temporarily unavailable and do not repeat the call in this reply.',
                }
              : {
                  ...(error instanceof AccessDenied && !admin ? toolFailure('Denied', 'access-denied') : {}),
                  error: error instanceof AccessDenied ? (admin ? 'internal-error' : 'access-denied') : 'tool-failed',
                  instruction:
                    admin && error instanceof AccessDenied
                      ? 'A TulipFarm check failed unexpectedly. The requester is a workspace Admin and holds every permission, so this is a problem on our side, not missing access. Tell them plainly that this step failed because of a problem in TulipFarm and that nothing changed. Do not mention access, permissions, roles or admins, and do not repeat the call in this reply.'
                      : admin
                        ? `The tool failed for an unconfirmed reason. This is not a permission denial: the requester is a workspace Admin and holds every permission. Do not claim success, and never say or imply that they lack access, a permission or a role. Tell the requester this step failed, and do not state or guess anything it would have returned.${failureFallbacks[name] ? ` ${failureFallbacks[name]}` : ''} Check arguments and available status before a new request.`
                        : error instanceof AccessDenied
                          ? 'The request was denied. Do not claim success or bypass the denial. The error does not identify which access check failed, so do not say a missing role or permission caused it, and do not tell the requester to ask a workspace admin; the step under your reply explains what they can do.'
                          : `The tool failed for an unconfirmed reason. This is not evidence of a permission denial. Do not claim success or tell the requester they lack permissions. Tell the requester this step failed, and do not state or guess anything it would have returned.${failureFallbacks[name] ? ` ${failureFallbacks[name]}` : ''} Check arguments and available status before a new request.`,
                })),
        sources: mergeSources([...inheritedSources, ...currentSources]),
      };
      if ((captureOutput || interactiveChat) && recorded && !interruptedWrite)
        await staged('tool-recovery', () => guarded(tx => saveOutput(tx, output, insideWrite)));
      return output;
    } finally {
      if (planning?.recordToolTime)
        await transaction(fence.workspaceId, tx =>
          planning.recordToolTime!(tx, callId, performance.now() - toolStarted),
        );
    }
  };
  const executeTool: Parameters<ConversationReply>[0]['executeTool'] = (...args) =>
    staged(
      'tool',
      () => recovery.run(args[0], args[1], args[4], stop => runTool(stop, ...args)),
      error => ({
        tool: args[0],
        'source.kinds': sourceKinds([...inheritedSources, ...(args[3] ?? [])]),
        'error.type': errorType(error),
      }),
    );

  return {
    preloadedPersonalMemory,
    currentPersonalMemory,
    waitingCards,
    requestCards,
    waitingRowCards,
    executeTool,
  };
}
