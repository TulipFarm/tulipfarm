import {
  applyStreamProgress,
  applyStreamText,
  conversationStreamEvents,
  streamChangeSchema,
  streamProgressSchema,
  streamTextSchema,
  type StreamProgress,
  type StreamTextState,
} from '@tulipfarm/conversations/events';
import { applyStreamTool, streamToolSchema, type StreamTool } from '@tulipfarm/conversations/events';
import { applyStreamSubagents, streamSubagentsSchema, type StreamSubagents } from '@tulipfarm/conversations/events';
import { streamLayoutCallsSchema, type RendererCall } from '@tulipfarm/conversations/events';
import { flushSync } from 'react-dom';

export type LiveSubagents = StreamSubagents & { receivedAt: number };
export type ConversationStreamStatus = 'connecting' | 'open' | 'unavailable';
export type ConversationStreamChange = { history: boolean; plans: boolean; unlessFresh?: boolean };
export type ConversationStreamSnapshot = {
  status: ConversationStreamStatus;
  previews: ReadonlyMap<string, StreamTextState>;
  layouts?: ReadonlyMap<string, StreamTextState>;
  layoutCalls?: ReadonlyMap<string, readonly RendererCall[]>;
  progress: ReadonlyMap<string, StreamProgress>;
  tools?: ReadonlyMap<string, StreamTool>;
  subagents?: ReadonlyMap<string, LiveSubagents>;
};

type Source = {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void;
  close(): void;
};
type Timer = ReturnType<typeof setTimeout>;
export type ConversationStreamEnvironment = {
  connect: (url: string) => Source;
  setTimeout: (callback: () => void, ms: number) => Timer;
  clearTimeout: (timer: Timer | undefined) => void;
  commit?: (publish: () => void) => void;
};

export const streamTiming = { coalesce: 100, reconnect: 2000, unavailableRetry: 60_000, failureLimit: 3 };

export const browserStreamEnvironment: ConversationStreamEnvironment = {
  connect: url => new EventSource(url, { withCredentials: true }),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: timer => clearTimeout(timer),
  commit: flushSync,
};

