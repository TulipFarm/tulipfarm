import { conversationEventChannel, conversationNotificationSchema } from '@tulipfarm/conversations/events';
import { createRealtimeSubscriber, type RealtimeSubscriber } from '@tulipfarm/workspace-storage/realtime';
import { log } from '@tulipfarm/observability';

type Target = { workspaceId: string; conversationId: string; turnId: string; id: string };
type Listener = (key: string) => void;
export type SubagentStops = (target: Target, listener: Listener) => () => void;

const keyOf = (target: Target) => `${target.workspaceId}:${target.conversationId}:${target.turnId}:${target.id}`;

export function createSubagentStops(
  env: NodeJS.ProcessEnv = process.env,
  connect: (url?: string) => Promise<RealtimeSubscriber> = url => createRealtimeSubscriber({ url }),
): SubagentStops {
  const listeners = new Map<string, Set<Listener>>();
  let client: RealtimeSubscriber | undefined;
  let opening = false;
  let token = 0;

  function receive(payload: string | undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload ?? '');
    } catch {
      return;
    }
    const result = conversationNotificationSchema.safeParse(parsed);
    if (!result.success || result.data.kind !== 'subagent-stop') return;
    for (const listener of listeners.get(keyOf(result.data)) ?? []) listener(result.data.key);
  }
  function close() {
    token += 1;
    const current = client;
    client = undefined;
    opening = false;
    void current?.close().catch(() => {});
  }
  function open() {
    if (client || opening) return;
    opening = true;
    const attempt = ++token;
    void (async () => {
      const current = await connect(env.VALKEY_URL);
      if (attempt !== token || !listeners.size) {
        await current.close().catch(() => {});
        return;
      }
      client = current;
      opening = false;
      current.on('message', (channel, payload) => {
        if (channel === conversationEventChannel) receive(payload);
      });
      current.on('error', () => {
        if (client === current) close();
      });
      current.on('end', () => {
        if (client === current) close();
      });
      await current.subscribe([conversationEventChannel]);
    })().catch(() => {
      log('warn', 'dependency', 'database_connection_failed', { operation: 'chat.subagent-stop' });
      if (attempt === token) close();
    });
  }
  return (target, listener) => {
    const key = keyOf(target);
    const group = listeners.get(key) ?? new Set();
    group.add(listener);
    listeners.set(key, group);
    open();
    return () => {
      group.delete(listener);
      if (!group.size) listeners.delete(key);
      if (!listeners.size) close();
    };
  };
}
