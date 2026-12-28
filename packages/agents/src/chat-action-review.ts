import {
  AccessDenied,
  deferRemoteSourceChecks,
  flushDeferredRemoteSourceChecks,
  type HumanActor,
  type SourceDependency,
} from '@tulipfarm/access';
import {
  isAutoMode,
  readReviewPolicy,
  runsWithoutAsking,
  shouldAsk,
  type ActionRisk,
  type ReviewAction,
} from '@tulipfarm/workspace-storage/action-review';
import { relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { withHuman } from './saved-policy.ts';
import { planApprovalVersion } from './plans.ts';
import { digestJson } from '@tulipfarm/tables/canonical';
import { isBudAgent } from '@tulipfarm/tables/tasks-table';
import { accessTeamQuestion } from '@tulipfarm/conversations/team-question';
import { log } from '@tulipfarm/observability';
import { teamLabel } from '@tulipfarm/workspace-storage/team-labels';
import {
  asksForStepCards,
  asksToActivateAgent,
  asksToEditAgent,
  asksToHoldChange,
  asksToHoldSend,
  asksToKeepInactive,
  asksToHoldPlan,
  conditionalApprovalPhrase,
  withAgentNames,
  asksToSwitchOn,
  instructions,
  spoken,
  withoutDraftOnlyMessage,
} from './hold-phrases.ts';
import { readChosenAssistantName } from '@tulipfarm/conversations/assistant-name';
import { asDefaultAddress, asDefaultAddressedTurns } from './assistant-address.ts';
import { draftFirstRequest } from './row-review-request.ts';

type Context = {
  workspaceId: string;
  actor: HumanActor;
  callId: string;
  origin?: {
    conversationId: string;
    turnId: string;
    sources: readonly SourceDependency[];
    files?: readonly unknown[] | undefined;
  };
};

export type PrivateBudReview = {
  link(workspaceId: string, kind: string, id: string): Promise<string | undefined>;
};

export const explicitPreviewOptOut =
  /\b(?:preview(?:\s+(?:it|this|first|only|before))?|dry[\s-]run|would\s+look\s+like|(?:don't|don’t|do\s+not|without)\s+(?:sav(?:e|ing)|creat(?:e|ing)|activat(?:e|ing)|publish(?:ing)?|apply(?:ing)?|commit(?:ting)?|persist(?:ing)?)|(?:just|only)\s+(?:a\s+)?(?:preview|review\s+card)|for\s+(?:my|our)\s+(?:review|approval|confirmation)|(?:wait\s+for\s+me\s+to|ask\s+me\s+before)\s+(?:sav|creat|activat|publish|apply|approv)|(?:review|approve|confirm)\s+(?:it|this|that)\s+(?:first|before)|before\s+(?:creating|saving|activating|publishing|applying))\b|\bfor\s+(?:review|approval|confirmation)(?:\s+first\b|\s*[.,!]|$)/i;

const previewOnlyPhrase =
  /\b(?:preview|dry[\s-]run|mock[\s-]?up|prototype|hypothetical|imaginary|in[\s-]chat|would\s+look\s+like|(?:don't|don’t|do\s+not|never|without)\s+(?:creat(?:e|ing)|sav(?:e|ing)|mak(?:e|ing)|build(?:ing)?|apply(?:ing)?|commit(?:ting)?|persist(?:ing)?|publish(?:ing)?|writ(?:e|ing))|(?:just|only)\s+(?:a\s+)?(?:draft|preview|proposal|example|plan|sketch|outline|show)|(?:show|explain|describe|outline|sketch|illustrate)\s+(?:me|us)|for\s+(?:my|our|your)\s+(?:review|approval|confirmation)|(?:let\s+me|wait\s+for\s+me\s+to|ask\s+me\s+(?:to|before)|confirm\s+with\s+me|check\s+with\s+me)|(?:review|approve|confirm)\s+(?:it|this|that)\s+(?:first|before)|before\s+(?:creating|saving|building|making|applying))\b|\bfor\s+(?:review|approval|confirmation)(?:\s+first\b|\s*[.,!]|$)/i;

function agentSaveReview(text: string) {
  return explicitPreviewOptOut.test(text.replace(/\b(?:don['’]t|do\s+not|without)\s+activat(?:e|ing)\b/gi, ''));
}

const previewModifier =
  /^(?:draft|preview|example|sample|mock|mockup|prototype|sketch|hypothetical|imaginary|dry-?run)$/i;

function logPolicyFallback(action: string, reason: string) {
  log('info', 'activity', 'call_completed', {
    operation: 'chat.action-review',
    outcome: 'review',
    'review.action': action,
    'review.reason': reason,
  });
}

const hasQuestionMark = (text: string) => text.replace(/https?:\/\/\S+?(?=[?.!,;:)\]"']*(?:\s|$))/gi, '').includes('?');

const updateNegationPhrase =
  /\b(?:don't|don’t|do\s+not|never|without)\s+(?:updat(?:e|ing)|edit(?:ing)?|chang(?:e|ing)|modif(?:y|ying)|activat(?:e|ing)|enabl(?:e|ing)|disabl(?:e|ing)|fix(?:ing)?|add(?:ing)?|remov(?:e|ing)|delet(?:e|ing)|replac(?:e|ing))\b/i;

const updateVerbPattern =
  '(?:fix|update|edit|change|modify|add|remove|replace|switch|set|use|attach|wire|configure|enable|re-?enable|disable|deactivate|activate|turn\\s+(?:on|off)|pause|resume|save|repair|rename|adjust|tweak|rewrite|improve|connect|disconnect|grant|revoke|schedule|post|send|notify|include|diagnose\\s+and\\s+fix)';

const setupFormSubmission = /\bwith\s+these\s+(?:setup\s+)?choices\b/i;

export function explicitCreation(text: string, kind: string) {
  return !previewOnlyPhrase.test(text) && creationRequest(text, kind);
}

function creationRequest(text: string, kind: string) {
  const normalized = text.trim();
  if (!normalized || hasQuestionMark(normalized)) return false;
  if (setupFormSubmission.test(normalized)) return true;
  const escapedKind = kind.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(
    `^(?:please\\s+)?(?:create|build|make|set\\s+up|add)(?:\\s+and\\s+(?:activate|enable|publish))?\\s+(?:(?:me|a|an|my|our|one|new|private|inactive|active|shared)\\s+)*((?:[\\w'&-]+\\s+){0,6})${escapedKind}(?:$|\\s|[.,:;!()\\/-])`,
    'i',
  ).exec(normalized);
  if (!match) return false;
  const modifiers = match[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
  return !modifiers.some(word => previewModifier.test(word));
}

export function explicitUpdate(text: string, kind: string) {
  const normalized = text.trim();
  if (
    !normalized ||
    hasQuestionMark(normalized) ||
    previewOnlyPhrase.test(normalized) ||
    updateNegationPhrase.test(normalized)
  )
    return false;
  const escapedKind = kind.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (
    new RegExp(`\\b${updateVerbPattern}\\b[\\s\\S]{0,160}\\b${escapedKind}s?\\b`, 'i').test(normalized) ||
    new RegExp(`\\b${escapedKind}s?\\b[\\s\\S]{0,160}\\b${updateVerbPattern}\\b`, 'i').test(normalized) ||
    new RegExp(
      `^(?:(?:please|also|now|and|ok(?:ay)?|sure|yes|can\\s+you|could\\s+you|help\\s+me)\\s*[,!]?\\s*)*(?:(?:${updateVerbPattern})\\s+(?:it|this|that)\\b|(?:make|have)\\s+(?:it|this|that)\\b|turn\\s+(?:it|this|that)\\s+(?:on|off)\\b)`,
      'i',
    ).test(normalized)
  );
}

export type ChatDraftDecisionChoice = 'save' | 'activate' | 'dismiss';

const draftDeclinePhrase =
  /\b(?:don't|don’t|do\s+not|never|no|nope|nah|cancel|dismiss|reject|stop|abort|scrap|skip|hold\s+off|not\s+yet|wait)\b/i;

const standaloneConfirmPhrase =
  /^(?:yes|yep|yeah|yup|sure|ok|okay|alright|lgtm|looks\s+good|sounds\s+good|perfect|confirmed|approved?|confirm|i\s+(?:approve|confirm)|go\s+ahead|proceed)(?:\s*[,!.]?\s*(?:please|thanks|thank\s+you|go\s+ahead|proceed|do\s+it|create\s+it|save\s+it|activate\s+it|enable\s+it|turn\s+it\s+on))?[!.\s]*$/i;

const explicitActionConfirmPhrase =
  /\b(?:go\s+ahead(?:\s+and\s+(?:create|save|activate|enable|apply|make|build|add|update|delete|move|rename|share|archive|restore|publish|run|do))?|ship\s+it|do\s+it|make\s+it|build\s+it|create\s+it|save\s+it|activate\s+it|enable\s+it|turn\s+it\s+on|apply\s+it|add\s+it|update\s+it|delete\s+it|move\s+it|rename\s+it|share\s+it|archive\s+it|restore\s+it|remember\s+it|create\s+and\s+activate|save\s+(?:(?:it|this|that)\s+)?(?:as\s+)?(?:a\s+)?draft|(?:create|save|activate|enable|apply|approve|confirm|publish)\s+(?:this|that|the)\s+(?:draft|card|agent|workflow|skill|project|table|row|rows|plan|change|changes|update|deletion|edit|one)\b|(?:create|save|activate|enable|apply|approve|confirm|publish)\s+(?:this|that|both|all|them)\b)\b/i;

const saveDraftOnlyPhrase =
  /\b(?:save\s+(?:(?:it|this|that)\s+)?(?:as\s+)?(?:a\s+)?draft|draft\s+only|without\s+activat(?:ing|ion)|keep\s+(?:it\s+)?(?:inactive|off|disabled)|do\s+not\s+activate|don't\s+activate|don’t\s+activate)\b/i;

const newAutomationRequest =
  /\b(?:create|build|make|set\s+up|add|want|need)\s+(?:me\s+)?(?:an?|another|one\s+more)\s+(?:[\w-]+\s+){0,6}(?:agent|workflow|automation)\b/i;

const explicitSaveVerb = /\bsave\b/i;
const explicitActivateVerb = /\b(?:activate|enable|turn\s+(?:it\s+)?on|publish)\b/i;
const bulkConfirmPhrase =
  /\b(?:both|all(?:\s+of\s+them)?|every\s+one|them\s+all|create\s+them|save\s+them|activate\s+them|apply\s+them|approve\s+them|confirm\s+them)\b/i;

const draftDismissPhrase =
  /\b(?:cancel|dismiss|reject|scrap|abort|drop\s+it|never\s*mind|nevermind|no\b|nope|nah|(?:don't|don’t|do\s+not)\s+(?:create|save|activate|apply|do|make|build|add|update|delete|move|rename|share|archive|restore)|change\b|modify\b|instead\b)\b/i;

const chatPreApprovalDeclinePhrase =
  /\b(?:(?:don't|don’t|do\s+not|never)\s+(?:send|run|execute|create|save|update|delete|post|apply|publish|call|do|proceed|write|make|build|add|move|rename|share|archive|restore|activate)|cancel|reject|abort|stop|hold\s+off|not\s+yet|wait\s+for\s+me)\b/i;

const explicitChatPreApprovalPhrase =
  /\b(?:pre[\s-]?approved|already\s+an?\s+approved\b|(?:it\s+is|it['’]s|this\s+is|that\s+is|request\s+is|action\s+is)\s+(?:already\s+)?approved\b|approved\s+(?:from\s+my\s+side|by\s+me|on\s+my\s+end|already)\b|you\s+have\s+my\s+(?:approval|permission)|i\s+(?:pre[\s-]?)?approve\s+(?:this|it|that)\b|without\s+(?:my\s+|requiring\s+|asking\s+for\s+|needing\s+|waiting\s+for\s+)?(?:my\s+)?(?:approval|confirmation|review)\b|no\s+(?:approval|confirmation|review)\s+(?:needed|required|necessary)\b|(?:don't|don’t|do\s+not)\s+(?:ask|wait)(?:\s+me)?\s+for\s+(?:approval|confirmation|review)\b|skip\s+(?:the\s+)?(?:approval|confirmation|review)(?:\s+step)?\b)/i;

const holdReleasePhrase =
  /\b(?:send|run|execute|merge|push|submit|publish|share|forward|book|invite|open|close|create|delete|cancel|proceed|go\s+ahead|do\s+it|post\s+(?:it|this|that|the)|(?:e-?mail|message|call)\s+(?:him|her|them|it)|reply\s+to|comment\s+on)\b|^\s*(?:yes|yep|yeah|sure|ok(?:ay)?|approved|lgtm|looks\s+good)[\s.!]*$/i;

const explicitActionExecuteConfirmPhrase =
  /\b(?:send\s+it|run\s+it|execute\s+it|post\s+it|call\s+it|go\s+ahead(?:\s+and\s+(?:send|run|execute|post|call|apply|do))?|approve\s+and\s+(?:send|run|execute|post|call|apply)|(?:send|run|execute|post|approve)\s+(?:this|that|the)\s+(?:email|message|event|action|proposal|request|call|batch|change|changes|one)\b|(?:send|run|execute|post|approve)\s+(?:this|that|both|all|them)\b)\b/i;

const approvedAct =
  '(?:send|run|execute|post|publish|share|create|save|update|delete|book|merge|submit|apply|call|forward|invite)';
const approvedActing = String.raw`(?:send|run|execut|post|publish|shar|creat|sav|updat|delet|book|merg|submit|apply|call|forward|invit)(?:n|t)?ing`;
const approvedThing = String.raw`(?:it|this|that|them|these|those|(?:the|this|that|these|those)\s+(?:email|message|reply|post|event|invite|file|row|rows|change|changes|action|request)s?)`;
const directApprovalPhrase = new RegExp(
  [
    String.raw`(?:^|[.!;\n]\s*)(?:and\s+)?I\s+approve\s+${approvedActing}\s+${approvedThing}\b`,
    String.raw`(?:^|[.!;\n]\s*)I\s+approve\s*[,.;!]\s*(?:please\s+|so\s+)?${approvedAct}\s+${approvedThing}(?=\s*(?:now|please|right\s+away|immediately)?\s*[.!]*$)`,
    String.raw`(?:^|[.!;\n]\s*)(?:(?:ok(?:ay)?|yes|please|and|then)[,\s]+)*${approvedAct}\s+${approvedThing}(?:\s+(?:now|please|right\s+(?:now|away)|immediately|straight\s+away))*\s*[,.;!]?\s*(?:and\s+)?I\s+approve\s*[.!]*$`,
  ].join('|'),
  'i',
);
const directlyApproves = (text: string) =>
  !/:(?=\s)/.test(spoken(text)) && directApprovalPhrase.test(instructions(text).trim());

export function explicitChatPreApproval(text: string): boolean {
  const normalized = text.trim();
  if (!normalized || hasQuestionMark(normalized) || chatPreApprovalDeclinePhrase.test(normalized)) return false;
  if (
    conditionalApprovalPhrase.test(normalized) ||
    !(explicitChatPreApprovalPhrase.test(normalized) || directlyApproves(normalized))
  )
    return false;
  const remainder = normalized.replace(new RegExp(explicitChatPreApprovalPhrase.source, 'gi'), ' ');
  return (
    !explicitPreviewOptOut.test(remainder) && !previewOnlyPhrase.test(remainder) && !saveDraftOnlyPhrase.test(remainder)
  );
}

export function chatActionConfirmation(text: string): boolean {
  const normalized = text.trim();
  if (!normalized || hasQuestionMark(normalized)) return false;
  const remainder = normalized.replace(new RegExp(explicitChatPreApprovalPhrase.source, 'gi'), ' ');
  if (explicitPreviewOptOut.test(remainder) || previewOnlyPhrase.test(remainder)) return false;
  if (draftDeclinePhrase.test(remainder)) return false;
  return (
    standaloneConfirmPhrase.test(normalized) ||
    explicitActionConfirmPhrase.test(normalized) ||
    explicitActionExecuteConfirmPhrase.test(normalized) ||
    explicitChatPreApprovalPhrase.test(normalized) ||
    directlyApproves(normalized)
  );
}

type ChatOrigin = Pick<NonNullable<Context['origin']>, 'conversationId' | 'turnId'>;

export async function chatPreApprovedByPerson(tx: AgentTransaction, actor: HumanActor, origin: ChatOrigin) {
  const turn = await activeAuthoringTurn(tx, origin.conversationId, origin.turnId, actor, true);
  return !!turn && explicitChatPreApproval(turn.text);
}

const shownText = (value: string) =>
  value
    .split('\n')
    .map(line =>
      line
        .replace(/[*_`~>\\]/g, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter(Boolean)
    .join('\n');

export function showsExactMessage(shown: string, text: string, recipients: readonly string[]) {
  const reply = shownText(shown);
  const message = shownText(text);
  if (!message || !recipients.some(name => reply.toLowerCase().includes(shownText(name).toLowerCase()))) return false;
  const escaped = message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\n|["“:] ?)${escaped}(?=$|\\n|["”])`, 'u').test(reply);
}

export async function chatConfirmedShownMessage(
  tx: AgentTransaction,
  actor: HumanActor,
  origin: ChatOrigin,
  message: { tool: string; text: string; recipients: readonly string[] },
) {
  const name = (s: string) => relation(tx, s);
  const row = (
    await tx.client.query<{ answer: string; shown: string }>(
      `SELECT (SELECT COALESCE(string_agg(p.text,' ' ORDER BY p.ordinal),'') FROM ${name('tf_conversation_parts')} p
           WHERE p.message_id=m.id AND p.kind='text') AS answer,
         (SELECT COALESCE(string_agg(p.text,E'\\n' ORDER BY p.ordinal),'') FROM ${name('tf_conversation_parts')} p
           WHERE p.message_id=previous.id AND p.kind='text') AS shown
       FROM ${name('tf_conversation_turns')} t
       JOIN ${name('tf_conversation_messages')} m ON m.id=t.source_message_id AND m.conversation_id=t.conversation_id
       JOIN LATERAL (SELECT id,author_kind FROM ${name('tf_conversation_messages')} p
         WHERE p.conversation_id=m.conversation_id AND p.sequence<m.sequence ORDER BY p.sequence DESC LIMIT 1) previous
         ON previous.author_kind='assistant'
       JOIN ${name('tf_conversation_turns')} asked ON asked.response_message_id=previous.id
       WHERE t.id=$1 AND t.conversation_id=$2 AND t.status='processing'
         AND m.author_kind='human' AND m.membership_id=$3
         AND EXISTS (SELECT 1 FROM ${name('tf_conversation_tool_calls')} c WHERE c.turn_id=asked.id AND c.tool=$4)`,
      [origin.turnId, origin.conversationId, actor.membershipId, message.tool],
    )
  ).rows[0];
  return !!row && chatActionConfirmation(row.answer) && showsExactMessage(row.shown, message.text, message.recipients);
}

export async function chatConfirmedDataView(
  tx: AgentTransaction,
  actor: HumanActor,
  origin: ChatOrigin,
  asked: { tool: string; viewId: string; table: string },
) {
  const name = (s: string) => relation(tx, s);
  const row = (
    await tx.client.query<{ answer: string; shown: string }>(
      `SELECT (SELECT COALESCE(string_agg(p.text,' ' ORDER BY p.ordinal),'') FROM ${name('tf_conversation_parts')} p
           WHERE p.message_id=m.id AND p.kind='text') AS answer,
         (SELECT COALESCE(string_agg(p.text,E'\\n' ORDER BY p.ordinal),'') FROM ${name('tf_conversation_parts')} p
           WHERE p.message_id=previous.id AND p.kind='text') AS shown
       FROM ${name('tf_conversation_turns')} t
       JOIN ${name('tf_conversation_messages')} m ON m.id=t.source_message_id AND m.conversation_id=t.conversation_id
       JOIN LATERAL (SELECT id,author_kind FROM ${name('tf_conversation_messages')} p
         WHERE p.conversation_id=m.conversation_id AND p.sequence<m.sequence ORDER BY p.sequence DESC LIMIT 1) previous
         ON previous.author_kind='assistant'
       JOIN ${name('tf_conversation_turns')} asked ON asked.response_message_id=previous.id
       WHERE t.id=$1 AND t.conversation_id=$2 AND t.status='processing'
         AND m.author_kind='human' AND m.membership_id=$3
         AND EXISTS (SELECT 1 FROM ${name('tf_conversation_execution_steps')} s WHERE s.turn_id=asked.id
           AND s.call->>'tool'=$4 AND s.call->>'viewId'=$5 AND s.output->'result'->>'status'='waiting-approval')`,
      [origin.turnId, origin.conversationId, actor.membershipId, asked.tool, asked.viewId],
    )
  ).rows[0];
  return (
    !!row &&
    chatActionConfirmation(row.answer) &&
    shownText(row.shown).toLowerCase().includes(shownText(asked.table).toLowerCase())
  );
}

export async function chatApproval(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  origin: ChatOrigin | undefined,
  risk: ActionRisk,
): Promise<'person' | 'policy' | null> {
  if (!origin || typeof runtime.transaction !== 'function') return null;
  return withHuman(runtime, workspaceId, actor, 'read', async tx => {
    const turn = await activeAuthoringTurn(tx, origin.conversationId, origin.turnId, actor, true);
    if (!turn) return null;
    if (explicitChatPreApproval(turn.text)) return 'person';
    if (!(await runsWithoutAsking(tx, risk))) return null;
    const low = risk === 'low';
    if (await draftAskedFirst(tx, origin.conversationId, actor, turn, low ? withoutDraftOnlyMessage : undefined))
      return null;
    return (await stillDeclined(tx, origin.conversationId, actor, turn, low ? asksToHoldChange : asksToHoldSend, text =>
      holdReleasePhrase.test(text),
    ))
      ? null
      : 'policy';
  });
}

export const verifyChatPreApproval = async (
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  origin: ChatOrigin | undefined,
) => (await chatApproval(runtime, workspaceId, actor, origin, 'high')) !== null;

export async function verifyChatActionConfirmation(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  origin: Pick<NonNullable<Context['origin']>, 'conversationId' | 'turnId'> | undefined,
  createdBeforeIso?: string,
): Promise<boolean> {
  if (!origin || typeof runtime.transaction !== 'function') return false;
  return withHuman(runtime, workspaceId, actor, 'read', async tx => {
    const turn = await activeAuthoringTurn(tx, origin.conversationId, origin.turnId, actor, true);
    if (!turn?.text || !chatActionConfirmation(turn.text)) return false;
    if (createdBeforeIso) {
      const proposalMs = Date.parse(createdBeforeIso);
      const turnMs = Date.parse(turn.createdAt);
      if (Number.isFinite(proposalMs) && Number.isFinite(turnMs) && proposalMs >= turnMs) return false;
    }
    return true;
  });
}

export function chatDraftConfirmation(text: string, decision: ChatDraftDecisionChoice): boolean {
  const normalized = text.trim();
  if (!normalized || hasQuestionMark(normalized)) return false;
  if (decision === 'dismiss') return draftDismissPhrase.test(normalized);
  if (decision === 'activate') {
    if (saveDraftOnlyPhrase.test(normalized)) return false;
    if (explicitSaveVerb.test(normalized) && !explicitActivateVerb.test(normalized)) return false;
  }
  if (previewOnlyPhrase.test(normalized)) return false;
  if (!(decision === 'save' && saveDraftOnlyPhrase.test(normalized)) && draftDeclinePhrase.test(normalized))
    return false;
  return standaloneConfirmPhrase.test(normalized) || explicitActionConfirmPhrase.test(normalized);
}

export type ChatDraftVerification =
  | { ok: true; digest: string; proposalKind: string; bulkConfirmed: boolean }
  | { ok: false; reason: 'not-found' | 'already-decided' | 'same-turn' | 'not-confirmed' };

export async function verifyChatDraftDecision(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  origin: NonNullable<Context['origin']>,
  draftId: string,
  decision: ChatDraftDecisionChoice,
): Promise<ChatDraftVerification> {
  return withHuman(runtime, workspaceId, actor, 'read', async tx => {
    const name = (s: string) => relation(tx, s);
    const turn = (
      await tx.client.query<{ text: string; acceptedSequence: number }>(
        `SELECT string_agg(p.text, ' ' ORDER BY p.ordinal) AS text, t.accepted_sequence AS "acceptedSequence"
      FROM ${name('tf_conversations')} c
      JOIN ${name('tf_conversation_turns')} t ON t.conversation_id = c.id
      JOIN ${name('tf_conversation_messages')} m
        ON m.id = t.source_message_id AND m.conversation_id = c.id AND m.sequence = t.accepted_sequence
      JOIN ${name('tf_conversation_parts')} p ON p.message_id = m.id AND p.kind = 'text'
      WHERE c.id = $1 AND c.app_id IS NULL AND c.deleted_at IS NULL
        AND t.id = $2 AND t.status NOT IN ('completed', 'blocked', 'cancelled', 'failed')
        AND NOT COALESCE((to_jsonb(t)->>'planning_mode')::boolean, false)
        AND m.author_kind = 'human' AND m.membership_id = $3
        AND NOT EXISTS (SELECT 1 FROM ${name('tf_slack_dm_roots')} WHERE conversation_id = c.id)
        AND NOT EXISTS (SELECT 1 FROM ${name('tf_slack_default_turns')} WHERE conversation_id = c.id)
      GROUP BY t.id, t.accepted_sequence`,
        [origin.conversationId, origin.turnId, actor.membershipId],
      )
    ).rows[0];
    if (!turn?.text) return { ok: false, reason: 'not-confirmed' };
    const draft = (
      await tx.client.query<{
        digest: string;
        proposalKind: string;
        turnId: string;
        draftSequence: number;
        decided: boolean;
      }>(
        `SELECT d.digest, d.proposal->>'kind' AS "proposalKind", d.turn_id AS "turnId",
        dt.accepted_sequence AS "draftSequence",
        EXISTS (SELECT 1 FROM ${name('tf_chat_authoring_decisions')} dec WHERE dec.draft_id = d.id) AS decided
      FROM ${name('tf_chat_authoring_drafts')} d
      JOIN ${name('tf_conversation_turns')} dt ON dt.conversation_id = d.conversation_id AND dt.id = d.turn_id
      WHERE d.id = $1 AND d.conversation_id = $2 AND d.membership_id = $3`,
        [draftId, origin.conversationId, actor.membershipId],
      )
    ).rows[0];
    if (!draft) return { ok: false, reason: 'not-found' };
    if (draft.decided) return { ok: false, reason: 'already-decided' };
    if (draft.turnId === origin.turnId || draft.draftSequence >= turn.acceptedSequence)
      return { ok: false, reason: 'same-turn' };
    if (!chatDraftConfirmation(turn.text, decision)) return { ok: false, reason: 'not-confirmed' };
    const bulkConfirmed = bulkConfirmPhrase.test(turn.text);
    if (decision !== 'dismiss' && !bulkConfirmed) {
      const otherInTurn = (
        await tx.client.query(
          `SELECT 1 FROM ${name('tf_chat_authoring_decisions')} dec
        WHERE dec.membership_id = $1 AND dec.command_id = $2 AND dec.draft_id <> $3 LIMIT 1`,
          [actor.membershipId, origin.turnId, draftId],
        )
      ).rowCount;
      if (otherInTurn) return { ok: false, reason: 'not-confirmed' };
    }
    return { ok: true, digest: draft.digest, proposalKind: draft.proposalKind, bulkConfirmed };
  });
}

async function activeAuthoringTurn(
  tx: AgentTransaction,
  conversationId: string,
  turnId: string,
  actor: HumanActor,
  allowProjectChat: boolean,
) {
  const name = (s: string) => relation(tx, s);
  const everyChat = await isAutoMode(tx);
  const turn = (
    await tx.client.query<{ text: string; sequence: number; createdAt: string; planRequest: string | null }>(
      `SELECT COALESCE(string_agg(p.text,' ' ORDER BY p.ordinal),'') AS text, m.sequence,
      (SELECT string_agg(part.text,' ' ORDER BY part.ordinal)
       FROM ${name('tf_agent_plans')} plan
       JOIN ${name('tf_conversation_turns')} source ON source.id=plan.source_turn_id AND source.conversation_id=plan.conversation_id
       JOIN ${name('tf_conversation_messages')} original ON original.id=source.source_message_id AND original.conversation_id=source.conversation_id
       JOIN ${name('tf_conversation_parts')} part ON part.message_id=original.id AND part.kind='text'
       WHERE plan.id=t.plan_id AND plan.conversation_id=t.conversation_id
         AND plan.starter_membership_id=$3 AND plan.starter_user_id=$4
         AND original.author_kind='human' AND original.membership_id=$3) AS "planRequest",
      to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
      FROM ${name('tf_conversations')} c JOIN ${name('tf_conversation_turns')} t ON t.conversation_id=c.id
      JOIN ${name('tf_conversation_messages')} m ON m.id=t.source_message_id AND m.conversation_id=c.id AND m.sequence=t.accepted_sequence
      LEFT JOIN ${name('tf_conversation_parts')} p ON p.message_id=m.id AND p.kind='text'
      WHERE c.id=$1 AND ($6 OR c.app_id IS NULL) AND c.deleted_at IS NULL
      AND (
        (c.kind='private' AND c.project_id IS NULL AND c.owner_membership_id=$3 AND c.owner_user_id=$4)
        OR ($5 AND c.project_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM ${name('tf_projects')} pr
          JOIN ${name('tf_project_members')} pm ON pm.project_id=pr.id
          WHERE pr.id=c.project_id AND pr.archived_at IS NULL AND pm.membership_id=$3 AND pm.removed_at IS NULL
        ))
      )
      AND t.id=$2 AND t.status NOT IN ('completed','blocked','cancelled','failed') AND NOT COALESCE((to_jsonb(t)->>'planning_mode')::boolean,false)
      AND m.author_kind='human' AND m.membership_id=$3
      AND ($6 OR (NOT EXISTS (SELECT 1 FROM ${name('tf_slack_dm_roots')} WHERE conversation_id=c.id)
        AND NOT EXISTS (SELECT 1 FROM ${name('tf_slack_default_turns')} WHERE conversation_id=c.id)))
      GROUP BY t.id, m.sequence, m.created_at`,
      [conversationId, turnId, actor.membershipId, actor.userId, allowProjectChat, everyChat],
    )
  ).rows[0];
  return turn && { ...turn, text: asDefaultAddress(turn.text, await readChosenAssistantName(tx, actor)) };
}

const planApprovalPhrase =
  /^(?:(?:yes|yep|yeah|yup|sure|ok|okay|alright|great|perfect|lgtm|looks\s+good|sounds\s+good|please|i|i['’]ve|have|already|it['’]s|it\s+is|this\s+is|plan\s+is|the)[\s,.!-]+)*(?:pre[\s-]?approved?|approved?|go\s+ahead|proceed)(?:[\s,.!-]+(?:it|this|that|the|plan|revision|already|now|with|and|you|can|to|start|run|execute|begin|go\s+ahead|proceed|approved?|from\s+my\s+side|by\s+me|please|thanks|thank\s+you))*[\s.!]*$/i;

export const chatPlanApproval = (text: string) => planApprovalPhrase.test(text.trim());

export async function verifyChatPlanApproval(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  origin: Pick<NonNullable<Context['origin']>, 'conversationId' | 'turnId'>,
  planId: string,
): Promise<{ contentRevision: number; timeZone: string } | null> {
  return withHuman(runtime, workspaceId, actor, 'read', async tx => {
    if (tx.commonVersion < planApprovalVersion) return null;
    const turn = await activeAuthoringTurn(tx, origin.conversationId, origin.turnId, actor, true);
    if (!turn?.text || !chatPlanApproval(turn.text)) return null;
    const shown = (
      await tx.client.query<{ contentRevision: number; timeZone: string }>(
        `SELECT p.content_revision AS "contentRevision", COALESCE(
           (SELECT outcome->>'timeZone' FROM ${relation(tx, 'tf_conversation_commands')} WHERE conversation_id=p.conversation_id AND membership_id=$2 AND operation='send' AND outcome->>'turnId'=$3 LIMIT 1),
           (SELECT time_zone FROM ${relation(tx, 'tf_agent_plan_approvals')} WHERE plan_id=p.id ORDER BY approved_at DESC LIMIT 1),
           'UTC') AS "timeZone"
         FROM ${relation(tx, 'tf_agent_plans')} p
         JOIN ${relation(tx, 'tf_agent_plan_revisions')} r ON r.plan_id=p.id AND r.revision=p.content_revision
         JOIN LATERAL (
           SELECT created_at FROM ${relation(tx, 'tf_conversation_messages')}
           WHERE conversation_id=p.conversation_id AND author_kind='assistant' AND sequence<$4 ORDER BY sequence DESC LIMIT 1
         ) reply ON r.created_at<reply.created_at
         WHERE p.id=$1 AND p.conversation_id=$5
           AND ($6 OR r.created_at>(SELECT created_at FROM ${relation(tx, 'tf_conversation_messages')}
             WHERE conversation_id=p.conversation_id AND author_kind='human' AND sequence<$4 ORDER BY sequence DESC LIMIT 1))
           AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_approvals')} a WHERE a.plan_id=p.id AND a.revision=p.content_revision)`,
        [planId, actor.membershipId, origin.turnId, turn.sequence, origin.conversationId, /approve/i.test(turn.text)],
      )
    ).rows[0];
    return shown ?? null;
  });
}

const holdsPlan =
  /\b(?:do not|don['’]t|never)\s+(?:start|execute|run)\s+(?:it|this|the plan)\b(?!\s+(?:on|in|at|during|twice|again|more)\b)|\bplan only\b/i;

export async function planReviewRequested(
  tx: AgentTransaction,
  conversationId: string,
  turnId: string,
  actor: HumanActor,
) {
  const turn = await activeAuthoringTurn(tx, conversationId, turnId, actor, true);
  if (await isAutoMode(tx)) return !!turn?.text && (asksToHoldPlan(turn.text) || holdsPlan.test(turn.text));
  return (
    !!turn?.text &&
    (explicitPreviewOptOut.test(turn.text) ||
      /\b(?:do not|don['’]t|never)\s+(?:start|execute|run)\b|\b(?:wait for (?:my|our) approval|plan only)\b/i.test(
        turn.text,
      ))
  );
}

export const planApprovalAutoApplyVersion = 149;
export const unlimitedAutoAuthoringVersion = 175;

const planAutoApprovalActions = new Set<ReviewAction>([
  'create-table',
  'create-agent',
  'create-skill',
  'create-workflow',
]);

export function isPlanAutoApprovalAction(action: ReviewAction) {
  return planAutoApprovalActions.has(action);
}

async function hasApprovedActivePlan(
  tx: AgentTransaction & { commonVersion: number },
  conversationId: string,
  actor: HumanActor,
) {
  if (tx.commonVersion < planApprovalAutoApplyVersion) return false;
  return !!(
    await tx.client.query(
      `SELECT 1 FROM ${relation(tx, 'tf_agent_plans')} p
      JOIN ${relation(tx, 'tf_agent_plan_approvals')} a
        ON a.plan_id = p.id AND a.revision = p.content_revision
      WHERE p.conversation_id = $1
        AND p.starter_user_id = $2
        AND p.starter_membership_id = $3
        AND p.lifecycle = 'active'
      LIMIT 1`,
      [conversationId, actor.userId, actor.membershipId],
    )
  ).rowCount;
}

const scheduleAnswer =
  /^(?:(?:run it |schedule it )?(?:daily|every day|weekdays|every weekday|every (?:mon|tues|wednes|thurs|fri|satur|sun)day)\s*)?(?:at\s+)?(?:[01]?\d|2[0-3])(?::[0-5]\d)?\s*(?:am|pm)?(?:\s+(?:utc|gmt|ist|[epcm][ds]?t|[a-z]+\/[a-z_]+))?[.!]?$/i;
const scheduleQuestion =
  /^(?:what time|when|what schedule|which schedule|what time zone|which time zone)\b[^?.!]*\b(?:run|schedule|agent|use|start|trigger)\b[^?.!]*\?$/i;
const unsafeAgentIntent =
  /["'`“”‘’>?\n]|\b(?:not|never|no|without|unless|if|or|maybe|instead|except|inactive|disabled|deactivate|draft|later|before|example|quote|say|says|another|second|agents)\b/i;

const withoutAccessPurpose = (text: string) =>
  text
    .trim()
    .replace(
      /^((?:please )?(?:use|choose|select) .+? team) for (?:the |its )?(?:agent['’]s )?(?:(?:table|read) )?access[.!]?$/i,
      '$1',
    );

function teamAnswer(text: string) {
  const plain = withoutAccessPurpose(text);
  const answer = /^(?:please )?(?:use|choose|select|enroll|assign)\b/i.test(plain) ? plain : `Use ${plain}`;
  if (
    !/^(?:please )?(?:use|choose|select|(?:enroll|assign) (?:it|the agent) (?:in|to|under)) [\p{L}\p{N}_-]+(?: [\p{L}\p{N}_-]+){0,5}[.!]?$/iu.test(
      answer,
    ) ||
    /\b(?:and|for|then|create|update|change|send|activate|task|workflow)\b/i.test(answer) ||
    draftDeclinePhrase.test(answer) ||
    unsafeAgentIntent.test(answer)
  )
    return;
  return answer;
}

async function asksForAccessTeam(tx: AgentTransaction, prompt: string, offersTeams = true) {
  const question = accessTeamQuestion(prompt);
  if (!question || (!offersTeams && !question.explicit)) return false;
  if (!question.targets.length) return true;
  const { rows } = await tx.client.query<{ name: string }>(
    `SELECT DISTINCT lower(display_name) AS name FROM ${relation(tx, 'tf_table_catalog')}
     WHERE archived_at IS NULL AND lower(display_name)=ANY($1::text[])`,
    [question.targets.flat().map(name => name.toLowerCase())],
  );
  const known = new Set(rows.map(row => row.name));
  const isKnown = (name: string) => known.has(name.toLowerCase());
  return question.targets.every(
    ([whole = '', ...parts]) => isKnown(whole) || (parts.length > 0 && parts.every(isKnown)),
  );
}

async function selectedTeam(tx: AgentTransaction, origin: NonNullable<Context['origin']>, actor: HumanActor) {
  const { rows } = await tx.client.query<{
    prompt: string;
    label: string | null;
    team: string | null;
    typed: string | null;
    offers_teams: boolean;
  }>(
    `SELECT r.prompt, picked.label, picked.team,
       CASE WHEN a.answer->>'kind'='text' THEN a.answer->>'text' END AS typed,
       (SELECT count(*) FROM jsonb_array_elements(r.answer_schema->'choices') AS option
        JOIN ${relation(tx, 'tf_teams')} t ON t.id::text=option->>'id')>1 AS offers_teams
     FROM ${relation(tx, 'tf_conversation_requests')} r
     JOIN ${relation(tx, 'tf_conversation_responses')} a ON a.request_id=r.id AND a.membership_id=r.membership_id AND a.conversation_id=r.conversation_id
     LEFT JOIN LATERAL (
       SELECT option->>'label' AS label,t.name AS team FROM jsonb_array_elements(r.answer_schema->'choices') AS option
       LEFT JOIN ${relation(tx, 'tf_teams')} t ON t.id::text=option->>'id'
       WHERE a.answer->'choiceIds'=jsonb_build_array(option->>'id')) picked ON true
     WHERE r.conversation_id=$1 AND r.turn_id=$2 AND r.membership_id=$3 AND r.internal_id IS NULL
       AND r.status='answered' AND r.answer_schema->>'kind'='choices'`,
    [origin.conversationId, origin.turnId, actor.membershipId],
  );
  const selections: typeof rows = [];
  for (const row of rows)
    if ((row.offers_teams || row.label !== null) && (await asksForAccessTeam(tx, row.prompt, row.offers_teams)))
      selections.push(row);
  const [selection] = selections;
  if (!selection || selections.length !== 1) return;
  if (selection.typed !== null) return teamAnswer(selection.typed);
  if (selection.team !== null) return `Use ${teamLabel(selection.team)}`;
  return selection.label
    ? `Use ${selection.label
        .replace(/ \((?:read[- ]only(?: on [^()]+)?|full access)\)$/i, '')
        .replace(/^_admin$/i, 'Admin')}`
    : undefined;
}

type AgentNames = { names: string[]; others: string[] };

async function agentNames(tx: AgentTransaction, agent: { id: string; name: string }): Promise<AgentNames> {
  const { rows } = await tx.client.query<{ id: string; name: string }>(
    `SELECT id,display_name AS name FROM ${relation(tx, 'tf_agents')} WHERE deleted_at IS NULL OR id=$1`,
    [agent.id],
  );
  return {
    names: [agent.name, ...rows.filter(row => row.id === agent.id).map(row => row.name)],
    others: rows.filter(row => row.id !== agent.id && !isBudAgent(row.id)).map(row => row.name),
  };
}

async function agentIntent(
  tx: AgentTransaction,
  origin: NonNullable<Context['origin']>,
  actor: HumanActor,
  turn: { text: string; sequence: number },
  updating: AgentNames | undefined,
) {
  const { conversationId } = origin;
  const none = { activate: false, choice: '' };
  const current = withoutAccessPurpose(turn.text);
  if (/^(?:please\s+)?(?:(?:create|save)\s+and\s+)?activate\s+(?:it|this agent|the agent)[.!]?$/i.test(current))
    return { activate: chatDraftConfirmation(current, 'activate'), choice: '' };
  if (updating)
    return {
      activate: asksToActivateAgent(turn.text, updating.names, updating.others),
      choice: '',
      edit: asksToEditAgent(turn.text, updating.names, updating.others),
    };
  const creating = creationRequest(current, 'agent');
  if (!creating && unsafeAgentIntent.test(current)) return none;
  let request = current;
  let answer = '';
  const schedule = scheduleAnswer.test(current);
  if (schedule || !creating) {
    const name = (s: string) => relation(tx, s);
    const { rows } = await tx.client.query<{
      sequence: number;
      response: number;
      text: string;
      question: string;
    }>(
      `SELECT m.sequence,r.sequence AS response,
        (SELECT string_agg(p.text,' ' ORDER BY p.ordinal) FROM ${name('tf_conversation_parts')} p
         WHERE p.message_id=m.id AND p.kind='text') AS text,
        COALESCE((SELECT min(q.prompt) FROM ${name('tf_conversation_requests')} q
          WHERE q.turn_id=t.id AND q.conversation_id=t.conversation_id AND q.membership_id=$2
            AND q.internal_id IS NULL AND q.status='cancelled' AND q.answer_schema->>'kind'='choices'
          HAVING count(*)=1),
          (SELECT string_agg(p.text,' ' ORDER BY p.ordinal) FROM ${name('tf_conversation_parts')} p
           WHERE p.message_id=r.id AND p.kind IN ('text','layout'))) AS question
       FROM ${name('tf_conversation_turns')} t
       JOIN ${name('tf_conversation_messages')} m ON m.id=t.source_message_id AND m.conversation_id=t.conversation_id
       JOIN ${name('tf_conversation_messages')} r ON r.id=t.response_message_id AND r.conversation_id=t.conversation_id
       WHERE t.conversation_id=$1 AND m.membership_id=$2 AND m.author_kind='human' AND r.author_kind='assistant'
         AND r.sequence<$3 AND t.status='completed'
         AND NOT EXISTS (SELECT 1 FROM ${name('tf_conversation_messages')} other
           WHERE other.conversation_id=t.conversation_id AND other.sequence BETWEEN m.sequence+1 AND r.sequence-1
             AND other.author_kind<>'assistant')
         AND NOT COALESCE((to_jsonb(t)->>'planning_mode')::boolean,false)
         AND NOT EXISTS (SELECT 1 FROM ${name('tf_action_review_receipts')} a WHERE a.turn_id=t.id)
         AND NOT EXISTS (SELECT 1 FROM ${name('tf_chat_authoring_drafts')} d WHERE d.turn_id=t.id)
       ORDER BY m.sequence DESC LIMIT 2`,
      [conversationId, actor.membershipId, turn.sequence],
    );
    const [previous, first] = rows;
    const askedForTeam = (row: (typeof rows)[number]) => asksForAccessTeam(tx, row.question?.trim() ?? '');
    if (!previous?.text || previous.response !== turn.sequence - 1) return none;
    if (schedule && !scheduleQuestion.test(previous.question?.trim() ?? '')) return none;
    request = previous.text.trim();
    if (!schedule || !creationRequest(request, 'agent')) {
      const repeated =
        !schedule &&
        (await askedForTeam(previous)) &&
        /^(?:use|choose|select)\b/i.test(previous.text.trim()) &&
        !unsafeAgentIntent.test(previous.text);
      const root = schedule || repeated ? first : previous;
      if (root === first && first?.response !== previous.sequence - 1) return none;
      if (!root?.text) return none;
      const said = teamAnswer(schedule ? request : current);
      const answered = said && !(await askedForTeam(root)) ? await selectedTeam(tx, origin, actor) : said;
      if (!answered) return none;
      answer = answered;
      request = root.text.trim();
    }
  }
  const creation = request.replace(
    /\bnever create(?:,\s*(?:edit|update))?(?:,?\s+(?:or|and)\s+delete)?\s+(?:rows|records)\b/gi,
    'read only',
  );
  if (!creationRequest(creation, 'agent')) return none;
  if (!answer) answer = (await selectedTeam(tx, origin, actor)) ?? '';
  if (previewOnlyPhrase.test(creation) || agentSaveReview(request))
    return { activate: false, choice: answer ? `${request}\n${answer}` : request, review: true };
  const instruction = request
    .replace(/^(please\s+)?create another agent and activate it([.!]?)$/i, '$1create an agent and activate it$2')
    .replace(/\bnever change data(?=[.!;]|$)/gi, 'read only');
  if (
    unsafeAgentIntent.test(instruction) ||
    draftDeclinePhrase.test(instruction) ||
    request.match(/\bagent\b/gi)?.length !== 1 ||
    /\b(?:create|build|make|set up|add)\b.*\b(?:create|build|make|set up|add)\b/i.test(request)
  )
    return { activate: false, choice: answer };
  const activate =
    (/^(\s*please\s+)?create\s+and\s+activate\s+/i.test(request) || /\band\s+activate\s+it[.!]?$/i.test(request)) &&
    request.match(/\bactivate\b/gi)?.length === 1 &&
    chatDraftConfirmation(instruction, 'activate');
  return { activate, choice: answer ? `${request}\n${answer}` : request };
}

async function stillDeclined(
  tx: AgentTransaction,
  conversationId: string,
  actor: HumanActor,
  turn: { text: string; sequence: number },
  declined: (text: string) => boolean,
  released: (text: string) => boolean,
): Promise<boolean> {
  const name = (s: string) => relation(tx, s);
  const { rows } = await tx.client.query<{ text: string | null }>(
    `SELECT (SELECT string_agg(p.text,' ' ORDER BY p.ordinal) FROM ${name('tf_conversation_parts')} p
       WHERE p.message_id=m.id AND p.kind='text') AS text
     FROM ${name('tf_conversation_messages')} m
     WHERE m.conversation_id=$1 AND m.membership_id=$2 AND m.author_kind='human' AND m.sequence<$3
     ORDER BY m.sequence DESC LIMIT 20`,
    [conversationId, actor.membershipId, turn.sequence],
  );
  const assistantName = await readChosenAssistantName(tx, actor);
  for (const text of [turn.text, ...rows.map(row => asDefaultAddress(row.text ?? '', assistantName))]) {
    if (declined(text)) return true;
    if (released(text)) return false;
  }
  return false;
}

const stillKeptInactive = (
  tx: AgentTransaction,
  conversationId: string,
  actor: HumanActor,
  turn: { text: string; sequence: number },
  withNames = (text: string) => text,
) =>
  stillDeclined(
    tx,
    conversationId,
    actor,
    turn,
    text => asksToKeepInactive(text) || asksToKeepInactive(withNames(text)),
    text => asksToSwitchOn(text) || newAutomationRequest.test(text),
  );

export const askedToStayInactive = (
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  origin: NonNullable<Context['origin']>,
) =>
  withHuman(runtime, workspaceId, actor, 'read', async tx => {
    const turn = await activeAuthoringTurn(tx, origin.conversationId, origin.turnId, actor, true);
    return !!turn && stillKeptInactive(tx, origin.conversationId, actor, turn);
  });

async function draftAskedFirst(
  tx: AgentTransaction,
  conversationId: string,
  actor: HumanActor,
  turn: { sequence: number },
  wording = (text: string) => text,
) {
  const name = (s: string) => relation(tx, s);
  const { rows } = await tx.client.query<{ role: string; text: string; rowReviews: string[] }>(
    `SELECT CASE m.author_kind WHEN 'human' THEN 'user' ELSE 'assistant' END AS role,
       COALESCE((SELECT string_agg(p.text,' ' ORDER BY p.ordinal) FROM ${name('tf_conversation_parts')} p
         WHERE p.message_id=m.id AND p.kind='text'),'') AS text,
       ARRAY(SELECT d.id::text FROM ${name('tf_chat_authoring_drafts')} d
         JOIN ${name('tf_conversation_turns')} t ON t.id=d.turn_id AND t.response_message_id=m.id
         WHERE d.conversation_id=m.conversation_id) AS "rowReviews"
     FROM ${name('tf_conversation_messages')} m
     WHERE m.conversation_id=$1 AND m.sequence<=$2 ORDER BY m.sequence DESC LIMIT 20`,
    [conversationId, turn.sequence],
  );
  const turns = asDefaultAddressedTurns(rows.reverse(), await readChosenAssistantName(tx, actor));
  return Boolean(draftFirstRequest(turns.map(item => ({ ...item, text: wording(item.text) }))));
}

const asksForReview = async (
  tx: AgentTransaction,
  mode: string,
  conversationId: string,
  actor: HumanActor,
  turn: { text: string; sequence: number },
) => (mode === 'auto' ? draftAskedFirst(tx, conversationId, actor, turn) : explicitPreviewOptOut.test(turn.text));

export const isAutoWorkspace = (runtime: AgentStorage, workspaceId: string, actor: HumanActor) =>
  withHuman(runtime, workspaceId, actor, 'read', tx => isAutoMode(tx));

export function boundStorage(tx: AgentTransaction & { commonVersion: number }, workspaceId: string): AgentStorage {
  return {
    transactionBound: true,
    transaction: async (ws, range, fn) => {
      if (ws !== workspaceId || tx.commonVersion < range.minimum || tx.commonVersion > range.maximum)
        throw new AccessDenied();
      return fn({ ...tx, workspaceId });
    },
  };
}

function policyTransaction<T>(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  operation: (tx: AgentTransaction & { commonVersion: number }) => Promise<T>,
) {
  const run = () =>
    withHuman(runtime, workspaceId, actor, 'write', async tx => {
      const result = await operation(tx);
      flushDeferredRemoteSourceChecks();
      return result;
    });
  return runtime.transactionBound ? run() : deferRemoteSourceChecks(run);
}

export async function policyWrite(
  runtime: AgentStorage,
  privateBud: PrivateBudReview | undefined,
  context: Context,
  action: ReviewAction,
  input: unknown,
  write?: (
    bound: AgentStorage,
    tx: AgentTransaction & { commonVersion: number },
    revision: number,
    activate: boolean,
    choice: string,
  ) => Promise<Record<string, unknown> | null>,
  options?: {
    keepInactive?: boolean;
    activate?: boolean | undefined;
    agent?: { id: string; name: string };
    validate?: (
      tx: AgentTransaction,
      intent: { activate: boolean; choice: string; edit?: boolean },
      text: string,
    ) => Promise<void | { error: string; instruction: string }>;
  },
): Promise<{ result: Record<string, unknown> } | { review: true } | { eligible: true } | null> {
  const { actor, origin, workspaceId, callId } = context;
  if (!privateBud || !origin) return null;
  const row = action.endsWith('-row');
  return policyTransaction(runtime, workspaceId, actor, async tx => {
    if (tx.commonVersion < 113) return null;
    const policy = await readReviewPolicy(tx);
    const approvedPlan =
      isPlanAutoApprovalAction(action) && (await hasApprovedActivePlan(tx, origin.conversationId, actor));
    const name = (s: string) => relation(tx, s);
    const allowProjectChat = action !== 'create-table' || tx.commonVersion >= 145;
    const turn = await activeAuthoringTurn(tx, origin.conversationId, origin.turnId, actor, allowProjectChat);
    if (!turn || (!turn.text && policy.mode !== 'auto')) return null;
    const chatPreApproved = explicitChatPreApproval(turn.text);
    const unlimited = tx.commonVersion >= unlimitedAutoAuthoringVersion;
    const receipts = name('tf_action_review_receipts');
    const inputDigest = await digestJson(input);
    const old = (
      await tx.client.query(
        `SELECT call_id,input_digest,result FROM ${receipts} WHERE turn_id=$1 AND action=$2
         AND (call_id=$3 OR NOT $4 OR ($5 AND input_digest=$6)) ORDER BY (call_id=$3) DESC LIMIT 1`,
        [
          origin.turnId,
          action,
          callId,
          row || approvedPlan || (unlimited && (chatPreApproved || policy.mode === 'auto')),
          !row,
          inputDigest,
        ],
      )
    ).rows[0];
    if (old) {
      if (old.input_digest === inputDigest) return { result: old.result };
      if (old.call_id === callId) return { result: { error: 'idempotency-conflict' } };
    }
    const named = options?.agent && (await agentNames(tx, options.agent));
    const intent =
      action === 'create-agent'
        ? await agentIntent(tx, origin, actor, turn, named)
        : { activate: false, choice: turn.text };
    const refusal = await options?.validate?.(tx, intent, turn.text);
    if (refusal) return { result: refusal };
    if (
      old ||
      (policy.mode !== 'auto' && 'review' in intent && intent.review) ||
      asksForStepCards(turn.planRequest ?? '')
    )
      return { review: true };
    if (!approvedPlan && !chatPreApproved && policy.mode === 'legacy') return null;
    if (!approvedPlan && !chatPreApproved && shouldAsk(policy, action)) return { review: true };
    const auto = policy.mode === 'auto';
    if (
      !row &&
      (!auto && action === 'create-agent' && !options?.agent
        ? agentSaveReview(turn.text)
        : await asksForReview(tx, policy.mode, origin.conversationId, actor, turn))
    ) {
      logPolicyFallback(action, 'explicit-review-request');
      return { review: true };
    }
    if (!write) return { eligible: true };
    const bound = boundStorage(tx, workspaceId);
    const keptInactive = () =>
      stillKeptInactive(tx, origin.conversationId, actor, turn, text =>
        named ? withAgentNames(text, named.names, named.others) : text,
      );
    const asked = options?.activate;
    const startsActive =
      asked === true || (auto && (action === 'create-agent' || action === 'create-workflow') && !options?.keepInactive);
    const activate =
      asked !== false &&
      ((intent.activate && (auto || !!named)) || ((intent.activate || startsActive) && !(await keptInactive())));
    const result = await write(bound, tx, policy.revision, activate, intent.choice);
    if (!result) {
      logPolicyFallback(action, 'write-declined');
      return null;
    }
    const decision = approvedPlan ? 'plan-approval' : chatPreApproved ? 'chat-pre-approval' : 'workspace-policy';
    const returnedResult =
      action === 'delete-row' && result.status === 'applied'
        ? { status: 'applied', decision }
        : approvedPlan || chatPreApproved
          ? { ...result, decision }
          : result;
    await tx.client.query(
      `INSERT INTO ${receipts} (call_id,turn_id,conversation_id,action,revision,result,input_digest) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        callId,
        origin.turnId,
        origin.conversationId,
        action,
        policy.revision,
        row ? { status: 'applied', decision } : returnedResult,
        inputDigest,
      ],
    );
    return { result: returnedResult };
  });
}

export async function autoPolicyWrite<T extends Record<string, unknown>>(
  runtime: AgentStorage,
  privateBud: PrivateBudReview | undefined,
  context: Context,
  write: (bound: AgentStorage, tx: AgentTransaction, revision: number) => Promise<T | null>,
): Promise<{ result: T } | null> {
  const { actor, origin, workspaceId } = context;
  if (!privateBud || !origin) return null;
  return policyTransaction(runtime, workspaceId, actor, async tx => {
    if (tx.commonVersion < 113) return null;
    const policy = await readReviewPolicy(tx);
    const turn = await activeAuthoringTurn(tx, origin.conversationId, origin.turnId, actor, true);
    if (
      !turn ||
      asksForStepCards(turn.planRequest ?? '') ||
      (await asksForReview(tx, policy.mode, origin.conversationId, actor, turn))
    )
      return null;
    if (policy.mode !== 'auto' && !explicitChatPreApproval(turn.text)) return null;
    const bound = boundStorage(tx, workspaceId);
    const result = await write(bound, tx, policy.revision);
    if (!result) {
      logPolicyFallback('auto', 'write-declined');
      return null;
    }
    return { result };
  });
}

export async function autoAuthoringDecision<T>(
  tx: AgentTransaction,
  draftId: string,
  membershipId: string,
  revision: number,
  execute: () => Promise<{ digest: string; outcome: T }>,
): Promise<T> {
  const existing = (
    await tx.client.query<{ outcome: T }>(
      `SELECT outcome FROM ${relation(tx, 'tf_chat_authoring_decisions')} WHERE draft_id=$1`,
      [draftId],
    )
  ).rows[0];
  if (existing) return existing.outcome;
  const { digest, outcome } = await execute();
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome) VALUES ($1,$2,$1,$3,$4)`,
    [draftId, membershipId, { decision: 'workspace-policy', revision, digest }, outcome],
  );
  return outcome;
}
