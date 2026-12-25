import { randomUUID } from 'node:crypto';
import { createBackgroundJob } from '@tulipfarm/observability';
import {
  applyStreamProgress,
  applyStreamText,
  conversationEventChannel,
  conversationNotificationSchema,
  conversationStreamEvents,
  type StreamChange,
  type StreamLayoutCalls,
  type StreamPresence,
  type StreamProgress,
  type StreamText,
  type StreamTextState,
  type StreamTool,
  type StreamSubagents,
} from '@tulipfarm/conversations/events';
import { recommendationEventChannel } from '@tulipfarm/workspace-storage/recommendations';
import { createRealtimeSubscriber, type RealtimeSubscriber } from '@tulipfarm/workspace-storage/realtime';
import { recommendationNotificationSchema, type RecommendationStreamEvent } from '@tulipfarm/recommendations/contracts';

export type ConversationStreamEvent =
  | { event: typeof conversationStreamEvents.text; data: StreamText }
  | { event: typeof conversationStreamEvents.layout; data: StreamText }
  | { event: typeof conversationStreamEvents.layoutCalls; data: StreamLayoutCalls }
  | { event: typeof conversationStreamEvents.changed; data: StreamChange }
  | { event: typeof conversationStreamEvents.progress; data: StreamProgress }
  | { event: typeof conversationStreamEvents.tool; data: StreamTool }
  | { event: typeof conversationStreamEvents.subagents; data: StreamSubagents }
  | { event: typeof conversationStreamEvents.presence; data: StreamPresence }
  | { event: typeof conversationStreamEvents.resync; data: Record<string, never> }
  | { event: typeof conversationStreamEvents.current; data: Record<string, never> };

export function concealStreamDetails(event: ConversationStreamEvent): ConversationStreamEvent {
  switch (event.event) {
    case 'text':
    case 'layout':
      return { event: event.event, data: { ...event.data, text: '', offset: 0, reset: true } };
    case 'tool':
      return { event: 'tool', data: { ...event.data, presentation: { label: 'Used a tool', brand: null } } };
    case 'progress': {
      const { tool: _tool, ...data } = event.data;
      return { event: 'progress', data };
    }
    case 'subagents':
      return {
        event: 'subagents',
        data: {
          ...event.data,
          agents: event.data.agents.map(({ key, kind, status, credits, elapsedMs }) => ({
            key,
            kind,
            status,
            credits,
            elapsedMs,
            name: 'Assistant',
            role: 'Used a tool',
          })),
        },
      };
    default:
      return event;
  }
}

export type ConversationEventHub = {
  healthy(): boolean;
  subscribe(
    workspaceId: string,
    conversationId: string,
    listener: (event: ConversationStreamEvent, id?: string) => void,
  ): () => void;
  subscribeRecommendations(
    workspaceId: string,
    membershipId: string,
    listener: (event: RecommendationStreamEvent) => void,
  ): () => void;
  snapshot(workspaceId: string, conversationId: string): ConversationStreamEvent[];
  close(): void;
};

export type ConversationEventHubOptions = {
  connect?: () => Promise<RealtimeSubscriber>;
  probeTimeoutMs?: number;
  backoffMs?: { initial: number; maximum: number };
  idleMs?: number;
  maxBuffers?: number;
  log?: (message: string) => void;
};

type Preview = {
  address: string;
  state?: StreamTextState;
  layout?: StreamTextState;
  progress?: StreamProgress;
  touched: number;
};
type Status = 'connecting' | 'healthy' | 'closed';

const resync: ConversationStreamEvent = { event: conversationStreamEvents.resync, data: {} };

