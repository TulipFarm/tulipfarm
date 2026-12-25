import { EventEmitter } from 'node:events';
import { Redis } from 'ioredis';

export type RealtimeStreamEntry = {
  id: string;
  payload: string;
};

export type PublishRealtimeOptions = {
  streamKey?: string;
  streamMaxLen?: number;
  streamTtlSeconds?: number;
};

export type RealtimeSubscriber = {
  subscribe(channels: readonly string[]): Promise<void>;
  publish(channel: string, payload: string): Promise<void>;
  on(event: 'message', listener: (channel: string, payload: string) => void): void;
  on(event: 'error' | 'end', listener: () => void): void;
  close(): Promise<void>;
};

const defaultTurnStreamTtlSeconds = 600;
const defaultConversationStreamMaxLen = 200;
const defaultConversationStreamTtlSeconds = 600;

export function turnStreamKey(
  workspaceId: string,
  conversationId: string,
  turnId: string,
  generation: number,
  epoch: number,
): string {
  return `tf:turn-stream:${workspaceId}:${conversationId}:${turnId}:${generation}:${epoch}`;
}

export function conversationStreamKey(workspaceId: string, conversationId: string): string {
  return `tf:conv-stream:${workspaceId}:${conversationId}`;
}

function configuredValkeyUrl(override?: string): string | null {
  const value = (override ?? process.env.VALKEY_URL ?? '').trim();
  return value.length > 0 ? value : null;
}

type MemoryStreamRecord = {
  expiresAt: number;
  entries: RealtimeStreamEntry[];
};

type MemoryBufferRecord = {
  expiresAt: number;
  value: string;
};

const memoryBus = new EventEmitter();
memoryBus.setMaxListeners(0);
const memoryBuffers = new Map<string, MemoryBufferRecord>();
const memoryStreams = new Map<string, MemoryStreamRecord>();
let memoryStreamSeq = 0;

function readMemoryBuffer(key: string): string | null {
  const entry = memoryBuffers.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    memoryBuffers.delete(key);
    return null;
  }
  return entry.value;
}

function writeMemoryBuffer(key: string, value: string, ttlSeconds: number): void {
  memoryBuffers.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
}

function appendMemoryStream(streamKey: string, payload: string, maxLen: number, ttlSeconds: number): string {
  const id = `${Date.now()}-${++memoryStreamSeq}`;
  const now = Date.now();
  const existing = memoryStreams.get(streamKey);
  const entries = existing && existing.expiresAt > now ? existing.entries : [];
  entries.push({ id, payload });
  if (entries.length > maxLen) entries.splice(0, entries.length - maxLen);
  memoryStreams.set(streamKey, { entries, expiresAt: now + ttlSeconds * 1000 });
  return id;
}

function readMemoryStreamAfter(streamKey: string, afterId: string, count: number): RealtimeStreamEntry[] {
  const record = memoryStreams.get(streamKey);
  if (!record || record.expiresAt <= Date.now()) {
    memoryStreams.delete(streamKey);
    return [];
  }
  if (afterId === '0' || afterId === '0-0') return record.entries.slice(0, count);
  const index = record.entries.findIndex(entry => entry.id === afterId);
  if (index === -1) return [];
  return record.entries.slice(index + 1, index + 1 + count);
}

let sharedPublisher: Redis | null = null;
let sharedPublisherUrl: string | null = null;

function waitForReady(client: Redis, timeoutMs = 500): Promise<boolean> {
  if (client.status === 'ready') return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.off('ready', onReady);
      client.off('error', onFail);
      client.off('end', onFail);
      resolve(ok);
    };
    const onReady = () => finish(true);
    const onFail = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    client.once('ready', onReady);
    client.once('error', onFail);
    client.once('end', onFail);
  });
}

async function getReadyPublisher(url: string): Promise<Redis | null> {
  const client = getPublisher(url);
  if (client.status === 'ready') return client;
  const ready = await waitForReady(client);
  return ready ? client : null;
}

