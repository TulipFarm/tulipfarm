import { AccessDenied, protectedSourceClosure, type HumanActor, type SourceDependency } from '@tulipfarm/access';
import { readReviewPolicy, shouldAsk, type ReviewAction } from '@tulipfarm/workspace-storage/action-review';
import { relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { withHuman } from './saved-policy.ts';
import { digestJson } from '@tulipfarm/tables/canonical';
import { creationRequested, updateRequested } from './decisions.ts';
import { log } from '@tulipfarm/observability';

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

const previewOnlyPhrase =
  /\b(?:preview|dry[\s-]run|mock[\s-]?up|prototype|hypothetical|imaginary|in[\s-]chat|would\s+look\s+like|(?:don't|don’t|do\s+not|never|without)\s+(?:creat(?:e|ing)|sav(?:e|ing)|mak(?:e|ing)|build(?:ing)?|apply(?:ing)?|commit(?:ting)?|persist(?:ing)?|publish(?:ing)?|writ(?:e|ing))|(?:just|only)\s+(?:a\s+)?(?:draft|preview|proposal|example|plan|sketch|outline|show)|(?:show|explain|describe|outline|sketch|illustrate)\s+(?:me|us)|for\s+(?:my|our|your)\s+(?:review|approval|confirmation)|(?:let\s+me|wait\s+for\s+me\s+to|ask\s+me\s+(?:to|before)|confirm\s+with\s+me|check\s+with\s+me)|(?:review|approve|confirm)\s+(?:it|this|that)\s+(?:first|before)|before\s+(?:creating|saving|building|making|applying))\b|\bfor\s+(?:review|approval|confirmation)(?:\s+first\b|\s*[.,!]|$)/i;

const previewModifier =
  /^(?:draft|preview|example|sample|mock|mockup|prototype|sketch|hypothetical|imaginary|dry-?run)$/i;

const trustedPrivateCreationSourceKinds: ReadonlySet<string> = new Set([
  'private-conversation',
  'table',
  'table-schema',
  'table-rows',
  'agent-definition',
  'workflow-definition',
  'workflow-provider',
  'workspace-skill',
  'creation-team',
  'project',
  'private-task',
]);

function isUntrustedPrivateSource(source: SourceDependency, membershipId: string, conversationId: string): boolean {
  if (source.kind === 'personal-memory') return source.membershipId !== membershipId;
  if (source.kind === 'private-conversation') return source.conversationId !== conversationId;
  if (source.kind === 'library-file') return source.read !== null;
  return !trustedPrivateCreationSourceKinds.has(source.kind);
}

const autoActionNegationPhrase =
  /\b(?:don't|don’t|do\s+not|never|without)\s+(?:updat(?:e|ing)|edit(?:ing)?|chang(?:e|ing)|modif(?:y|ying)|activat(?:e|ing)|enabl(?:e|ing)|disabl(?:e|ing)|fix(?:ing)?|add(?:ing)?|remov(?:e|ing)|delet(?:e|ing)|replac(?:e|ing)|archiv(?:e|ing)|restor(?:e|ing)|trash(?:ing)?|mov(?:e|ing)|shar(?:e|ing)|run(?:ning)?|start(?:ing)?|retry(?:ing)?|cancel(?:l?ing)?|comment(?:ing)?|post(?:ing)?)\b/i;

function logPolicyFallback(action: string, reason: string, source?: SourceDependency) {
  log('info', 'inference', 'call_completed', {
    operation: 'chat.action-review',
    outcome: 'review',
    'review.action': action,
    'review.reason': reason,
    ...(source ? { 'review.source_kind': source.kind } : {}),
  });
}

async function intentDecision(workspaceId: string, text: string, kind: string, update: boolean) {
  const started = performance.now();
  const decided = update
    ? await updateRequested(workspaceId, text, kind)
    : await creationRequested(workspaceId, text, kind);
  const requested = decided ?? (update ? explicitUpdate(text, kind) : explicitCreation(text, kind));
  log('info', 'inference', 'call_completed', {
    operation: update ? 'chat.update-review' : 'chat.creation-review',
    outcome: requested ? 'save' : 'card',
    'decision.source': decided === undefined ? 'fallback' : 'decision-model',
    'decision.kind': kind,
    ...(decided === undefined ? {} : { duration_ms: Math.round(performance.now() - started) }),
  });
  return requested;
}

const hasQuestionMark = (text: string) => text.replace(/https?:\/\/\S+?(?=[?.!,;:)\]"']*(?:\s|$))/gi, '').includes('?');

const updateNegationPhrase =
  /\b(?:don't|don’t|do\s+not|never|without)\s+(?:updat(?:e|ing)|edit(?:ing)?|chang(?:e|ing)|modif(?:y|ying)|activat(?:e|ing)|enabl(?:e|ing)|disabl(?:e|ing)|fix(?:ing)?|add(?:ing)?|remov(?:e|ing)|delet(?:e|ing)|replac(?:e|ing))\b/i;

const updateVerbPattern =
  '(?:fix|update|edit|change|modify|add|remove|replace|switch|set|use|attach|wire|configure|enable|re-?enable|disable|deactivate|activate|turn\\s+(?:on|off)|pause|resume|save|repair|rename|adjust|tweak|rewrite|improve|connect|disconnect|grant|revoke|schedule|post|send|notify|include|diagnose\\s+and\\s+fix)';

const setupFormSubmission = /\bwith\s+these\s+(?:setup\s+)?choices\b/i;

export function explicitCreation(text: string, kind: string) {
  const normalized = text.trim();
  if (!normalized || hasQuestionMark(normalized) || previewOnlyPhrase.test(normalized)) return false;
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
  /^(?:yes|yep|yeah|yup|sure|ok|okay|alright|lgtm|looks\s+good|sounds\s+good|perfect|confirmed|approved|go\s+ahead|proceed)(?:\s*[,!.]?\s*(?:please|thanks|thank\s+you|go\s+ahead|proceed|do\s+it|create\s+it|save\s+it|activate\s+it|enable\s+it|turn\s+it\s+on))?[!.\s]*$/i;

const explicitActionConfirmPhrase =
  /\b(?:go\s+ahead(?:\s+and\s+(?:create|save|activate|enable|apply|make|build|add|update|delete|move|rename|share|archive|restore|publish|run|do))?|ship\s+it|do\s+it|make\s+it|build\s+it|create\s+it|save\s+it|activate\s+it|enable\s+it|turn\s+it\s+on|apply\s+it|add\s+it|update\s+it|delete\s+it|move\s+it|rename\s+it|share\s+it|archive\s+it|restore\s+it|remember\s+it|create\s+and\s+activate|save\s+(?:(?:it|this|that)\s+)?(?:as\s+)?(?:a\s+)?draft|(?:create|save|activate|enable|apply|approve|confirm|publish)\s+(?:this|that|the)\s+(?:draft|card|agent|workflow|skill|project|table|row|rows|plan|change|changes|update|deletion|edit|one)\b|(?:create|save|activate|enable|apply|approve|confirm|publish)\s+(?:this|that|both|all|them)\b)\b/i;

const saveDraftOnlyPhrase =
  /\b(?:save\s+(?:(?:it|this|that)\s+)?(?:as\s+)?(?:a\s+)?draft|draft\s+only|without\s+activat(?:ing|ion)|keep\s+(?:it\s+)?(?:inactive|off|disabled)|do\s+not\s+activate|don't\s+activate|don’t\s+activate)\b/i;

const explicitSaveVerb = /\bsave\b/i;
const explicitActivateVerb = /\b(?:activate|enable|turn\s+(?:it\s+)?on|publish)\b/i;
const bulkConfirmPhrase =
  /\b(?:both|all(?:\s+of\s+them)?|every\s+one|them\s+all|create\s+them|save\s+them|activate\s+them|apply\s+them|approve\s+them|confirm\s+them)\b/i;

const draftDismissPhrase =
  /\b(?:cancel|dismiss|reject|scrap|abort|drop\s+it|never\s*mind|nevermind|no\b|nope|nah|(?:don't|don’t|do\s+not)\s+(?:create|save|activate|apply|do|make|build|add|update|delete|move|rename|share|archive|restore)|change\b|modify\b|instead\b)\b/i;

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

async function pending(tx: AgentTransaction, chat: string, action: ReviewAction, callId: string) {
  const name = (s: string) => relation(tx, s);
  if (action === 'create-table')
    return (
      await tx.client.query(
        `SELECT 1 FROM ${name('tf_table_proposals')} p WHERE conversation_id=$1 AND
      (p.id=$2 OR (expires_at>now() AND NOT EXISTS (SELECT 1 FROM ${name('tf_table_proposal_decisions')} d WHERE d.proposal_id=p.id)
       AND NOT EXISTS (SELECT 1 FROM ${name('tf_action_review_receipts')} r WHERE r.call_id=p.id))) LIMIT 1`,
        [chat, callId],
      )
    ).rowCount;
  if (action === 'create-skill')
    return (
      await tx.client.query(
        `SELECT 1 FROM ${name('tf_skill_imports')} WHERE id=$2 OR
      (sources @> jsonb_build_array(jsonb_build_object('kind','private-conversation','conversationId',$1::text))
       AND status IN ('pending','preparing','discovered','pending-review','reviewing','ready') AND expires_at>now()) LIMIT 1`,
        [chat, callId],
      )
    ).rowCount;
  return (
    await tx.client.query(
      `SELECT 1 FROM ${name('tf_chat_authoring_drafts')} d WHERE conversation_id=$1 AND
    (id=$2 OR (proposal->>'kind'=$3 AND NOT EXISTS (SELECT 1 FROM ${name('tf_chat_authoring_decisions')} c WHERE c.draft_id=d.id))) LIMIT 1`,
      [chat, callId, action.endsWith('-row') ? 'row' : action.slice(7)],
    )
  ).rowCount;
}

export async function policyWrite(
  runtime: AgentStorage,
  privateBud: PrivateBudReview | undefined,
  context: Context,
  action: ReviewAction,
  input: unknown,
  write?: (bound: AgentStorage, tx: AgentTransaction, revision: number) => Promise<Record<string, unknown> | null>,
  options?: { update?: boolean },
): Promise<{ result: Record<string, unknown> } | { review: true } | { eligible: true } | null> {
  const { actor, origin, workspaceId, callId } = context;
  if (!privateBud || !origin) return null;
  const row = action.endsWith('-row');
  const untrusted = (source: SourceDependency) =>
    isUntrustedPrivateSource(source, actor.membershipId, origin.conversationId);
  if (!row && (origin.files?.length || origin.sources.some(untrusted))) return null;
  return withHuman(runtime, workspaceId, actor, 'write', async tx => {
    if (tx.commonVersion < 113) return null;
    const policy = await readReviewPolicy(tx);
    if (policy.mode === 'legacy') return null;
    const name = (s: string) => relation(tx, s);
    const turn = (
      await tx.client.query<{ text: string; sequence: number }>(
        `SELECT string_agg(p.text,' ' ORDER BY p.ordinal) AS text, m.sequence
      FROM ${name('tf_conversations')} c JOIN ${name('tf_conversation_turns')} t ON t.conversation_id=c.id
      JOIN ${name('tf_conversation_messages')} m ON m.id=t.source_message_id AND m.conversation_id=c.id AND m.sequence=t.accepted_sequence
      JOIN ${name('tf_conversation_parts')} p ON p.message_id=m.id AND p.kind='text'
      WHERE c.id=$1 AND c.kind='private' AND c.project_id IS NULL AND c.owner_membership_id=$3 AND c.owner_user_id=$4
      AND c.app_id IS NULL AND c.deleted_at IS NULL
      AND t.id=$2 AND t.status NOT IN ('completed','blocked','cancelled','failed') AND NOT COALESCE((to_jsonb(t)->>'planning_mode')::boolean,false)
      AND m.author_kind='human' AND m.membership_id=$3 AND NOT EXISTS (SELECT 1 FROM ${name('tf_slack_dm_roots')} WHERE conversation_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM ${name('tf_slack_default_turns')} WHERE conversation_id=c.id)
      GROUP BY t.id, m.sequence`,
        [origin.conversationId, origin.turnId, actor.membershipId, actor.userId],
      )
    ).rows[0];
    if (!turn?.text) return null;
    const receipts = name('tf_action_review_receipts');
    const inputDigest = await digestJson(input);
    const old = (
      await tx.client.query(
        `SELECT call_id,input_digest,result FROM ${receipts} WHERE turn_id=$1 AND action=$2 AND (call_id=$3 OR NOT $4)`,
        [origin.turnId, action, callId, row],
      )
    ).rows[0];
    if (old) {
      if (old.input_digest === inputDigest) return { result: old.result };
      if (old.call_id === callId) return { result: { error: 'idempotency-conflict' } };
      return { review: true };
    }
    if (shouldAsk(policy, action)) return { review: true };
    if (!row) {
      const kind = action.slice(7);
      const isUpdate = Boolean(options?.update);
      const optedOut = (text: string) => previewOnlyPhrase.test(text) || (isUpdate && updateNegationPhrase.test(text));
      let requested = await intentDecision(workspaceId, turn.text, kind, isUpdate);
      if (!requested && !hasQuestionMark(turn.text) && !optedOut(turn.text)) {
        const priorTurns = (
          await tx.client.query<{ text: string }>(
            `SELECT string_agg(p.text,' ' ORDER BY p.ordinal) AS text
          FROM ${name('tf_conversation_messages')} m
          JOIN ${name('tf_conversation_parts')} p ON p.message_id=m.id AND p.kind='text'
          WHERE m.conversation_id=$1 AND m.sequence<$2 AND m.author_kind='human' AND m.membership_id=$3
          GROUP BY m.id, m.sequence
          ORDER BY m.sequence DESC
          LIMIT $4`,
            [origin.conversationId, turn.sequence, actor.membershipId, 8],
          )
        ).rows;
        for (const prior of priorTurns) {
          if (optedOut(prior.text)) break;
          if (await intentDecision(workspaceId, prior.text, kind, isUpdate)) {
            requested = true;
            break;
          }
        }
      }
      if (!requested) return null;
      const untrustedClosure = (
        await protectedSourceClosure(
          tx,
          [{ kind: 'private-conversation', conversationId: origin.conversationId }, ...origin.sources],
          undefined,
          { savedDefinitions: false },
        )
      ).find(untrusted);
      if (untrustedClosure) {
        logPolicyFallback(action, 'closure-untrusted', untrustedClosure);
        return { review: true };
      }
      if (await pending(tx, origin.conversationId, action, callId)) {
        logPolicyFallback(action, 'pending-draft');
        return { review: true };
      }
      if (
        (
          await tx.client.query(
            `SELECT 1 FROM ${name('tf_conversation_tool_calls')} WHERE conversation_id=$1 AND tool IN ('skills.import','skills.import.status','skills.import.select') LIMIT 1`,
            [origin.conversationId],
          )
        ).rowCount
      ) {
        logPolicyFallback(action, 'skill-import');
        return { review: true };
      }
    }
    if (!write) return { eligible: true };
    const bound: AgentStorage = {
      transaction: async (ws, range, fn) => {
        if (ws !== workspaceId || tx.commonVersion < range.minimum || tx.commonVersion > range.maximum)
          throw new AccessDenied();
        return fn({ ...tx, workspaceId });
      },
    };
    const result = await write(bound, tx, policy.revision);
    if (!result) {
      logPolicyFallback(action, 'write-declined');
      return null;
    }
    await tx.client.query(
      `INSERT INTO ${receipts} (call_id,turn_id,conversation_id,action,revision,result,input_digest) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        callId,
        origin.turnId,
        origin.conversationId,
        action,
        policy.revision,
        row ? { status: 'applied', decision: 'workspace-policy' } : result,
        inputDigest,
      ],
    );
    return { result };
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
  const untrusted = (source: SourceDependency) =>
    isUntrustedPrivateSource(source, actor.membershipId, origin.conversationId);
  if (origin.files?.length || origin.sources.some(untrusted)) return null;
  return withHuman(runtime, workspaceId, actor, 'write', async tx => {
    if (tx.commonVersion < 113) return null;
    const policy = await readReviewPolicy(tx);
    if (policy.mode !== 'auto') return null;
    const name = (s: string) => relation(tx, s);
    const turn = (
      await tx.client.query<{ text: string }>(
        `SELECT string_agg(p.text,' ' ORDER BY p.ordinal) AS text
      FROM ${name('tf_conversations')} c JOIN ${name('tf_conversation_turns')} t ON t.conversation_id=c.id
      JOIN ${name('tf_conversation_messages')} m ON m.id=t.source_message_id AND m.conversation_id=c.id AND m.sequence=t.accepted_sequence
      JOIN ${name('tf_conversation_parts')} p ON p.message_id=m.id AND p.kind='text'
      WHERE c.id=$1 AND c.kind='private' AND c.project_id IS NULL AND c.owner_membership_id=$3 AND c.owner_user_id=$4
      AND c.app_id IS NULL AND c.deleted_at IS NULL
      AND t.id=$2 AND t.status NOT IN ('completed','blocked','cancelled','failed') AND NOT COALESCE((to_jsonb(t)->>'planning_mode')::boolean,false)
      AND m.author_kind='human' AND m.membership_id=$3 AND NOT EXISTS (SELECT 1 FROM ${name('tf_slack_dm_roots')} WHERE conversation_id=c.id)
      AND NOT EXISTS (SELECT 1 FROM ${name('tf_slack_default_turns')} WHERE conversation_id=c.id)
      GROUP BY t.id`,
        [origin.conversationId, origin.turnId, actor.membershipId, actor.userId],
      )
    ).rows[0];
    if (
      !turn?.text ||
      hasQuestionMark(turn.text) ||
      previewOnlyPhrase.test(turn.text) ||
      autoActionNegationPhrase.test(turn.text)
    )
      return null;
    const untrustedClosure = (
      await protectedSourceClosure(
        tx,
        [{ kind: 'private-conversation', conversationId: origin.conversationId }, ...origin.sources],
        undefined,
        { savedDefinitions: false },
      )
    ).find(untrusted);
    if (untrustedClosure) {
      logPolicyFallback('auto', 'closure-untrusted', untrustedClosure);
      return null;
    }
    if (
      (
        await tx.client.query(
          `SELECT 1 FROM ${name('tf_conversation_tool_calls')} WHERE conversation_id=$1 AND tool IN ('skills.import','skills.import.status','skills.import.select') LIMIT 1`,
          [origin.conversationId],
        )
      ).rowCount
    ) {
      logPolicyFallback('auto', 'skill-import');
      return null;
    }
    const bound: AgentStorage = {
      transaction: async (ws, range, fn) => {
        if (ws !== workspaceId || tx.commonVersion < range.minimum || tx.commonVersion > range.maximum)
          throw new AccessDenied();
        return fn({ ...tx, workspaceId });
      },
    };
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
