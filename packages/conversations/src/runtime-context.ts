import { loadModelCatalog } from '@tulipfarm/config';

import { z } from 'zod';
import { tablePolicyReceipt } from './tool-activity-history.ts';
import { marketplacePackagesInPrompt } from '@tulipfarm/config/package-links';
import { AccessDenied, requireAgentGrant, uuidSchema } from '@tulipfarm/access';

import { toolReceiptSchema, timeZoneSchema } from './contracts.ts';
import { interruptToolReceipts } from './tool-receipts.ts';

import { conversationResultSchema, type SourceDependency } from './results.ts';
import {
  requireGitHubSources,
  requireGoogleFileSources,
  requireGoogleSources,
  requireKnowledgeSources,
  requireWorkflowSources,
  requireResultSources,
  requireReplyMcpSources,
  generatedMessageSources,
  canReadToolDetails,
  canReadTableSources,
  readableReplies,
} from './source-access.ts';
import { storedReferenceSchema } from './file-references.ts';

import { captureProjectContext, recheckProjectContext } from './projects.ts';
import { projectContextSchema, RequiredProjectContextTooLarge, type ProjectContext } from './project-context.ts';
import { readPersonalMemoryContext } from './personal-memory.ts';
import { assistantNamesInstalled, readAssistantName } from './assistant-name.ts';
import { readOutputStyle } from './output-style.ts';
import { readExecutionBudgetSettings } from '@tulipfarm/workspace-storage/execution-budgets';
import { requestedSkill, skillSources, type ChatSkills, type InvokedSkill } from './skill-invocations.ts';
import { observeChatDetail } from '@tulipfarm/observability';
import { compactCommand, compactionSnapshot, stoppedRequest, type ConversationCompactor } from './compaction.ts';
import { pinnedImageModels } from './turn-image-models.ts';
import { readableFileParts, type TurnFiles } from './turn-files.ts';

import { linkReadsInstalled, messageLinkReads, messageLinks } from './links.ts';
import {
  changed,
  executionStepSchema,
  crashedAttemptLimit,
  failTurn,
  head,
  historySchema,
  logStoppedTurn,
  modelPartText,
  needsGeneratedTitle,
  priorHistorySchema,
  readableDrafts,
  reviewCards,
  protectedOutputSchema,
  skillUnavailable,
  staged,
  table,
  type ConversationPlanning,
  type ReplyFence,
  type ResumeApiCall,
  type ResumeCodingRun,
  type ResumeMcpAction,
  type RootConversation,
  type RuntimeTransaction,
  type RuntimeTransactionRunner,
} from './runtime-helpers.ts';

const savedFile = z.object({ id: uuidSchema, name: z.string() });
const planFileSchema = z
  .object({
    result: z
      .object({ file: savedFile.optional().catch(undefined), files: z.array(savedFile).catch([]) })
      .catch({ file: undefined, files: [] }),
  })
  .transform(({ result }) => [...(result.file ? [result.file] : []), ...result.files].map(file => file.name));

