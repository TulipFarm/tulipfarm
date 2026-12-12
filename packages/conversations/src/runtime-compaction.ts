import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { AccessDenied, type HumanActor } from '@tulipfarm/access';

import { mergeSources, type SourceDependency } from './results.ts';
import { turnRequester } from './turn-requester.ts';
import { canReadToolDetails } from './source-access.ts';

import { type ProjectContext } from './project-context.ts';

import { errorAttributes, log, observeChatDetail, observeChatDetailSync } from '@tulipfarm/observability';
import {
  breakerOpen,
  compactionFailure,
  compactionSnapshot,
  handoff,
  insertCompaction,
  insertStatusMessage,
  recordCleanups,
  replaceWorkingSummary,
  readWorkingSummary,
  summarize,
  omittedBlock,
  summaryBlock,
  readConversationMessage,
  updateBreaker,
  type ChatMessage,
  type CompactionError,
  type CompactionRecord,
  type ContextMeasure,
  type ContextMessage,
  type ConversationCompactor,
  type EffectiveCompactionPolicy,
  type WorkingSummary,
} from './compaction.ts';
import { keepSentThrough, queueCompactedMessages, recalledBlock, searchEarlierMessages } from './keep-chat-recall.ts';

import {
  bumpSequence,
  changed,
  failTurn,
  finishTurn,
  rethrown,
  table,
  type GuardedTurnRunner,
  type ReplyFence,
  type RuntimeTransaction,
  type RuntimeTransactionRunner,
} from './runtime-helpers.ts';

export type CompactionSource = {
  model: string;
  messages: ContextMessage[];
  project?: ProjectContext | undefined;
  generateTitle: boolean;
  timeZone: string | null;
  inherited: SourceDependency[];
  keepRecall?: boolean;
};