export function parseConversationStreamEvent(
  payload: string | undefined,
): { workspaceId: string; conversationId: string; event: ConversationStreamEvent; streamId?: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload ?? '');
  } catch {
    return null;
  }
  const result = conversationNotificationSchema.safeParse(parsed);
  if (!result.success || result.data.kind === 'subagent-stop') return null;
  const { workspaceId, conversationId, streamId } = result.data;
  const wrap = (event: ConversationStreamEvent) =>
    streamId ? { workspaceId, conversationId, event, streamId } : { workspaceId, conversationId, event };
  if (result.data.kind === 'subagents') {
    const {
      kind: _kind,
      workspaceId: _workspaceId,
      conversationId: _conversationId,
      streamId: _streamId,
      ...update
    } = result.data;
    return wrap({ event: conversationStreamEvents.subagents, data: update });
  }
  if (result.data.kind === 'tool') {
    const {
      kind: _kind,
      workspaceId: _workspaceId,
      conversationId: _conversationId,
      streamId: _streamId,
      ...update
    } = result.data;
    return wrap({ event: conversationStreamEvents.tool, data: update });
  }
  if (result.data.kind === 'layout-calls') {
    const {
      kind: _kind,
      workspaceId: _workspaceId,
      conversationId: _conversationId,
      streamId: _streamId,
      ...update
    } = result.data;
    return wrap({ event: conversationStreamEvents.layoutCalls, data: update });
  }
  if (result.data.kind === 'layout') {
    const {
      kind: _kind,
      workspaceId: _workspaceId,
      conversationId: _conversationId,
      streamId: _streamId,
      ...update
    } = result.data;
    return wrap({ event: conversationStreamEvents.layout, data: update });
  }
  if (result.data.kind === 'text') {
    const {
      kind: _kind,
      workspaceId: _workspaceId,
      conversationId: _conversationId,
      streamId: _streamId,
      ...update
    } = result.data;
    return wrap({ event: conversationStreamEvents.text, data: update });
  }
  if (result.data.kind === 'progress') {
    const {
      kind: _kind,
      workspaceId: _workspaceId,
      conversationId: _conversationId,
      streamId: _streamId,
      ...update
    } = result.data;
    return wrap({ event: conversationStreamEvents.progress, data: update });
  }
  if (result.data.kind === 'access-revoked') {
    return wrap(resync);
  }
  if (result.data.kind === 'presence') {
    const {
      kind: _kind,
      workspaceId: _workspaceId,
      conversationId: _conversationId,
      streamId: _streamId,
      ...update
    } = result.data;
    return wrap({ event: conversationStreamEvents.presence, data: update });
  }
  const {
    kind: _kind,
    workspaceId: _workspaceId,
    conversationId: _conversationId,
    streamId: _streamId,
    ...change
  } = result.data;
  return wrap({ event: conversationStreamEvents.changed, data: change });
}

