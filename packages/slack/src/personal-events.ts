import { z } from 'zod';
import type { AuthorizationTransaction } from '@tulipfarm/access';
import { hasSlackMessages } from '@tulipfarm/workspace-storage/proactivity';
import { commonCompatibility, qualified, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { slackId, type SlackEvent } from './contracts.ts';
import { extractSlackUserMentions } from './message-content.ts';

type Route = { workspaceId: string; installationId: string; generation: number };
export type SlackAudience = { bot: boolean; members: string[] };

const timestamp = z.string().regex(/^\d{1,16}\.\d{6}$/);
const partSchema = z.object({
  user: z.string().optional(),
  text: z.string().default(''),
  thread_ts: timestamp.optional(),
});
const eventSchema = z.object({
  type: z.literal('message'),
  subtype: z.string().optional(),
  channel: slackId,
  channel_type: z.enum(['im', 'mpim', 'channel', 'group']),
  ts: timestamp,
  deleted_ts: timestamp.optional(),
  message: partSchema.extend({ ts: timestamp }).optional(),
  previous_message: partSchema.optional(),
});

function messageOf(envelope: SlackEvent) {
  const event = eventSchema.safeParse(envelope.event).data;
  if (!event) return null;
  const { channel, channel_type: type } = event;
  if (event.subtype === 'message_deleted')
    return event.deleted_ts
      ? { channel, type, ts: event.deleted_ts, deleted: true, ...(event.previous_message ?? { text: '' }) }
      : null;
  if (event.subtype === 'message_changed')
    return event.message ? { channel, type, deleted: false, ...event.message } : null;
  return { channel, type, ts: event.ts, deleted: false, ...partSchema.parse(envelope.event) };
}

export function createSlackPersonalEvents(options: {
  runtime: Pick<ReturnType<typeof createWorkspaceRuntime>, 'transaction'>;
  settings: { teams: string[] } | null;
}) {
  const { runtime, settings } = options;
  const optedIn = async (tx: AuthorizationTransaction, route: Route) => {
    if (!hasSlackMessages(tx)) return [];
    const table = (name: string) => qualified(tx.schema, name);
    const { rows } = await tx.client.query(
      `SELECT s.id,s.account_id FROM ${table('tf_message_sources')} s
       JOIN ${table('tf_slack_identities')} p ON p.membership_id=s.membership_id AND p.user_id=s.user_id
         AND p.installation_id=s.integration_id AND p.slack_user_id=s.account_id
       JOIN ${table('tf_slack_installations')} i ON i.id=p.installation_id AND i.generation=p.generation
       WHERE s.app='slack' AND s.enabled AND s.agreed AND p.state='authorized' AND p.credential IS NOT NULL
         AND i.id=$1 AND i.generation=$2 AND i.state='active' AND i.team_id=ANY($3::text[])
         AND NOT EXISTS (SELECT 1 FROM ${table('tf_slack_user_revocations')} v
           WHERE v.installation_id=i.id AND v.generation=i.generation AND v.slack_user_id=p.slack_user_id)
       ORDER BY s.id`,
      [route.installationId, route.generation, settings?.teams ?? []],
    );
    return z.array(z.object({ id: z.uuid(), account_id: slackId })).parse(rows);
  };
  const transaction = <T>(route: Route, run: (tx: AuthorizationTransaction) => Promise<T>) =>
    runtime.transaction(route.workspaceId, commonCompatibility, run);

  return {
    async of(route: Route, envelope: SlackEvent) {
      if (!settings?.teams.includes(envelope.team_id)) return null;
      const message = messageOf(envelope);
      if (!message || !(await transaction(route, tx => optedIn(tx, route))).length) return null;
      const { channel, type, ts, thread_ts: thread } = message;
      const personal = type === 'im' || type === 'mpim';
      const base = `${envelope.team_id}/${channel}`;
      const conversations = personal
        ? [...(!thread || thread === ts ? [base] : []), ...(thread ? [`${base}/${thread}`] : [])]
        : [`${base}/${thread ?? ts}`];
      return {
        everyone: type === 'mpim',
        async record({ bot, members }: SlackAudience) {
          if (type === 'im' ? bot : !personal && !bot) return;
          const mentioned = extractSlackUserMentions([message.text]).filter(id => id !== message.user);
          const readers = new Set(personal ? members : mentioned);
          await transaction(route, async tx => {
            const sources = await optedIn(tx, route);
            const pointers = qualified(tx.schema, 'tf_slack_message_pointers');
            const ids = sources.map(source => source.id);
            await tx.client.query(
              `UPDATE ${pointers} SET version=gen_random_uuid(),seen_at=clock_timestamp()
               WHERE source_id=ANY($1::uuid[]) AND conversation_id=ANY($2::text[])`,
              [ids, personal ? [...conversations, base] : conversations],
            );
            if (!message.deleted)
              await tx.client.query(
                `INSERT INTO ${pointers} (source_id,conversation_id)
                 SELECT source_id,conversation_id FROM unnest($1::uuid[]) source_id, unnest($2::text[]) conversation_id
                 ORDER BY source_id,conversation_id ON CONFLICT DO NOTHING`,
                [sources.filter(source => readers.has(source.account_id)).map(source => source.id), conversations],
              );
            await tx.client.query(`DELETE FROM ${pointers} WHERE seen_at<clock_timestamp()-interval '15 days'`);
          });
        },
      };
    },
  };
}
