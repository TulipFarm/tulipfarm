import type { AuthorizationTransaction } from '@tulipfarm/access';
import {
  conversationEventChannel,
  type ConversationNotification,
  type StreamIdentity,
  type StreamLayoutCalls,
  type StreamProgress,
  type StreamTool,
  type SubagentCard,
} from './events.ts';
import type { ConversationRuntime, ReplyFence } from './runtime.ts';
import { afterCommit, commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import {
  appendConversationStream,
  conversationStreamKey,
  getTurnStreamBuffer,
  publishRealtimeEvent,
  setTurnStreamBuffer,
  turnStreamKey,
} from '@tulipfarm/workspace-storage/realtime';
import { log } from '@tulipfarm/observability';
import type { SourceDependency } from '@tulipfarm/access';

type TextNotification = Extract<ConversationNotification, { kind: 'text' | 'layout' }>;
type Address = { workspaceId: string; conversationId: string };

export const stoppedReplyVersion = 47;

export const notificationPayloadLimit = 7000;
const payloadBytes = (payload: unknown) => Buffer.byteLength(JSON.stringify(payload));

async function publishConversationNotification(payload: ConversationNotification) {
  const serialized = JSON.stringify(payload);
  const streamId = await appendConversationStream(
    conversationStreamKey(payload.workspaceId, payload.conversationId),
    serialized,
  );
  return publishRealtimeEvent(
    conversationEventChannel,
    streamId ? JSON.stringify({ ...payload, streamId }) : serialized,
  );
}

export async function notifyConversationChange(
  tx: Pick<AuthorizationTransaction, 'client'>,
  change: Address & { turnId?: string; settled?: boolean; planId?: string },
) {
  const payload: ConversationNotification = { kind: 'changed', ...change };
  afterCommit(tx.client, () => {
    void publishConversationNotification(payload);
  });
}

export async function notifyLayoutCalls(
  tx: Pick<AuthorizationTransaction, 'client'>,
  update: Address & StreamLayoutCalls,
) {
  const payload: ConversationNotification = { kind: 'layout-calls', ...update };
  if (payloadBytes(payload) < notificationPayloadLimit) {
    afterCommit(tx.client, () => {
      void publishConversationNotification(payload);
    });
  }
}

export async function notifyConversationTool(
  tx: Pick<AuthorizationTransaction, 'client'>,
  update: Address & StreamTool,
) {
  const payload: ConversationNotification = { kind: 'tool', ...update };
  afterCommit(tx.client, () => {
    void publishConversationNotification(payload);
  });
}

export function streamTextPayloads(
  address: Address,
  identity: StreamIdentity,
  published: string | null,
  next: string,
  seq: number,
  kind: TextNotification['kind'] = 'text',
): TextNotification[] {
  if (published === next) return [];
  const payload = (seq: number, offset: number, text: string): TextNotification => ({
    kind,
    ...address,
    ...identity,
    seq,
    offset,
    text,
    reset: offset === 0,
  });
  const whole = payload(seq, 0, next);
  if (payloadBytes(whole) <= notificationPayloadLimit) return [whole];
  const payloads: TextNotification[] = [];
  let offset = published !== null && next.startsWith(published) ? published.length : 0;
  while (offset < next.length) {
    const number = seq + payloads.length;
    let room = notificationPayloadLimit - payloadBytes(payload(number, offset, ''));
    let end = offset;
    for (const character of next.slice(offset)) {
      room -= payloadBytes(character) - 2;
      if (room < 0) break;
      end += character.length;
    }
    payloads.push(payload(number, offset, next.slice(offset, end)));
    offset = end;
  }
  return payloads;
}

export type ReplyProgress = Pick<StreamProgress, 'step' | 'round' | 'status' | 'tool' | 'toolRounds'>;
export type ReplyTextPublisher = {
  update(step: number, text: string): void;
  progress(update: ReplyProgress): void;
  subagents(id: string, cards: readonly SubagentCard[]): void;
  layout(step: number, json: string): void;
  close(): Promise<void>;
};

const heartbeatInterval = 10_000;
const heartbeatLimit = 30;

export function createReplyTextPublisher(
  runtime: ConversationRuntime,
  fence: ReplyFence,
  interval = 200,
  closeTimeout = 2000,
  sources: () => readonly SourceDependency[] = () => [],
  layoutInterval = 100,
): ReplyTextPublisher {
  const address = { workspaceId: fence.workspaceId, conversationId: fence.conversationId };
  let latest: { step: number; text: string } | null = null;
  let sent: { step: number; text: string | null; seq: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flight: Promise<void> | null = null;
  let startedAt = -Infinity;
  let closed = false;
  let progressed: Promise<void> = Promise.resolve();
  let progressSeq = 0;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const subagentCards = new Map<string, { seq: number; cards: readonly SubagentCard[] | null }>();
  let subagentTimer: ReturnType<typeof setTimeout> | null = null;

  const bufferKey = turnStreamKey(fence.workspaceId, fence.conversationId, fence.turnId, fence.generation, fence.epoch);
  let firstTextRecorded = false;
  let lastBufferedText = '';
  let bufferChain: Promise<void> = Promise.resolve();

  function writeBuffer(nextText?: string): Promise<void> {
    const step = bufferChain.then(async () => {
      if (nextText !== undefined) lastBufferedText = nextText;
      let bufferedText = lastBufferedText;
      if (!bufferedText && nextText === undefined) {
        const existingRaw = await getTurnStreamBuffer(bufferKey);
        if (existingRaw) {
          try {
            const parsed = JSON.parse(existingRaw) as { generation?: unknown; epoch?: unknown; text?: unknown };
            if (
              parsed.generation === fence.generation &&
              parsed.epoch === fence.epoch &&
              typeof parsed.text === 'string'
            ) {
              bufferedText = parsed.text;
              lastBufferedText = bufferedText;
            }
          } catch {}
        }
      }
      await setTurnStreamBuffer(
        bufferKey,
        JSON.stringify({
          generation: fence.generation,
          epoch: fence.epoch,
          text: bufferedText,
          sources: sources(),
        }),
      );
    });
    bufferChain = step.catch(() => {});
    return step;
  }

  function flushSubagents() {
    subagentTimer = null;
    const payloads: ConversationNotification[] = [];
    for (const [id, entry] of subagentCards) {
      if (!entry.cards) continue;
      payloads.push({
        kind: 'subagents',
        ...address,
        turnId: fence.turnId,
        generation: fence.generation,
        epoch: fence.epoch,
        id,
        seq: entry.seq++,
        agents: [...entry.cards],
      });
      entry.cards = null;
    }
    const fitting = payloads.filter(payload => payloadBytes(payload) < notificationPayloadLimit);
    if (!fitting.length) return;
    progressed = progressed
      .then(async () => {
        for (const payload of fitting) await publishConversationNotification(payload);
      })
      .catch(() => {});
  }

  const pending = () => latest !== null && (latest.step !== sent?.step || latest.text !== sent.text);

  let layoutLatest: { step: number; json: string } | null = null;
  let layoutSent: { step: number; json: string | null; seq: number } | null = null;
  let layoutTimer: ReturnType<typeof setTimeout> | null = null;
  let layoutFlight: Promise<void> | null = null;
  let layoutStartedAt = -Infinity;
  const layoutPending = () =>
    layoutLatest !== null && (layoutLatest.step !== layoutSent?.step || layoutLatest.json !== layoutSent.json);

  async function publishLayout() {
    if (!layoutLatest || !layoutPending()) return;
    const { step, json } = layoutLatest;
    const current = layoutSent?.step === step ? layoutSent : { step, json: null, seq: 0 };
    const payloads = streamTextPayloads(
      address,
      { turnId: fence.turnId, generation: fence.generation, epoch: fence.epoch, step },
      current.json,
      json,
      current.seq,
      'layout',
    );
    layoutSent = { step, json: null, seq: current.seq + payloads.length };
    layoutStartedAt = Date.now();
    try {
      await writeBuffer();
      for (const payload of payloads) await publishConversationNotification(payload);
      layoutSent = { step, json, seq: layoutSent.seq };
    } catch {
      log('warn', 'activity', 'call_failed', { operation: 'chat.layout-stream', 'error.type': 'publish-failed' });
    }
  }

  function scheduleLayout() {
    if (closed || layoutTimer || layoutFlight || !layoutPending()) return;
    layoutTimer = setTimeout(
      () => {
        layoutTimer = null;
        layoutFlight = publishLayout().finally(() => {
          layoutFlight = null;
          scheduleLayout();
        });
      },
      Math.max(0, layoutStartedAt + layoutInterval - Date.now()),
    );
    layoutTimer.unref?.();
  }

  async function publish() {
    if (!latest || !pending()) return;
    const { step, text } = latest;
    const current = sent?.step === step ? sent : { step, text: null, seq: 0 };
    const payloads = streamTextPayloads(
      address,
      { turnId: fence.turnId, generation: fence.generation, epoch: fence.epoch, step },
      current.text,
      text,
      current.seq,
    );
    sent = { step, text: null, seq: current.seq + payloads.length };
    startedAt = Date.now();
    try {
      if (!firstTextRecorded && text.trim()) {
        firstTextRecorded = true;
        try {
          await runtime.transaction(fence.workspaceId, commonCompatibility, async tx => {
            if (tx.commonVersion >= 1)
              await tx.client.query(
                `UPDATE ${qualified(tx.schema, 'tf_conversation_turns')} SET timing_first_text_at=clock_timestamp()
          WHERE id=$1 AND conversation_id=$2 AND generation=$3 AND attempt_epoch=$4 AND status='processing'
            AND lease_until>clock_timestamp() AND timing_started_at IS NOT NULL AND timing_first_text_at IS NULL`,
                [fence.turnId, fence.conversationId, fence.generation, fence.epoch],
              );
          });
        } catch {
          log('warn', 'activity', 'call_failed', { operation: 'chat.text-stream', 'error.type': 'first-text-timing' });
        }
      }
      await writeBuffer(text);
      for (const payload of payloads) await publishConversationNotification(payload);
      sent = { step, text, seq: sent.seq };
    } catch {
      log('warn', 'activity', 'call_failed', { operation: 'chat.text-stream', 'error.type': 'publish-failed' });
    }
  }

  function schedule() {
    if (closed || timer || flight || !pending()) return;
    timer = setTimeout(
      () => {
        timer = null;
        flight = publish().finally(() => {
          flight = null;
          schedule();
        });
      },
      Math.max(0, startedAt + interval - Date.now()),
    );
    timer.unref?.();
  }

  return {
    layout(step, json) {
      if (closed) return;
      layoutLatest = { step, json };
      scheduleLayout();
    },
    subagents(id, cards) {
      if (closed) return;
      const entry = subagentCards.get(id) ?? { seq: 0, cards: null };
      entry.cards = cards;
      subagentCards.set(id, entry);
      if (subagentTimer) return;
      subagentTimer = setTimeout(flushSubagents, interval);
      subagentTimer.unref?.();
    },
    update(step, text) {
      if (closed) return;
      latest = { step, text };
      schedule();
    },
    progress({ step, round, status, tool, toolRounds }) {
      if (closed) return;
      const send = () => {
        const payload: ConversationNotification = {
          kind: 'progress',
          ...address,
          turnId: fence.turnId,
          generation: fence.generation,
          epoch: fence.epoch,
          step,
          round,
          ...(status ? { status, toolRounds: toolRounds ?? 0, seq: progressSeq++ } : {}),
          ...(status === 'tool' && tool ? { tool: tool.slice(0, 64) } : {}),
        };
        progressed = progressed.then(() => publishConversationNotification(payload)).catch(() => {});
      };
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      send();
      if (!status || status === 'done') return;
      let beats = 0;
      heartbeat = setInterval(() => {
        send();
        if (++beats < heartbeatLimit || !heartbeat) return;
        clearInterval(heartbeat);
        heartbeat = null;
      }, heartbeatInterval);
      heartbeat.unref?.();
    },
    async close() {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      if (timer) clearTimeout(timer);
      timer = null;
      if (layoutTimer) clearTimeout(layoutTimer);
      layoutTimer = null;
      if (subagentTimer) {
        clearTimeout(subagentTimer);
        flushSubagents();
      }
      let expire: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>(resolve => {
        expire = setTimeout(resolve, closeTimeout);
      });
      try {
        await Promise.race([
          (async () => {
            await flight;
            await publish();
            await layoutFlight;
            await publishLayout();
            await progressed;
          })(),
          deadline,
        ]);
      } catch {
      } finally {
        clearTimeout(expire);
      }
    },
  };
}