export function createCompactionRuntime(deps: { transaction: RuntimeTransactionRunner; guarded: GuardedTurnRunner }) {
  const { transaction, guarded } = deps;
  const latestSequence = (messages: readonly ContextMessage[]) =>
    messages.reduce<number | null>(
      (latest, message) => (latest === null || message.acceptedSequence > latest ? message.acceptedSequence : latest),
      null,
    );
  const protectedWording = (
    previous: readonly { id: string; text: string }[],
    summary: WorkingSummary,
    covered: readonly ContextMessage[],
  ) => {
    const known = new Map([
      ...previous.map(item => [item.id, item.text] as const),
      ...covered.filter(message => message.role === 'user').map(message => [message.id, message.text] as const),
    ]);
    const ids = [...new Set([...previous.map(item => item.id), ...summary.protectedMessageIds])]
      .filter(id => known.get(id))
      .slice(0, 32);
    return ids.map(id => ({ id, text: known.get(id)! }));
  };

  async function automaticContext(
    fence: ReplyFence,
    source: CompactionSource,
    state: NonNullable<Awaited<ReturnType<typeof compactionSnapshot>>>,
    policy: EffectiveCompactionPolicy,
    compactor: ConversationCompactor,
    render: (messages: readonly ContextMessage[], cleaned: ReadonlySet<string>) => ChatMessage[],
    hasFile: (id: string) => boolean,
    tail: readonly ChatMessage[],
    recalled: readonly ChatMessage[] = [],
  ): Promise<ChatMessage[] | 'stale'> {
    let summary = state.summary;
    let wording = state.wording;
    const cleaned = new Set<string>();
    const omitted: string[] = [];
    const current = source.messages.at(-1)!;
    const prior = source.messages.slice(0, -1);
    const shown = () =>
      source.messages.filter(
        message =>
          message === current ||
          ((!summary || message.acceptedSequence > summary.coveredThrough) && !omitted.includes(message.id)),
      );
    const build = () =>
      observeChatDetailSync('render', () => [
        ...(summary ? [summaryBlock(summary.summary, wording), ...recalled] : []),
        ...(omitted.length ? [omittedBlock(omitted)] : []),
        ...render(shown(), cleaned),
        ...tail,
      ]);
    const measure = (messages: ChatMessage[]) =>
      observeChatDetail('context-measure', () =>
        compactor.measure({
          fence,
          model: source.model,
          messages,
          ...(source.project ? { project: source.project } : {}),
          generateTitle: source.generateTitle,
          timeZone: source.timeZone,
        }),
      );
    const fits = (measured: ContextMeasure) => measured.tokens <= measured.window;
    let context = build();
    const before = await measure(context);
    if (!before) return context;
    const threshold = Math.floor((before.window * policy.triggerPercent) / 100);
    if (before.tokens < threshold && !state.requested) return context;
    const latest = latestSequence(prior);
    const trim = async () => {
      const goal = Math.floor((before.window * policy.targetPercent) / 100);
      let measured = await measure(context);
      for (const keepLatest of [true, false]) {
        for (let pass = 0; measured && measured.tokens > goal && pass < 8; pass++) {
          const candidates = shown().filter(
            message => message !== current && !(keepLatest && message.acceptedSequence === latest),
          );
          if (!candidates.length) break;
          let excess = measured.tokens - goal;
          for (const message of candidates) {
            omitted.push(message.id);
            excess -= Math.ceil(Buffer.byteLength(message.text) / 4) + 8;
            if (excess <= 0) break;
          }
          context = build();
          measured = await measure(context);
        }
        if (!measured || fits(measured)) break;
      }
      return context;
    };
    if (state.completed) return fits(before) ? context : trim();
    if (!state.requested && (!policy.automatic || breakerOpen(state.breaker)) && fits(before)) return context;
    const record: CompactionRecord = {
      id: randomUUID(),
      conversationId: fence.conversationId,
      turnId: fence.turnId,
      trigger: state.requested ? 'manual' : 'automatic',
      state: 'failed',
      previousId: summary?.compactionId ?? null,
      coveredThrough: null,
      policyRevision: policy.revision,
      familyId: null,
      fallbackFrom: null,
      before,
      afterTokens: null,
      triggerPercent: policy.triggerPercent,
      targetPercent: policy.targetPercent,
      errorCode: null,
    };
    const persist = async (
      outcome: 'effective' | 'ineffective' | CompactionError,
      next?: { summary: WorkingSummary; coveredThrough: number; protectedIds: string[] },
    ) =>
      guarded(fence, async (tx, chat) => {
        await insertCompaction(tx, record);
        if (
          next &&
          !(await replaceWorkingSummary(tx, {
            conversationId: fence.conversationId,
            compactionId: record.id,
            expectedPrevious: record.previousId,
            coveredThrough: next.coveredThrough,
            summary: next.summary,
            protectedMessageIds: next.protectedIds,
            sources: source.inherited,
          }))
        )
          throw new Error('conversation-turn-stale');
        if (next && source.keepRecall) await queueCompactedMessages(tx, fence.conversationId, next.coveredThrough);
        await recordCleanups(tx, fence.conversationId, record.id, [...cleaned]);
        if (!state.requested) await updateBreaker(tx, fence.conversationId, outcome);
        await insertStatusMessage(tx, fence.conversationId, chat.next_message_sequence, record.id);
        await bumpSequence(tx, fence.conversationId);
        await changed(tx, fence);
      });
    const failed = async (code: CompactionError) => {
      Object.assign(record, { state: 'failed', errorCode: code, afterTokens: null });
      summary = state.summary;
      wording = state.wording;
      context = build();
      if ((await persist(code)) === 'stale') return 'stale' as const;
      return fits(before) ? context : trim();
    };
    for (const message of prior)
      if (latest !== null && message.acceptedSequence < latest && hasFile(message.id)) cleaned.add(message.id);
    if (cleaned.size) {
      context = build();
      const after = await measure(context);
      if (after && after.tokens < threshold && fits(after) && !state.requested) {
        Object.assign(record, { state: 'cleaned', afterTokens: after.tokens });
        return (await persist('effective')) === 'stale' ? 'stale' : context;
      }
    }
    const covered = prior.filter(message => latest !== null && message.acceptedSequence < latest && message.text);
    if (!covered.length) {
      if (!cleaned.size) return failed('compaction-ineffective');
      const after = await measure(context);
      Object.assign(record, { state: 'cleaned', afterTokens: after?.tokens ?? null });
      if ((await persist(after && after.tokens < threshold ? 'effective' : 'ineffective')) === 'stale') return 'stale';
      return !after || fits(after) ? context : trim();
    }
    if (!policy.families.length) return failed('compaction-model-unavailable');
    let result: Awaited<ReturnType<typeof summarize>>;
    try {
      result = await summarize(compactor, fence, policy.families, summary?.summary ?? null, covered);
    } catch (error) {
      if (rethrown(error)) throw error;
      return failed(compactionFailure(error));
    }
    const coveredThrough = Math.max(...covered.map(message => message.acceptedSequence), summary?.coveredThrough ?? 0);
    wording = protectedWording(state.wording, result.summary, covered);
    summary = {
      compactionId: record.id,
      revision: (summary?.revision ?? 0) + 1,
      coveredThrough,
      summary: result.summary,
      protectedMessageIds: wording.map(item => item.id),
      sources: source.inherited,
    };
    context = build();
    const after = await measure(context);
    Object.assign(record, {
      state: 'compacted',
      coveredThrough,
      familyId: result.familyId,
      fallbackFrom: result.fallbackFrom,
      afterTokens: after?.tokens ?? null,
    });
    if (
      (await persist(after && after.tokens < threshold ? 'effective' : 'ineffective', {
        summary: result.summary,
        coveredThrough,
        protectedIds: summary.protectedMessageIds,
      })) === 'stale'
    )
      return 'stale';
    return !after || fits(after) ? context : trim();
  }

  async function recallEarlier(
    fence: ReplyFence,
    query: string,
    verbatim: readonly { id: string }[],
  ): Promise<ChatMessage[]> {
    try {
      if (!(await transaction(fence.workspaceId, tx => keepSentThrough(tx, fence.conversationId)))) return [];
      const excerpts = await searchEarlierMessages({
        workspaceId: fence.workspaceId,
        conversationId: fence.conversationId,
        query,
        exclude: new Set(verbatim.map(item => item.id)),
      });
      if (!excerpts.length) return [];
      const visible = await transaction(fence.workspaceId, async tx => {
        const actor = await turnRequester(tx, fence.conversationId, fence.turnId);
        const roles = new Map<string, 'user' | 'assistant' | null>();
        for (const messageId of new Set(excerpts.map(excerpt => excerpt.messageId))) {
          try {
            roles.set(
              messageId,
              (await readConversationMessage(tx, actor, fence.conversationId, messageId))?.result.role ?? null,
            );
          } catch (error) {
            if (!(error instanceof AccessDenied)) throw error;
            roles.set(messageId, null);
          }
        }
        return excerpts.flatMap(excerpt => {
          const role = roles.get(excerpt.messageId);
          return role ? [{ ...excerpt, role }] : [];
        });
      });
      return visible.length ? [recalledBlock(visible)] : [];
    } catch (error) {
      log('warn', 'dependency', 'call_failed', {
        ...errorAttributes(error),
        operation: 'keep.chat.recall',
        outcome: 'failed',
      });
      return [];
    }
  }

  async function compactTurn(
    fence: ReplyFence,
    source: CompactionSource & {
      requester: HumanActor;
      compaction: Awaited<ReturnType<typeof compactionSnapshot>> | null;
    },
    command: { prompt: string | null; compactionId: string | null },
    policy: EffectiveCompactionPolicy,
    compactor: ConversationCompactor,
  ): Promise<'completed' | 'stale'> {
    const state = source.compaction;
    if (!state) return 'stale';
    const prior = source.messages.slice(0, -1);
    const latest = latestSequence(prior);
    const recent = prior.filter(message => message.acceptedSequence === latest && message.text);
    const prompt = command.prompt ?? policy.outputPrompt;
    const writeHandoff = async (summary: WorkingSummary | null, format: string | null) => {
      if (!policy.families.length)
        return { status: 'failed' as const, errorCode: 'compaction-model-unavailable' as CompactionError };
      try {
        return {
          status: 'completed' as const,
          ...(await handoff(compactor, fence, policy.families, format, summary, recent)),
        };
      } catch (error) {
        if (rethrown(error)) throw error;
        return { status: 'failed' as const, errorCode: compactionFailure(error) };
      }
    };
    const respond = (tx: RuntimeTransaction, chat: { next_message_sequence: number }, compactionId: string) =>
      insertStatusMessage(tx, fence.conversationId, chat.next_message_sequence, compactionId).then(id =>
        finishTurn(tx, fence, id),
      );
    if (command.compactionId) {
      const retryId = command.compactionId;
      const target = await guarded(fence, async tx => {
        const row = z
          .object({ prompt: z.string().nullable() })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT h.prompt FROM ${table(tx, 'tf_conversation_compactions')} c
        LEFT JOIN ${table(tx, 'tf_conversation_handoffs')} h ON h.compaction_id=c.id
        WHERE c.conversation_id=$1 AND c.id=$2`,
                [fence.conversationId, retryId],
              )
            ).rows[0],
          );
        if (!row) return null;
        const summary = (await readWorkingSummary(tx, fence.conversationId, retryId)) ?? state.summary;
        const sources = summary?.sources ?? [];
        return {
          ...row,
          summary: summary?.summary ?? null,
          sources,
          readable: await canReadToolDetails(
            tx,
            source.requester,
            sources,
            null,
            source.project ? fence.conversationId : undefined,
          ),
        };
      });
      if (target === 'stale') return 'stale';
      if (!target) {
        await guarded(fence, tx => failTurn(tx, fence, 'compaction-not-found', 'compaction'));
        return 'stale';
      }
      const written = target.readable
        ? await writeHandoff(target.summary, target.prompt ?? prompt)
        : { status: 'failed' as const, errorCode: 'handoff-unavailable' as const };
      const done = await guarded(fence, async (tx, chat) => {
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_conversation_handoffs')} AS h (compaction_id, conversation_id, status, prompt, text, model_family_id, fallback_from_family_id, error_code, attempts, sources)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9) ON CONFLICT (compaction_id) DO UPDATE SET status=EXCLUDED.status, text=EXCLUDED.text, model_family_id=EXCLUDED.model_family_id,
          fallback_from_family_id=EXCLUDED.fallback_from_family_id, error_code=EXCLUDED.error_code, attempts=h.attempts+1, sources=EXCLUDED.sources, updated_at=clock_timestamp()`,
          [
            retryId,
            fence.conversationId,
            written.status,
            target.prompt ?? prompt,
            written.status === 'completed' ? written.text : null,
            written.status === 'completed' ? written.familyId : null,
            written.status === 'completed' ? written.fallbackFrom : null,
            written.status === 'failed' ? written.errorCode : null,
            JSON.stringify(mergeSources([...source.inherited, ...target.sources])),
          ],
        );
        await respond(tx, chat, retryId);
      });
      return done === 'stale' ? 'stale' : 'completed';
    }
    const covered = prior.filter(message => latest !== null && message.acceptedSequence < latest && message.text);
    const measure = (messages: ChatMessage[]) =>
      observeChatDetail('context-measure', () =>
        compactor.measure({
          fence,
          model: source.model,
          messages,
          ...(source.project ? { project: source.project } : {}),
          generateTitle: false,
          timeZone: source.timeZone,
        }),
      );
    const render = (summary: WorkingSummary | null, wording: readonly { id: string; text: string }[], from: number) =>
      observeChatDetailSync('render', () => [
        ...(summary ? [summaryBlock(summary, wording)] : []),
        ...prior
          .filter(message => message.acceptedSequence > from && message.text)
          .map(({ role, text }) => ({ role, text })),
      ]);
    const before = await measure(
      render(state.summary?.summary ?? null, state.wording, state.summary?.coveredThrough ?? 0),
    );
    const record: CompactionRecord = {
      id: randomUUID(),
      conversationId: fence.conversationId,
      turnId: fence.turnId,
      trigger: 'manual',
      state: 'unchanged',
      previousId: state.summary?.compactionId ?? null,
      coveredThrough: null,
      policyRevision: policy.revision,
      familyId: null,
      fallbackFrom: null,
      before,
      afterTokens: before?.tokens ?? null,
      triggerPercent: policy.triggerPercent,
      targetPercent: policy.targetPercent,
      errorCode: null,
    };
    let next: { summary: WorkingSummary; coveredThrough: number; wording: { id: string; text: string }[] } | null =
      null;
    if (covered.length && !policy.families.length)
      Object.assign(record, { state: 'failed', errorCode: 'compaction-model-unavailable' });
    else if (covered.length)
      try {
        const result = await summarize(compactor, fence, policy.families, state.summary?.summary ?? null, covered);
        const coveredThrough = Math.max(
          ...covered.map(message => message.acceptedSequence),
          state.summary?.coveredThrough ?? 0,
        );
        next = {
          summary: result.summary,
          coveredThrough,
          wording: protectedWording(state.wording, result.summary, covered),
        };
        const after = await measure(render(next.summary, next.wording, coveredThrough));
        Object.assign(record, {
          state: 'compacted',
          coveredThrough,
          familyId: result.familyId,
          fallbackFrom: result.fallbackFrom,
          afterTokens: after?.tokens ?? null,
        });
      } catch (error) {
        if (rethrown(error)) throw error;
        Object.assign(record, { state: 'failed', errorCode: compactionFailure(error) });
      }
    const handoffSummary = next?.summary ?? state.summary?.summary ?? null;
    const written = handoffSummary || recent.length ? await writeHandoff(handoffSummary, prompt) : null;
    const done = await guarded(fence, async (tx, chat) => {
      await insertCompaction(tx, record);
      if (
        next &&
        !(await replaceWorkingSummary(tx, {
          conversationId: fence.conversationId,
          compactionId: record.id,
          expectedPrevious: record.previousId,
          coveredThrough: next.coveredThrough,
          summary: next.summary,
          protectedMessageIds: next.wording.map(item => item.id),
          sources: source.inherited,
        }))
      )
        throw new Error('conversation-turn-stale');
      if (next && source.keepRecall) await queueCompactedMessages(tx, fence.conversationId, next.coveredThrough);
      if (written)
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_conversation_handoffs')} (compaction_id, conversation_id, status, prompt, text, model_family_id, fallback_from_family_id, error_code, attempts, sources) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9)`,
          [
            record.id,
            fence.conversationId,
            written.status,
            prompt,
            written.status === 'completed' ? written.text : null,
            written.status === 'completed' ? written.familyId : null,
            written.status === 'completed' ? written.fallbackFrom : null,
            written.status === 'failed' ? written.errorCode : null,
            JSON.stringify(mergeSources(source.inherited)),
          ],
        );
      await respond(tx, chat, record.id);
    });
    return done === 'stale' ? 'stale' : 'completed';
  }

  return { automaticContext, recallEarlier, compactTurn };
}
