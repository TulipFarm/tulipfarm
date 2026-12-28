import { z } from 'zod';
import type { SlackEvent } from './contracts.ts';
import { callSlackApi } from './web-api.ts';

const pageLimit = 5;
const viewersSchema = z.array(z.looseObject({ is_bot: z.boolean() }));
const pageSchema = z.object({
  authorizations: viewersSchema,
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
const memberEvents = new Set(['message', 'reaction_added', 'reaction_removed']);

export function createSlackEventAudience(options: { token?: string | undefined; fetcher?: typeof fetch }) {
  const { token, fetcher = fetch } = options;
  async function includesBot(event: SlackEvent) {
    if (!token || !memberEvents.has(event.event.type)) return true;
    const named = viewersSchema.safeParse(event.authorizations);
    if (named.data?.some(viewer => viewer.is_bot)) return true;
    const context = z.string().min(1).safeParse(event.event_context).data;
    if (!context) return event.authorizations === undefined;
    let cursor: string | undefined;
    for (let page = 0; page < pageLimit; page++) {
      const result = pageSchema.safeParse(
        await callSlackApi({
          token,
          method: 'apps.event.authorizations.list',
          params: { event_context: context, cursor, limit: 100 },
          fetcher,
        }),
      );
      if (!result.success) break;
      if (result.data.authorizations.some(viewer => viewer.is_bot)) return true;
      cursor = result.data.response_metadata?.next_cursor || undefined;
      if (!cursor) return false;
    }
    throw new Error('slack-event-audience-unavailable');
  }
  return { includesBot };
}