export function createConversationEventHub(options: ConversationEventHubOptions = {}): ConversationEventHub {
  const connect = options.connect ?? (() => createRealtimeSubscriber());
  const probeTimeoutMs = options.probeTimeoutMs ?? 5_000;
  const backoff = options.backoffMs ?? { initial: 1_000, maximum: 30_000 };
  const idleMs = options.idleMs ?? 300_000;
  const maxBuffers = options.maxBuffers ?? 5_000;
  const subscribers = new Map<string, Set<(event: ConversationStreamEvent, id?: string) => void>>();
  const recommendationSubscribers = new Map<string, Set<(event: RecommendationStreamEvent) => void>>();
  const previews = new Map<string, Preview>();
  let status: Status = 'connecting';
  let current: RealtimeSubscriber | undefined;
  let wake: (() => void) | undefined;

  const closed = () => status === 'closed';
  const address = (workspaceId: string, conversationId: string) => `${workspaceId}:${conversationId}`;
  function broadcast(event: ConversationStreamEvent, target?: string, id?: string) {
    const groups = target ? [subscribers.get(target)] : [...subscribers.values()];
    for (const listener of groups.flatMap(group => (group ? [...group] : []))) listener(event, id);
  }
  function touch(key: string, preview: Preview) {
    previews.delete(key);
    previews.set(key, preview);
    if (previews.size > maxBuffers) previews.delete(previews.keys().next().value!);
  }
  function resyncRecommendations() {
    for (const group of recommendationSubscribers.values()) for (const listener of group) listener({ kind: 'resync' });
  }
  function receiveRecommendation(payload: string | undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload ?? '');
    } catch {
      return;
    }
    const result = recommendationNotificationSchema.safeParse(parsed);
    if (!result.success) return;
    const group = recommendationSubscribers.get(address(result.data.workspaceId, result.data.membershipId));
    if (group) for (const listener of group) listener(result.data);
  }
  function receive(payload: string | undefined) {
    const parsed = parseConversationStreamEvent(payload);
    if (!parsed) return;
    const target = address(parsed.workspaceId, parsed.conversationId);
    const { event } = parsed;
    if (event.event === 'layout') {
      const key = `${target}:${event.data.turnId}`;
      const previous = previews.get(key);
      touch(key, {
        ...previous,
        address: target,
        layout: applyStreamText(previous?.layout, event.data),
        touched: Date.now(),
      });
    } else if (event.event === 'text') {
      const key = `${target}:${event.data.turnId}`;
      const previous = previews.get(key);
      touch(key, {
        ...previous,
        address: target,
        state: applyStreamText(previous?.state, event.data),
        touched: Date.now(),
      });
    } else if (event.event === 'progress') {
      const key = `${target}:${event.data.turnId}`;
      const previous = previews.get(key);
      touch(key, {
        ...previous,
        address: target,
        progress: applyStreamProgress(previous?.progress, event.data),
        touched: Date.now(),
      });
    } else if (event.event === 'changed' && event.data.settled && event.data.turnId) {
      previews.delete(`${target}:${event.data.turnId}`);
    }
    broadcast(event, target, parsed.streamId);
  }

  async function listen(client: RealtimeSubscriber) {
    const probe = `probe:${randomUUID()}`;
    let probed!: () => void;
    const received = new Promise<'ready'>(resolve => {
      probed = () => resolve('ready');
    });
    const lost = new Promise<'lost'>(resolve => {
      const drop = () => {
        resolve('lost');
        if (status !== 'healthy' || current !== client) return;
        status = 'connecting';
        previews.clear();
        broadcast(resync);
        resyncRecommendations();
      };
      client.on('error', drop);
      client.on('end', drop);
    });
    client.on('message', (channel, payload) => {
      if (channel === recommendationEventChannel) {
        receiveRecommendation(payload);
        return;
      }
      if (channel !== conversationEventChannel) return;
      if (payload === probe) probed();
      else receive(payload);
    });
    await client.subscribe([conversationEventChannel, recommendationEventChannel]);
    await client.publish(conversationEventChannel, probe);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), probeTimeoutMs);
    });
    const outcome = await Promise.race([received, lost, timeout]);
    clearTimeout(timer);
    if (outcome !== 'ready') throw new Error(`conversation event probe ${outcome}`);
    if (closed()) return;
    status = 'healthy';
    broadcast(resync);
    resyncRecommendations();
    await lost;
  }

  async function run() {
    for (let failures = 0; !closed(); failures++) {
      try {
        current = await connect();
        if (closed()) break;
        await listen(current);
        failures = 0;
      } catch (error) {
        options.log?.(`Conversation event listener failed: ${error instanceof Error ? error.message : 'unknown'}`);
      } finally {
        const closing = current;
        current = undefined;
        await closing?.close().catch(() => {});
      }
      if (closed()) break;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(backoff.maximum, backoff.initial * 2 ** failures));
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
    }
  }

  const previewJob = createBackgroundJob('conversation-stream-expiry', Math.min(idleMs, 60_000) / 1000);
  const sweep = setInterval(
    () =>
      previewJob.runSync(() => {
        const cutoff = Date.now() - idleMs;
        for (const [key, preview] of previews) {
          if (preview.touched >= cutoff) break;
          previews.delete(key);
        }
      }),
    Math.min(idleMs, 60_000),
  );
  sweep.unref();
  void run();

  return {
    healthy: () => status === 'healthy',
    subscribe(workspaceId, conversationId, listener) {
      const target = address(workspaceId, conversationId);
      const group = subscribers.get(target) ?? new Set();
      subscribers.set(target, group.add(listener));
      return () => {
        group.delete(listener);
        if (!group.size && subscribers.get(target) === group) subscribers.delete(target);
      };
    },
    subscribeRecommendations(workspaceId, membershipId, listener) {
      const target = address(workspaceId, membershipId);
      const group = recommendationSubscribers.get(target) ?? new Set();
      recommendationSubscribers.set(target, group.add(listener));
      return () => {
        group.delete(listener);
        if (!group.size && recommendationSubscribers.get(target) === group) recommendationSubscribers.delete(target);
      };
    },
    snapshot(workspaceId, conversationId) {
      const target = address(workspaceId, conversationId);
      return [...previews.values()]
        .filter(preview => preview.address === target)
        .flatMap(({ state, layout, progress }): ConversationStreamEvent[] => [
          ...(progress ? [{ event: conversationStreamEvents.progress, data: progress }] : []),
          ...(state?.complete
            ? [
                {
                  event: conversationStreamEvents.text,
                  data: { ...state.identity, seq: state.seq, offset: 0, text: state.text, reset: true },
                },
              ]
            : []),
          ...(layout?.complete
            ? [
                {
                  event: conversationStreamEvents.layout,
                  data: { ...layout.identity, seq: layout.seq, offset: 0, text: layout.text, reset: true },
                },
              ]
            : []),
        ]);
    },
    close() {
      status = 'closed';
      clearInterval(sweep);
      previewJob.close();
      wake?.();
      const closing = current;
      current = undefined;
      void closing?.close().catch(() => {});
    },
  };
}
