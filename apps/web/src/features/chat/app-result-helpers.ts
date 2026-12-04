import type { ConversationMessage } from './conversation-api';

export type AppResultReference = NonNullable<ConversationMessage['tools'][number]['apps']>[number];

export function appResults(tools: ConversationMessage['tools']): AppResultReference[] {
  const byId = new Map<string, AppResultReference>();
  for (const tool of tools) {
    if (tool.status !== 'completed' || !tool.apps?.length) continue;
    for (const reference of tool.apps) {
      const previous = byId.get(reference.appId);
      byId.set(reference.appId, {
        ...previous,
        ...reference,
        kind: reference.kind ?? previous?.kind,
        buildStatus: reference.buildStatus ?? previous?.buildStatus,
        published: reference.published ?? previous?.published,
        liveUrl: reference.liveUrl ?? previous?.liveUrl,
      });
    }
  }
  return [...byId.values()];
}