export function createConversationStream(
  url: string,
  changed: (change: ConversationStreamChange) => void,
  environment: ConversationStreamEnvironment = browserStreamEnvironment,
) {
  let snapshot: ConversationStreamSnapshot = {
    status: 'connecting',
    previews: new Map(),
    progress: new Map(),
  };
  const listeners = new Set<() => void>();
  let source: Source | undefined;
  let failures = 0;
  let opened = false;
  let reconnect: Timer | undefined;
  let refetch: Timer | undefined;
  let pending: ConversationStreamChange = { history: false, plans: false };
  let openedOnly = false;
  let quiet = false;

  const publish = (next: Partial<ConversationStreamSnapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of listeners) listener();
  };
  const invalidate = (change: ConversationStreamChange = { history: true, plans: true }) => {
    pending = { history: pending.history || change.history, plans: pending.plans || change.plans };
    openedOnly = false;
    if (refetch !== undefined) return;
    refetch = environment.setTimeout(() => {
      refetch = undefined;
      const next = openedOnly && quiet ? { ...pending, unlessFresh: true } : pending;
      pending = { history: false, plans: false };
      openedOnly = false;
      changed(next);
    }, streamTiming.coalesce);
  };
  const close = () => {
    environment.clearTimeout(reconnect);
    reconnect = undefined;
    source?.close();
    source = undefined;
  };
  const connect = () => {
    close();
    opened = false;
    if (snapshot.status !== 'connecting') publish({ status: 'connecting' });
    const current = environment.connect(url);
    source = current;
    current.addEventListener('open', () => {
      if (source !== current) return;
      failures = 0;
      opened = true;
      publish({ status: 'open', tools: new Map(), subagents: new Map() });
      const alone = refetch === undefined;
      invalidate();
      openedOnly = alone;
      quiet = false;
    });
    current.addEventListener(conversationStreamEvents.current, () => {
      if (source === current) quiet = true;
    });
    current.addEventListener('error', () => {
      if (source !== current) return;
      const failed = !opened;
      opened = false;
      if (failed) failures++;
      close();
      publish({ status: 'connecting' });
      if (!failed) invalidate();
      if (failures >= streamTiming.failureLimit) {
        publish({ status: 'unavailable' });
        reconnect = environment.setTimeout(restart, streamTiming.unavailableRetry);
        return;
      }
      reconnect = environment.setTimeout(connect, streamTiming.reconnect * 2 ** Math.max(0, failures - 1));
    });
    current.addEventListener(conversationStreamEvents.changed, event => {
      if (source !== current) return;
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        data = null;
      }
      const change = streamChangeSchema.safeParse(data);
      invalidate(
        change.success && change.data.planId && !change.data.turnId
          ? { history: false, plans: true }
          : { history: true, plans: !change.success || !!change.data.planId },
      );
    });
    current.addEventListener(conversationStreamEvents.resync, () => {
      if (source === current) {
        publish({ tools: new Map(), subagents: new Map() });
        invalidate();
      }
    });
    current.addEventListener(conversationStreamEvents.tool, event => {
      if (source !== current) return;
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      const update = streamToolSchema.safeParse(data);
      if (!update.success) return;
      const previous = snapshot.tools?.get(update.data.id);
      const next = applyStreamTool(previous, update.data);
      if (next === previous) return;
      const tools = new Map(snapshot.tools).set(update.data.id, next);
      if (environment.commit) environment.commit(() => publish({ tools }));
      else publish({ tools });
      invalidate({ history: true, plans: false });
    });
    current.addEventListener(conversationStreamEvents.subagents, event => {
      if (source !== current) return;
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      const update = streamSubagentsSchema.safeParse(data);
      if (!update.success) return;
      const previous = snapshot.subagents?.get(update.data.id);
      if (applyStreamSubagents(previous, update.data) === previous) return;
      publish({
        subagents: new Map(snapshot.subagents).set(update.data.id, { ...update.data, receivedAt: Date.now() }),
      });
    });
    current.addEventListener(conversationStreamEvents.text, event => {
      if (source !== current) return;
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      const update = streamTextSchema.safeParse(data);
      if (!update.success) return;
      const previous = snapshot.previews.get(update.data.turnId);
      const next = applyStreamText(previous, update.data);
      if (next === previous) return;
      publish({ previews: new Map(snapshot.previews).set(update.data.turnId, next) });
    });
    current.addEventListener(conversationStreamEvents.layout, event => {
      if (source !== current) return;
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      const update = streamTextSchema.safeParse(data);
      if (!update.success) return;
      const previous = snapshot.layouts?.get(update.data.turnId);
      const next = applyStreamText(previous, update.data);
      if (next === previous) return;
      publish({ layouts: new Map(snapshot.layouts).set(update.data.turnId, next) });
    });
    current.addEventListener(conversationStreamEvents.layoutCalls, event => {
      if (source !== current) return;
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      const update = streamLayoutCallsSchema.safeParse(data);
      if (update.success)
        publish({ layoutCalls: new Map(snapshot.layoutCalls).set(update.data.messageId, update.data.calls) });
    });
    current.addEventListener(conversationStreamEvents.progress, event => {
      if (source !== current) return;
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      const update = streamProgressSchema.safeParse(data);
      if (!update.success) return;
      const previous = snapshot.progress.get(update.data.turnId);
      const next = applyStreamProgress(previous, update.data);
      if (next === previous) return;
      publish({ progress: new Map(snapshot.progress).set(update.data.turnId, next) });
      if (next.status === 'done') invalidate({ history: true, plans: false });
    });
  };
  function restart() {
    failures = 0;
    connect();
  }
  function start() {
    if (snapshot.status === 'unavailable' || (!source && reconnect === undefined)) restart();
  }

  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    resume() {
      changed({ history: true, plans: true });
      start();
    },
    retry() {
      if (snapshot.status === 'unavailable') restart();
    },
    stop() {
      close();
      environment.clearTimeout(refetch);
      refetch = undefined;
      pending = { history: false, plans: false };
      if (snapshot.status === 'open') publish({ status: 'connecting' });
    },
  };
}

export type ConversationStream = ReturnType<typeof createConversationStream>;