function getPublisher(url: string): Redis {
  if (sharedPublisher && sharedPublisherUrl === url) return sharedPublisher;
  if (sharedPublisher) {
    sharedPublisher.disconnect();
    sharedPublisher = null;
  }
  const client = new Redis(url, {
    maxRetriesPerRequest: 2,
    enableOfflineQueue: false,
    retryStrategy: attempt => Math.min(attempt * 100, 2000),
  });
  client.on('error', () => {});
  client.on('connect', () => {
    const stream = (client as unknown as { stream?: { unref?: () => void } }).stream;
    stream?.unref?.();
  });
  sharedPublisher = client;
  sharedPublisherUrl = url;
  return client;
}

export async function closeRealtimePublisher(): Promise<void> {
  if (!sharedPublisher) return;
  const client = sharedPublisher;
  sharedPublisher = null;
  sharedPublisherUrl = null;
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
}

export function resetInMemoryRealtimeForTests(): void {
  memoryBuffers.clear();
  memoryStreams.clear();
  memoryBus.removeAllListeners();
}

export async function appendConversationStream(
  streamKey: string,
  payload: string,
  options?: { maxLen?: number; ttlSeconds?: number },
): Promise<string | undefined> {
  const maxLen = options?.maxLen ?? defaultConversationStreamMaxLen;
  const ttl = options?.ttlSeconds ?? defaultConversationStreamTtlSeconds;
  const url = configuredValkeyUrl();
  if (!url) return appendMemoryStream(streamKey, payload, maxLen, ttl);
  try {
    const client = await getReadyPublisher(url);
    if (!client) return undefined;
    const results = await client
      .pipeline()
      .xadd(streamKey, 'MAXLEN', '~', String(maxLen), '*', 'payload', payload)
      .expire(streamKey, ttl)
      .exec();
    const id = results?.[0]?.[1];
    return typeof id === 'string' ? id : undefined;
  } catch {
    return undefined;
  }
}

export async function publishRealtimeEvent(
  channel: string,
  payload: string,
  options?: PublishRealtimeOptions,
): Promise<void> {
  const url = configuredValkeyUrl();
  if (!url) {
    if (options?.streamKey) {
      appendMemoryStream(
        options.streamKey,
        payload,
        options.streamMaxLen ?? defaultConversationStreamMaxLen,
        options.streamTtlSeconds ?? defaultConversationStreamTtlSeconds,
      );
    }
    queueMicrotask(() => {
      memoryBus.emit(channel, payload);
    });
    return;
  }

  try {
    const client = await getReadyPublisher(url);
    if (!client) return;
    if (options?.streamKey) {
      const maxLen = options.streamMaxLen ?? defaultConversationStreamMaxLen;
      const ttl = options.streamTtlSeconds ?? defaultConversationStreamTtlSeconds;
      await client
        .pipeline()
        .publish(channel, payload)
        .xadd(options.streamKey, 'MAXLEN', '~', String(maxLen), '*', 'payload', payload)
        .expire(options.streamKey, ttl)
        .exec();
      return;
    }
    await client.publish(channel, payload);
  } catch {
    return;
  }
}

export async function setTurnStreamBuffer(
  key: string,
  value: string,
  ttlSeconds = defaultTurnStreamTtlSeconds,
): Promise<void> {
  const url = configuredValkeyUrl();
  if (!url) {
    writeMemoryBuffer(key, value, ttlSeconds);
    return;
  }
  try {
    const client = await getReadyPublisher(url);
    if (!client) return;
    await client.set(key, value, 'EX', ttlSeconds);
  } catch {
    return;
  }
}

export async function getTurnStreamBuffer(key: string): Promise<string | null> {
  const url = configuredValkeyUrl();
  if (!url) return readMemoryBuffer(key);
  try {
    const client = await getReadyPublisher(url);
    if (!client) return null;
    return await client.get(key);
  } catch {
    return null;
  }
}

export async function deleteTurnStreamBuffer(key: string): Promise<void> {
  const url = configuredValkeyUrl();
  if (!url) {
    memoryBuffers.delete(key);
    return;
  }
  try {
    const client = await getReadyPublisher(url);
    if (!client) return;
    await client.del(key);
  } catch {
    return;
  }
}

