import { z } from 'zod';
import type { SlackEvent } from './contracts.ts';
import type { SlackAudience } from './personal-events.ts';
import { callSlackApi } from './web-api.ts';

const pageLimit = 5;
const viewersSchema = z.array(z.looseObject({ is_bot: z.boolean(), user_id: z.string().optional() }));
const pageSchema = z.object({
  authorizations: viewersSchema,
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
const memberEvents = new Set(['message', 'reaction_added', 'reaction_removed']);
const membersOf = (viewers: z.infer<typeof viewersSchema>) =>
  viewers.flatMap(viewer => (viewer.is_bot || !viewer.user_id ? [] : [viewer.user_id]));

export function createSlackEventAudience(options: { token?: string | undefined; fetcher?: typeof fetch }) {
  const { token, fetcher = fetch } = options;
  async function of(event: SlackEvent, everyone = false): Promise<SlackAudience> {
    if (!token || !memberEvents.has(event.event.type)) return { bot: true, members: [] };
    const named = viewersSchema.safeParse(event.authorizations).data ?? [];
    let bot = named.some(viewer => viewer.is_bot);
    if (bot && !everyone) return { bot, members: [] };
    const context = z.string().min(1).safeParse(event.event_context).data;
    if (!context) return { bot: bot || event.authorizations === undefined, members: membersOf(named) };
    const members: string[] = [];
    let cursor: string | undefined;
    try {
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
        bot ||= result.data.authorizations.some(viewer => viewer.is_bot);
        members.push(...membersOf(result.data.authorizations));
        if (bot && !everyone) return { bot, members: [] };
        cursor = result.data.response_metadata?.next_cursor || undefined;
        if (!cursor) return { bot, members };
      }
    } catch (error) {
      if (!bot) throw error;
    }
    if (bot) return { bot, members: [] };
    throw new Error('slack-event-audience-unavailable');
  }
  return { of, includesBot: async (event: SlackEvent) => (await of(event)).bot };
}