export async function loadTurnContext(
  deps: {
    transaction: RuntimeTransactionRunner;
    root: (tx: RuntimeTransaction, work: ReplyFence) => Promise<RootConversation | null>;
    resumeMcp?: ResumeMcpAction | undefined;
    resumeApiCall?: ResumeApiCall | undefined;
    resumeCodingRun?: ResumeCodingRun | undefined;
    skills?: ChatSkills | undefined;
    compactor?: ConversationCompactor | undefined;
    planning?: ConversationPlanning | undefined;
    turnFiles?: TurnFiles | undefined;
  },
  fence: ReplyFence,
  previousFailure: string | undefined,
) {
  const { transaction, root, resumeMcp, resumeApiCall, resumeCodingRun, skills, compactor, planning, turnFiles } = deps;
  return staged('context', () =>
    observeChatDetail('history', () =>
      transaction(fence.workspaceId, async tx => {
        const chat = await root(tx, fence);
        if (!chat) return null;
        const turn = await head(tx, fence.conversationId);
        if (
          !turn ||
          turn.id !== fence.turnId ||
          turn.generation !== fence.generation ||
          turn.attempt_epoch !== fence.epoch ||
          turn.status !== 'processing' ||
          !turn.lease_live
        )
          return null;
        const currentMessage = historySchema.element.parse(
          (
            await tx.client.query(
              `SELECT $2::uuid AS id, 'user' AS role, $3::integer AS "acceptedSequence",
      COALESCE(string_agg(${modelPartText}, '' ORDER BY p.ordinal) FILTER (WHERE p.kind IN ('text', 'layout-action')), '') AS text
      FROM ${table(tx, 'tf_conversation_parts')} p WHERE p.conversation_id = $1 AND p.message_id = $2`,
              [fence.conversationId, turn.source_message_id, turn.accepted_sequence],
            )
          ).rows[0],
        );
        const currentGenerated = (await generatedMessageSources(tx, fence.conversationId, [currentMessage.id])).get(
          currentMessage.id,
        );
        if (
          currentGenerated &&
          !(await canReadToolDetails(
            tx,
            chat.requester,
            chat.context?.kind === 'channel'
              ? currentGenerated.filter(source => source.kind !== 'shared-slack-turn')
              : currentGenerated,
            null,
            chat.project_id ? fence.conversationId : undefined,
          ))
        )
          throw new AccessDenied();
        const managed = Boolean(compactor) && !chat.slack && !chat.context && !chat.standalone;
        const compaction = managed
          ? await compactionSnapshot(tx, fence.conversationId, fence.turnId, turn.source_message_id)
          : null;
        if (!compaction && (await compactCommand(tx, fence.conversationId, turn.source_message_id))) {
          await failTurn(tx, fence, 'compaction-unavailable');
          return null;
        }
        const turnModel = turn.responder === 'reverse-text-v1' ? loadModelCatalog().defaultModel.id : turn.responder;
        const compactionPolicy = compactor ? await compactor.policy(tx, turnModel) : null;
        const summarySources: SourceDependency[] = [];
        if (compaction?.summary)
          try {
            if (
              !(await canReadToolDetails(
                tx,
                chat.requester,
                compaction.summary.sources,
                null,
                chat.project_id ? fence.conversationId : undefined,
              ))
            )
              throw new AccessDenied();
            if (chat.project_id)
              await requireResultSources(tx, chat.requester, fence.conversationId, compaction.summary.sources);
            await requireGitHubSources(tx, chat.requester, compaction.summary.sources);
            await requireGoogleSources(tx, chat.requester, compaction.summary.sources);
            await requireReplyMcpSources(tx, chat.requester, fence.conversationId, compaction.summary.sources);
            await requireKnowledgeSources(tx, chat.requester, compaction.summary.sources);
            await requireWorkflowSources(tx, chat.requester, compaction.summary.sources);
            await requireGoogleFileSources(tx, chat.requester, compaction.summary.sources);
            summarySources.push(...compaction.summary.sources);
          } catch (error) {
            if (!(error instanceof AccessDenied)) throw error;
            compaction.summary = null;
            compaction.wording = [];
          }
        const planningContext =
          !chat.slack && !chat.context && !chat.standalone ? await planning?.context?.(tx, fence) : null;
        const requested = await requestedSkill(tx, fence.conversationId, turn.source_message_id);
        let invoked: InvokedSkill | null = null;
        if (requested) {
          if (!skills) throw new Error('conversation-skills-unavailable');
          invoked = chat.project_id
            ? null
            : await skills.resolve(tx, chat.requester, requested, !chat.slack && !chat.context);
          if (!invoked) {
            await skillUnavailable(tx, fence);
            return null;
          }
        }
        const planningSkill =
          (turn.planning_mode || planningContext) && invoked?.skillId !== 'planning'
            ? await skills?.resolve(tx, chat.requester, { skillId: 'planning', revision: 'latest' })
            : null;
        const packageSkill =
          !chat.slack &&
          !chat.context &&
          !chat.project_id &&
          invoked?.skillId !== 'package-install' &&
          marketplacePackagesInPrompt(currentMessage.text).length > 0
            ? await skills?.resolve(tx, chat.requester, { skillId: 'package-install', revision: 'latest' })
            : null;
        if (turn.planning_mode && !planningSkill && invoked?.skillId !== 'planning') {
          await skillUnavailable(tx, fence);
          return null;
        }
        const messages: z.infer<typeof historySchema> = chat.standalone
          ? []
          : priorHistorySchema
              .parse(
                (
                  await tx.client.query(
                    `WITH prior AS (
      SELECT id, source_message_id, response_message_id, accepted_sequence, status = 'cancelled' AS stopped FROM ${table(tx, 'tf_conversation_turns')}
      WHERE conversation_id = $1 AND accepted_sequence < (SELECT accepted_sequence FROM ${table(tx, 'tf_conversation_turns')} WHERE id = $2)
      AND accepted_sequence>=COALESCE((SELECT context_start FROM ${table(tx, 'tf_github_chat_selection')} WHERE conversation_id=$1),1)
      AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_conversation_parts')} c WHERE c.conversation_id=$1 AND c.message_id=source_message_id AND c.kind='compact') AND accepted_sequence>$3
    ), exchanges AS (
      SELECT source_message_id AS message_id, accepted_sequence, stopped FROM prior
      UNION ALL SELECT response_message_id, accepted_sequence, false FROM prior WHERE response_message_id IS NOT NULL
      UNION ALL SELECT r.message_id, t.accepted_sequence, false FROM prior t
        JOIN ${table(tx, 'tf_conversation_results')} r ON r.turn_id = t.id AND r.conversation_id = $1 WHERE t.stopped
      UNION ALL SELECT p.message_id, t.accepted_sequence, false FROM prior t
        JOIN ${table(tx, 'tf_internal_conversations')} i ON i.origin_turn_id = t.id AND i.origin_conversation_id = $1
        JOIN ${table(tx, 'tf_internal_publications')} p ON p.internal_id = i.id AND p.conversation_id = $1
      UNION SELECT p.message_id, t.accepted_sequence, false FROM prior t
        JOIN ${table(tx, 'tf_conversation_requests')} r ON r.turn_id = t.id AND r.conversation_id = $1
        LEFT JOIN ${table(tx, 'tf_conversation_responses')} a ON a.request_id = r.id AND a.conversation_id = $1
        JOIN ${table(tx, 'tf_conversation_parts')} p ON p.conversation_id = $1 AND (p.request_id = r.id OR p.response_id = a.id)
      UNION SELECT p.message_id, t.accepted_sequence, false FROM prior t
        JOIN ${table(tx, 'tf_conversation_approval_requests')} r ON r.turn_id = t.id AND r.conversation_id = $1
        JOIN ${table(tx, 'tf_conversation_parts')} p ON p.conversation_id = $1 AND p.approval_id = r.id
    ) SELECT m.id, CASE m.author_kind WHEN 'human' THEN 'user' ELSE 'assistant' END AS role, e.accepted_sequence AS "acceptedSequence",
      COALESCE(string_agg(${modelPartText}, '' ORDER BY p.ordinal) FILTER (WHERE p.kind IN ('text', 'layout', 'layout-action')), '') AS text, bool_or(e.stopped) AS stopped,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('table',g.definition->>'label','input',d.proposal->'input'))
        FROM ${table(tx, 'tf_chat_authoring_drafts')} d
        JOIN ${table(tx, 'tf_conversation_turns')} t ON t.id=d.turn_id AND t.response_message_id=m.id
        JOIN ${table(tx, 'tf_table_generations')} g ON g.table_id::text=d.proposal->'input'->>'tableId' AND g.state='active'
        WHERE d.conversation_id=m.conversation_id AND d.proposal->>'kind'='row'), '[]'::jsonb) AS "rowReviews"
      FROM exchanges e JOIN ${table(tx, 'tf_conversation_messages')} m ON m.id = e.message_id AND m.conversation_id = $1
      LEFT JOIN ${table(tx, 'tf_conversation_parts')} p ON p.message_id = m.id
      GROUP BY m.id, e.accepted_sequence ORDER BY e.accepted_sequence DESC, m.sequence DESC LIMIT ${compaction ? 2000 : 39}`,
                    [fence.conversationId, fence.turnId, compaction?.summary?.coveredThrough ?? 0],
                  )
                ).rows,
              )
              .map(({ stopped, ...message }) =>
                stopped ? { ...message, text: stoppedRequest(message.text) } : message,
              )
              .reverse();
        messages.push(currentMessage);
        const fileReferences = z.array(storedReferenceSchema).parse(
          (
            await tx.client.query(
              `SELECT p.kind,p.message_id AS "messageId",p.file_id AS "fileId",p.google_file AS google FROM ${table(tx, 'tf_conversation_parts')} p
      JOIN ${table(tx, 'tf_conversation_messages')} m ON m.id=p.message_id AND m.conversation_id=p.conversation_id
      WHERE p.conversation_id=$1 AND p.kind IN ('file','google-file') AND p.message_id=ANY($2::uuid[]) AND m.author_kind='human' AND m.membership_id=$3 ORDER BY m.sequence DESC,p.ordinal`,
              [fence.conversationId, messages.map(message => message.id), chat.requester.membershipId],
            )
          ).rows.map(row =>
            row.kind === 'file'
              ? { kind: row.kind, messageId: row.messageId, fileId: row.fileId }
              : { kind: row.kind, messageId: row.messageId, google: row.google },
          ),
        );
        const cleaned = new Set(compaction?.cleaned ?? []);
        const loadedReferences = fileReferences.filter(reference => !cleaned.has(reference.messageId));
        const fileParts = turnFiles
          ? await readableFileParts(
              tx,
              fence.conversationId,
              messages.map(message => message.id),
              chat.requester.membershipId,
            )
          : fileReferences;
        const unloadedFiles = fileParts.filter(part => cleaned.has(part.messageId));
        const turnFileParts = turnFiles ? fileParts.filter(part => !cleaned.has(part.messageId)) : [];
        const imageModels = turnFiles ? await pinnedImageModels(tx, fence.turnId, turnModel, turnFiles) : null;
        const links =
          turnFiles?.links && (await linkReadsInstalled(tx))
            ? {
                ...messageLinks(currentMessage.text),
                kept: await messageLinkReads(tx, fence.conversationId, currentMessage.id),
              }
            : null;
        const timeZone = timeZoneSchema
          .nullable()
          .parse(
            (
              await tx.client.query(
                `SELECT outcome->>'timeZone' AS timezone FROM ${table(tx, 'tf_conversation_commands')} WHERE conversation_id=$1 AND membership_id=$2 AND operation='send' AND outcome->>'turnId'=$3 LIMIT 1`,
                [fence.conversationId, chat.requester.membershipId, fence.turnId],
              )
            ).rows[0]?.timezone ?? null,
          );
        const priorTools = z
          .array(toolReceiptSchema)
          .parse(
            (
              await tx.client.query(
                `SELECT id,tool,status FROM ${table(tx, 'tf_conversation_tool_calls')} WHERE turn_id = $1 ORDER BY sequence`,
                [fence.turnId],
              )
            ).rows,
          );
        let project: ProjectContext | undefined;
        let agent: { id: string; name: string; instructions: string } | undefined;
        if (chat.agent_id) {
          await requireAgentGrant(tx, chat.requester, chat.agent_id, 'invoke');
          const activeAgent = z
            .object({ name: z.string(), instructions: z.string() })
            .optional()
            .parse(
              (
                await tx.client.query(
                  `SELECT d.definition->>'name' AS name, d.definition->>'instructions' AS instructions
                   FROM ${table(tx, 'tf_agents')} a
                   JOIN ${table(tx, 'tf_agent_activations')} v ON v.agent_id = a.id AND v.revoked_at IS NULL
                   JOIN ${table(tx, 'tf_agent_definitions')} d ON d.agent_id = a.id AND d.revision = v.definition_revision
                   WHERE a.id = $1 AND a.deleted_at IS NULL AND a.archived_at IS NULL AND a.enabled
                   ORDER BY v.activated_at DESC NULLS LAST, v.id DESC LIMIT 1`,
                  [chat.agent_id],
                )
              ).rows[0],
            );
          if (!activeAgent) throw new AccessDenied();
          agent = { id: chat.agent_id, name: activeAgent.name, instructions: activeAgent.instructions };
        }
        if (chat.project_id) {
          const stored = (
            await tx.client.query(`SELECT project_context FROM ${table(tx, 'tf_conversation_turns')} WHERE id=$1`, [
              fence.turnId,
            ])
          ).rows[0]?.project_context;
          if (stored) project = await recheckProjectContext(tx, projectContextSchema.parse(stored));
          else
            try {
              project = await captureProjectContext(tx, chat.requester, chat.project_id, currentMessage.text);
              await tx.client.query(`UPDATE ${table(tx, 'tf_conversation_turns')} SET project_context=$2 WHERE id=$1`, [
                fence.turnId,
                JSON.stringify(project),
              ]);
            } catch (error) {
              if (!(error instanceof RequiredProjectContextTooLarge)) throw error;
              logStoppedTurn('project-context-too-large', 'context');
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='failed',lease_until=NULL,retry_at=NULL,error_code='project-context-too-large' WHERE id=$1`,
                [fence.turnId],
              );
              await interruptToolReceipts(tx, fence.turnId, 'failed');
              await changed(tx, fence, true);
              return null;
            }
        }
        const durable =
          (turn.planning_mode ||
            Boolean(planningContext) ||
            Boolean(resumeMcp) ||
            Boolean(resumeApiCall) ||
            Boolean(resumeCodingRun) ||
            priorTools.some(call => call.tool === 'present.choice' || call.tool === 'secrets.request')) &&
          !chat.slack &&
          !chat.context;
        const resumable = priorTools.length > 0 && !chat.slack && !chat.context;
        const continued =
          resumable &&
          Boolean(
            (
              await tx.client.query(
                `SELECT 1 FROM ${table(tx, 'tf_conversation_commands')} m WHERE m.conversation_id=$1 AND m.operation='retry' AND m.outcome->>'turnId'=$2
                AND m.created_at > (SELECT max(c.created_at) FROM ${table(tx, 'tf_conversation_tool_calls')} c WHERE c.turn_id=$3)`,
                [fence.conversationId, fence.turnId, fence.turnId],
              )
            ).rowCount,
          );
        const executionSteps = resumable
          ? z.array(executionStepSchema).parse(
              (
                await tx.client.query(
                  `SELECT s.*,c.tool,c.status,
                        EXISTS (SELECT 1 FROM ${table(tx, 'tf_conversation_commands')} m WHERE m.conversation_id=$2 AND m.operation='retry'
                          AND m.outcome->>'turnId'=$3 AND m.created_at>c.created_at) AS before_retry
                      FROM ${table(tx, 'tf_conversation_execution_steps')} s JOIN ${table(tx, 'tf_conversation_tool_calls')} c ON c.id=s.call_id WHERE s.turn_id=$1 ORDER BY c.sequence`,
                  [fence.turnId, fence.conversationId, fence.turnId],
                )
              ).rows,
            )
          : [];
        const planFiles = turn.plan_id
          ? z
              .array(planFileSchema)
              .parse(
                (
                  await tx.client.query(
                    `SELECT s.output->'result' AS result FROM ${table(tx, 'tf_conversation_turns')} e
                      JOIN ${table(tx, 'tf_conversation_tool_calls')} c ON c.turn_id=e.id AND c.status='completed'
                        AND (c.tool IN ('execution.run','files.create') OR c.tool LIKE 'browser.%')
                      JOIN ${table(tx, 'tf_conversation_execution_steps')} s ON s.call_id=c.id AND s.output IS NOT NULL
                      WHERE e.conversation_id=$1 AND e.id<>$2 AND (e.plan_id=$3
                        OR e.id=(SELECT source_turn_id FROM ${table(tx, 'tf_agent_plans')} WHERE id=$3)
                        OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_agent_plan_attempts')} a WHERE a.plan_id=$3 AND a.turn_id=e.id))
                      ORDER BY e.accepted_sequence, c.sequence`,
                    [fence.conversationId, fence.turnId, turn.plan_id],
                  )
                ).rows,
              )
              .flat()
          : [];
        const crashing = !previousFailure && turn.attempts > crashedAttemptLimit;
        if (priorTools.length && (!resumable || crashing)) {
          await failTurn(tx, fence, previousFailure ?? 'reply-interrupted');
          return null;
        }
        for (const step of executionSteps) {
          if (step.tool !== 'present.choice' && step.tool !== 'secrets.request') continue;
          if (step.output === null || (step.tool === 'present.choice' && step.status !== 'completed')) continue;
          if (
            step.tool === 'secrets.request' &&
            !z
              .object({ status: z.literal('awaiting-input') })
              .safeParse(protectedOutputSchema.parse(step.output).result).success
          )
            continue;
          const request = (
            await tx.client.query(
              `SELECT r.prompt,r.answer_schema,r.status,a.answer FROM ${table(tx, 'tf_conversation_requests')} r LEFT JOIN ${table(tx, 'tf_conversation_responses')} a ON a.request_id=r.id WHERE r.turn_id=$1 AND r.producer_id=$2 AND r.internal_id IS NULL`,
              [fence.turnId, step.call_id],
            )
          ).rows[0];
          if (!request || request.status === 'pending') throw new AccessDenied();
          step.output = z.json().parse({
            result: {
              ...request,
              instruction:
                step.tool === 'secrets.request'
                  ? 'This is the member’s answer to your secret request. Use only the returned references; you never see values. If declined, cancelled or expired, do not ask for the same secret again unless the member asks.'
                  : 'This is the human response to your question, not action approval. Continue from it without repeating the question. If cancelled or expired, do not assume a choice.',
            },
            sources: protectedOutputSchema.parse(step.output).sources,
          });
        }
        const openGoogleProposals =
          chat.slack || chat.context
            ? []
            : z
                .array(z.object({ id: uuidSchema, kind: z.string(), approved: z.boolean() }))
                .parse(
                  (
                    await tx.client.query(
                      `SELECT p.id,p.operation->>'kind' AS kind,d.decision IS NOT NULL AS approved
      FROM ${table(tx, 'tf_google_proposals')} p JOIN ${table(tx, 'tf_conversation_tool_calls')} c ON c.id=p.command_id
      LEFT JOIN ${table(tx, 'tf_google_decisions')} d ON d.proposal_id=p.id LEFT JOIN ${table(tx, 'tf_google_receipts')} r ON r.proposal_id=p.id
      WHERE p.membership_id=$3 AND p.user_id=$4 AND p.expires_at>clock_timestamp() AND c.conversation_id=$1 AND c.turn_id<>$2 AND c.tool='google.propose' AND c.status='completed'
      AND r.proposal_id IS NULL AND (d.decision IS NULL OR d.decision='approve') ORDER BY p.created_at DESC,p.id DESC LIMIT 10`,
                      [fence.conversationId, fence.turnId, chat.requester.membershipId, chat.requester.userId],
                    )
                  ).rows,
                )
                .reverse();
        const tableProposals =
          chat.slack || chat.context
            ? []
            : z
                .array(
                  z.object({
                    labels: z.string().nullable(),
                    error_code: z.string().nullable(),
                    status: z.enum([
                      'completed',
                      'failed',
                      'rejected',
                      'cancelled',
                      'expired',
                      'approved',
                      'superseded',
                      'pending',
                    ]),
                  }),
                )
                .parse(
                  (
                    await tx.client.query(
                      `SELECT (SELECT string_agg(plan->'after'->>'label', ', ') FROM jsonb_array_elements(p.manifest->'plans') plan) AS labels,
        (SELECT r.receipt->>'code' FROM ${table(tx, 'tf_table_proposal_receipts')} r WHERE r.proposal_id=p.id AND r.receipt->>'status'='failed' ORDER BY r.attempt DESC, r.table_id LIMIT 1) AS error_code,
        CASE WHEN (SELECT count(*) FROM ${table(tx, 'tf_table_proposal_receipts')} r WHERE r.proposal_id=p.id AND r.receipt->>'status'='completed')>=jsonb_array_length(p.manifest->'plans') THEN 'completed'
          WHEN EXISTS (SELECT 1 FROM ${table(tx, 'tf_table_proposal_receipts')} r WHERE r.proposal_id=p.id AND r.receipt->>'status'='failed') THEN 'failed'
          WHEN d.decision='reject' THEN 'rejected'
          WHEN (SELECT operation FROM ${table(tx, 'tf_table_proposal_controls')} WHERE proposal_id=p.id ORDER BY sequence DESC LIMIT 1)='cancel' THEN 'cancelled' WHEN p.expires_at<=clock_timestamp() THEN 'expired' WHEN d.decision='approve' THEN 'approved'
          WHEN EXISTS (SELECT 1 FROM ${table(tx, 'tf_table_proposals')} n WHERE n.conversation_id=p.conversation_id AND n.membership_id=p.membership_id AND (n.created_at,n.id)>(p.created_at,p.id)
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_table_proposal_decisions')} nd WHERE nd.proposal_id=n.id AND nd.decision='reject')
            AND (n.manifest->>'revises'=p.id::text OR EXISTS (
              SELECT 1 FROM jsonb_array_elements(n.manifest->'plans') np, jsonb_array_elements(p.manifest->'plans') op
              WHERE np->'input'->>'kind'='schema' AND op->'input'->>'kind'='schema'
                AND (np->'input'->>'tableId'=op->'input'->>'tableId'
                  OR (jsonb_typeof(np->'before')='null' AND jsonb_typeof(op->'before')='null'
                    AND lower(btrim(np->'after'->>'label'))=lower(btrim(op->'after'->>'label'))))))) THEN 'superseded'
          ELSE 'pending' END AS status
      FROM ${table(tx, 'tf_table_proposals')} p LEFT JOIN ${table(tx, 'tf_table_proposal_decisions')} d ON d.proposal_id=p.id
      WHERE p.conversation_id=$1 AND p.turn_id<>$2 AND p.membership_id=$3 AND p.user_id=$4
        AND NOT ${tablePolicyReceipt(name => table(tx, name), tx.commonVersion)}
        ORDER BY p.created_at DESC,p.id DESC LIMIT 10`,
                      [fence.conversationId, fence.turnId, chat.requester.membershipId, chat.requester.userId],
                    )
                  ).rows,
                )
                .reverse();
        const ownerOnly = !chat.project_id && !chat.slack && !chat.context;
        const inherited: SourceDependency[] =
          chat.context?.kind === 'channel'
            ? chat.context.sources
            : [
                {
                  kind: 'private-conversation',
                  conversationId: fence.conversationId,
                  ...(ownerOnly ? { snapshot: true as const } : {}),
                },
                ...(chat.context?.sources ?? []),
              ];
        const generated = await generatedMessageSources(
          tx,
          fence.conversationId,
          messages.map(message => message.id),
        );
        for (const [messageId, sources] of generated) {
          const message = messages.find(message => message.id === messageId);
          if (!message) continue;
          if (
            !(await canReadToolDetails(
              tx,
              chat.requester,
              chat.context?.kind === 'channel'
                ? sources.filter(source => source.kind !== 'shared-slack-turn')
                : sources,
              null,
              chat.project_id ? fence.conversationId : undefined,
            ))
          ) {
            message.text = '';
            continue;
          }
          inherited.push(...sources);
        }
        const assistants = messages.filter(message => message.role === 'assistant' && message.text);
        const rows = z
          .array(z.object({ message_id: uuidSchema, sources: conversationResultSchema.shape.sources }))
          .parse(
            (
              await tx.client.query(
                `SELECT message_id, sources FROM ${table(tx, 'tf_conversation_results')} WHERE conversation_id=$1 AND message_id=ANY($2::uuid[])`,
                [fence.conversationId, assistants.map(message => message.id)],
              )
            ).rows,
          );
        const readable = await readableReplies(
          tx,
          chat.requester,
          fence.conversationId,
          rows,
          Boolean(chat.project_id),
        );
        for (const row of rows) {
          if (!readable.has(row.message_id)) {
            const hidden = messages.find(message => message.id === row.message_id);
            if (hidden) hidden.text = '';
            continue;
          }
          for (const dependency of row.sources) {
            if (chat.project_id && dependency.kind === 'creation-team') continue;
            inherited.push(
              ownerOnly &&
                dependency.kind === 'private-conversation' &&
                dependency.conversationId === fence.conversationId
                ? { ...dependency, snapshot: true }
                : dependency,
            );
          }
        }
        if (rows.length !== assistants.length && !chat.project_id) inherited.push({ kind: 'unknown' });
        if (chat.slack) {
          await requireResultSources(tx, chat.requester, fence.conversationId, inherited);
          const started = await tx.client.query(
            `UPDATE ${table(tx, 'tf_slack_dm_events')} SET model_started=true WHERE turn_id=$1 AND NOT model_started RETURNING event_id`,
            [fence.turnId],
          );
          if (!started.rowCount) return null;
        }
        for (const step of executionSteps) {
          inherited.push(...step.sources);
          if (step.output !== null) inherited.push(...protectedOutputSchema.parse(step.output).sources);
        }
        if (invoked) inherited.push(...skillSources(invoked));
        inherited.push(...summarySources);
        await requireGoogleSources(tx, chat.requester, inherited);
        await requireKnowledgeSources(tx, chat.requester, inherited);
        await requireGoogleFileSources(tx, chat.requester, inherited);
        if (durable) await requireReplyMcpSources(tx, chat.requester, fence.conversationId, inherited);
        const personalMemory =
          chat.project_id || chat.slack || chat.context || compaction?.command
            ? undefined
            : await requireGitHubSources(tx, chat.requester, inherited).then(() =>
                readPersonalMemoryContext(tx, chat.requester, currentMessage.text, chat.agent_id),
              );
        const outputStyle =
          chat.project_id || chat.slack || chat.context || compaction?.command
            ? undefined
            : await readOutputStyle(tx, chat.requester);
        const assistantName =
          agent || chat.project_id || chat.slack || chat.context || compaction?.command || !assistantNamesInstalled(tx)
            ? undefined
            : await readAssistantName(tx, chat.requester);
        const previous = assistants.at(-1);
        const previousOperation = async (messageId: string) => {
          const candidates = await tx.client.query(
            `WITH previous AS (
              SELECT t.id FROM ${table(tx, 'tf_conversation_turns')} t
              JOIN ${table(tx, 'tf_conversation_messages')} m ON m.id=t.source_message_id
              WHERE t.conversation_id=$1 AND t.response_message_id=$2 AND m.membership_id=$3 AND t.status='completed'
            ), targets AS (
              SELECT s.call->>'tableId' AS target,s.call->>'expectedAppliedRevision' AS revision,
                c.tool,s.output->'result' AS result,s.sources,s.output->'sources' AS dependencies
              FROM previous t JOIN ${table(tx, 'tf_conversation_execution_steps')} s ON s.turn_id=t.id
              JOIN ${table(tx, 'tf_conversation_tool_calls')} c ON c.id=s.call_id
              WHERE c.tool IN ('rows.create','rows.create.batch','rows.update','rows.update.batch','rows.delete')
                AND c.status='completed' AND s.output IS NOT NULL AND NOT (s.output ? 'rolledBack')
              UNION ALL
              SELECT r.table_id::text,NULL,'schema',NULL,'[]'::jsonb,'[]'::jsonb
              FROM previous t JOIN ${table(tx, 'tf_table_proposals')} p ON p.turn_id=t.id
              JOIN ${table(tx, 'tf_table_proposal_receipts')} r ON r.proposal_id=p.id
              WHERE p.membership_id=$3 AND r.receipt->>'status'='completed'
            )
            SELECT g.table_id,g.revision,g.definition->>'label' AS label,g.definition->'fields' AS fields,
              a.tool,a.sources,a.dependencies,COALESCE(a.result->'records'->0,a.result)->>'id' AS id,
              COALESCE(a.result->'records'->0,a.result)->>'token' AS token
            FROM targets a JOIN ${table(tx, 'tf_table_generations')} g ON g.table_id::text=a.target AND g.state='active'
            JOIN ${table(tx, 'tf_table_catalog')} c ON c.id=g.table_id AND c.archived_at IS NULL AND NOT c.maintenance
            WHERE (a.tool='schema' OR a.revision=g.revision)
              AND (a.result->'records' IS NULL OR jsonb_array_length(a.result->'records')=1)
            LIMIT 2`,
            [fence.conversationId, messageId, chat.requester.membershipId],
          );
          if (candidates.rows.length === 1) {
            const item = candidates.rows[0];
            const dependency: SourceDependency = {
              kind: 'table-rows',
              tableId: item.table_id,
              revision: item.revision,
            };
            const handle = z.object({ id: uuidSchema, token: uuidSchema }).safeParse(item);
            if (
              (item.tool === 'schema' || handle.success) &&
              (await canReadToolDetails(tx, chat.requester, item.sources, { sources: item.dependencies })) &&
              (await canReadTableSources(tx, chat.requester, [dependency]))
            ) {
              const facts = {
                tableId: item.table_id,
                name: item.label,
                expectedAppliedRevision: item.revision,
                fields: item.fields,
                ...(handle.success && {
                  operation: item.tool,
                  recordId: handle.data.id,
                  expectedToken: handle.data.token,
                }),
              };
              if (Buffer.byteLength(JSON.stringify(facts)) <= 8192) return { messageId, dependency, facts };
            }
          }
        };
        const operation =
          ownerOnly && !chat.standalone && previous?.text ? await previousOperation(previous.id) : undefined;
        if (operation) inherited.push(operation.dependency);
        const executionBudgets = await readExecutionBudgetSettings(tx);
        return {
          personalMemory,
          outputStyle,
          assistantName,
          toolCallLimit: executionBudgets.taskToolCalls,
          model: turnModel,
          imageModels,
          turnFileParts,
          links,
          currentMessage,
          messages,
          fileReferences: loadedReferences,
          unloadedFiles,
          compaction,
          compactionPolicy,
          requester: chat.requester,
          timeZone,
          priorTools,
          continued,
          openGoogleProposals,
          pendingAuthoring:
            !chat.slack && !chat.context && !chat.standalone && !agent && messages.length > 1
              ? await readableDrafts(tx, fence, chat.requester, { closeUnreadable: false })
              : null,
          tableProposals,
          reviewCards: chat.slack || chat.context ? [] : await reviewCards(tx, fence, chat.requester),
          operation,
          inherited,
          invoked,
          durable,
          executionSteps,
          planFiles,
          interactiveChat: !chat.slack && !chat.context,
          planningMode: turn.planning_mode,
          planningSkill,
          packageSkill,
          planningContext,
          generateTitle: turn.accepted_sequence === 1 && needsGeneratedTitle(chat),
          titleRevision: chat.title_revision,
          project,
          agent,
        };
      }),
    ),
  );
}

export type TurnContext = NonNullable<Awaited<ReturnType<typeof loadTurnContext>>>;