export async function readConversationStreamAfter(
  streamKey: string,
  afterId: string,
  count = 200,
): Promise<RealtimeStreamEntry[] | null> {
  const url = configuredValkeyUrl();
  if (!url) return readMemoryStreamAfter(streamKey, afterId, count);
  try {
    const client = await getReadyPublisher(url);
    if (!client) return null;
    const response = await client.xread('COUNT', String(count), 'STREAMS', streamKey, afterId);
    if (!response || response.length === 0) return [];
    const entries: RealtimeStreamEntry[] = [];
    for (const [, rawEntries] of response) {
      for (const [id, fields] of rawEntries) {
        const payloadIndex = fields.indexOf('payload');
        const payload = payloadIndex >= 0 ? fields[payloadIndex + 1] : undefined;
        if (typeof payload === 'string') entries.push({ id, payload });
      }
    }
    return entries;
  } catch {
    return null;
  }
}

export async function conversationStreamChangedWithin(streamKey: string, windowMs: number): Promise<boolean | null> {
  const since = Date.now() - windowMs;
  const url = configuredValkeyUrl();
  if (!url) {
    const latest = readMemoryStreamAfter(streamKey, '0', Infinity).at(-1);
    return !!latest && Number(latest.id.split('-')[0]) >= since;
  }
  try {
    const client = await getReadyPublisher(url);
    if (!client) return null;
    return (await client.xrange(streamKey, String(since), '+', 'COUNT', 1)).length > 0;
  } catch {
    return null;
  }
}

export async function createRealtimeSubscriber(options?: { url?: string | undefined }): Promise<RealtimeSubscriber> {
  const url = configuredValkeyUrl(options?.url);
  if (!url) {
    const emitter = new EventEmitter();
    const subscribed = new Map<string, (payload: string) => void>();
    return {
      async subscribe(channels) {
        for (const channel of channels) {
          if (subscribed.has(channel)) continue;
          const handler = (payload: string) => {
            emitter.emit('message', channel, payload);
          };
          subscribed.set(channel, handler);
          memoryBus.on(channel, handler);
        }
      },
      async publish(channel, payload) {
        queueMicrotask(() => {
          memoryBus.emit(channel, payload);
        });
      },
      on(event: 'message' | 'error' | 'end', listener: (...args: never[]) => void) {
        emitter.on(event, listener as (...args: unknown[]) => void);
      },
      async close() {
        for (const [channel, handler] of subscribed) {
          memoryBus.off(channel, handler);
        }
        subscribed.clear();
        emitter.emit('end');
        emitter.removeAllListeners();
      },
    };
  }

  const subscriber = new Redis(url, {
    lazyConnect: true,
    retryStrategy: () => null,
    enableReadyCheck: true,
    maxRetriesPerRequest: 2,
  });
  const emitter = new EventEmitter();
  subscriber.on('message', (channel: string, payload: string) => {
    emitter.emit('message', channel, payload);
  });
  subscriber.on('error', () => {
    if (emitter.listenerCount('error') > 0) emitter.emit('error');
  });
  subscriber.on('end', () => {
    emitter.emit('end');
  });
  try {
    await subscriber.connect();
  } catch (error) {
    subscriber.removeAllListeners();
    subscriber.disconnect();
    throw error;
  }

  return {
    async subscribe(channels) {
      if (channels.length > 0) await subscriber.subscribe(...channels);
    },
    async publish(channel, payload) {
      const client = await getReadyPublisher(url);
      if (client) await client.publish(channel, payload);
    },
    on(event: 'message' | 'error' | 'end', listener: (...args: never[]) => void) {
      emitter.on(event, listener as (...args: unknown[]) => void);
    },
    async close() {
      subscriber.removeAllListeners();
      try {
        await subscriber.quit();
      } catch {
        subscriber.disconnect();
      }
      emitter.emit('end');
      emitter.removeAllListeners();
    },
  };
}
