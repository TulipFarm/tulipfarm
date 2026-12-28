import { z } from 'zod';
import {
  AccessDenied,
  currentMember,
  lockAuthorization,
  resolveHuman,
  type AuthorizationTransaction,
  type HumanActor,
} from '@tulipfarm/access';
import { watchIntegrationRecommendations } from '@tulipfarm/integrations/authorization';
import type { AppAccount, AppSession, Judgement, MessageApp, SendReply } from '@tulipfarm/messages/app';
import { MessageError } from '@tulipfarm/messages/contracts';
import { hasSlackMessages } from '@tulipfarm/workspace-storage/proactivity';
import { commonCompatibility, qualified, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { slackId } from './contracts.ts';
import { storedCredentialSchema, type slackCredentialCipher } from './credentials.ts';
import { requireSlackInstallationUse } from './installation-access.ts';
import { extractSlackUserMentions, normalizeSlackContent, slackMessageText } from './message-content.ts';
import { slackRecommendations } from './recommendations.ts';
import { callSlackApi, SlackApiError } from './web-api.ts';

export { createSlackPersonalEvents } from './personal-events.ts';

export type SlackMessageSettings = {
  appId: string;
  cipher: ReturnType<typeof slackCredentialCipher>;
  teams: string[];
  fetcher?: typeof fetch;
};
type Runtime = Pick<ReturnType<typeof createWorkspaceRuntime>, 'transaction'>;
type Busy = (workspaceId: string, actor: HumanActor, from: Date, to: Date) => ReturnType<AppSession['busy']>;

const historyLimit = 15;
const threadPages = 10;
const contextMessages = 10;
const mentionLimit = 20;
const pointerLimit = 500;
const slackbot = 'USLACKBOT';
const spokenSubtypes = new Set(['file_share', 'thread_broadcast']);
const timestamp = z.string().regex(/^\d{1,16}\.\d{6}$/);
const identitySchema = z.object({
  id: z.uuid(),
  installation_id: z.uuid(),
  generation: z.number().int().positive(),
  team_id: slackId,
  bot_user_id: slackId,
  slack_user_id: slackId,
  scopes: z.array(z.string()),
  credential: storedCredentialSchema,
});
type Identity = z.infer<typeof identitySchema>;
const messageSchema = z.object({
  user: slackId.optional(),
  bot_id: z.string().optional(),
  subtype: z.string().optional(),
  ts: timestamp,
  text: z.string().default(''),
  blocks: z.array(z.unknown()).optional(),
  attachments: z.array(z.unknown()).optional(),
  files: z.array(z.unknown()).optional(),
  edited: z.object({ ts: timestamp }).optional(),
  reply_count: z.number().int().optional(),
  reply_users: z.array(z.string()).optional(),
});
type Message = z.infer<typeof messageSchema>;
type Spoken = Message & { user: string };
const pageSchema = z.object({
  messages: z.array(messageSchema),
  has_more: z.boolean().optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
const channelSchema = z.object({
  channel: z.object({
    name: z.string().optional(),
    is_archived: z.boolean().optional(),
    is_im: z.boolean().optional(),
    is_mpim: z.boolean().optional(),
    user: slackId.optional(),
  }),
});
const userSchema = z.object({
  user: z.object({
    is_bot: z.boolean().optional(),
    name: z.string().optional(),
    real_name: z.string().optional(),
    profile: z.object({ display_name: z.string().optional(), real_name: z.string().optional() }).optional(),
  }),
});
const conversationSchema = z.tuple([slackId, slackId]).or(z.tuple([slackId, slackId, timestamp]));

const table = (tx: AuthorizationTransaction, name: string) => qualified(tx.schema, `tf_slack_${name}`);
const available =
  <A extends unknown[], T>(run: (...input: A) => Promise<T>) =>
  async (...input: A) => {
    try {
      return await run(...input);
    } catch (error) {
      if (error instanceof MessageError) throw error;
      throw new MessageError('app-unavailable', { cause: error });
    }
  };

const loadIdentity = available(
  async (
    settings: SlackMessageSettings | null,
    tx: AuthorizationTransaction,
    actor: HumanActor,
    need: 'read' | 'send',
    installationId?: string,
  ) => {
    if (!settings || !hasSlackMessages(tx)) throw new AccessDenied();
    await currentMember(tx, actor);
    const { rows } = await tx.client.query(
      `SELECT p.id,p.installation_id,p.generation,i.team_id,i.bot_user_id,p.slack_user_id,p.scopes,p.credential
       FROM ${table(tx, 'identities')} p
       JOIN ${table(tx, 'installations')} i ON i.id=p.installation_id AND i.generation=p.generation
       WHERE p.user_id=$1 AND p.membership_id=$2 AND p.state='authorized' AND p.credential IS NOT NULL
         AND i.state='active' AND i.app_id=$3 AND i.team_id=ANY($4::text[]) AND ($5::uuid IS NULL OR i.id=$5)
         AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'user_revocations')} v
           WHERE v.installation_id=i.id AND v.generation=i.generation AND v.slack_user_id=p.slack_user_id)
       ORDER BY i.id LIMIT 1`,
      [actor.userId, actor.membershipId, settings.appId, settings.teams, installationId ?? null],
    );
    const identity = identitySchema.parse(rows[0]);
    await requireSlackInstallationUse(tx, actor, identity.installation_id);
    const { rotation } = identity.credential;
    if (rotation && (rotation.state !== 'ready' || rotation.expiresAt <= Date.now())) throw new AccessDenied();
    if (need === 'send' && !identity.scopes.includes('chat:write')) throw new AccessDenied();
    return identity;
  },
);

const accountOf = (identity: Identity): AppAccount => ({
  integrationId: identity.installation_id,
  accountId: identity.slack_user_id,
  generation: identity.generation,
});

function memberCalls(options: {
  runtime: Runtime;
  settings: SlackMessageSettings;
  workspaceId: string;
  actor: HumanActor;
  identity: Identity;
}) {
  const { runtime, settings, workspaceId, actor, identity } = options;
  const token = settings.cipher.decrypt(
    {
      workspaceId,
      installationId: identity.installation_id,
      generation: identity.generation,
      kind: 'user',
      identityId: identity.id,
      membershipId: actor.membershipId,
      slackUserId: identity.slack_user_id,
    },
    identity.credential,
  );
  const rejected = () =>
    runtime.transaction(workspaceId, commonCompatibility, async tx => {
      const recommendations = await watchIntegrationRecommendations(tx, identity.installation_id, () =>
        slackRecommendations(tx, identity.installation_id),
      );
      await tx.client.query(
        `UPDATE ${table(tx, 'identities')}
         SET credential=jsonb_set(credential,'{rotation}','{"state":"reconnect-required"}'::jsonb)
         WHERE id=$1 AND generation=$2 AND state='authorized' AND credential=$3::jsonb`,
        [identity.id, identity.generation, JSON.stringify(identity.credential)],
      );
      await recommendations();
    });
  return async (method: string, params: Record<string, string | number | boolean | undefined>, effect = false) => {
    try {
      return await callSlackApi({ token, method, params, fetcher: settings.fetcher ?? fetch, effect });
    } catch (error) {
      if (error instanceof SlackApiError && error.code === 'provider-auth-rejected') await rejected();
      throw error;
    }
  };
}

function plainText(value: string, nameOf: (id: string) => string) {
  return value
    .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id: string) => `@${nameOf(id)}`)
    .replace(/<#[A-Z0-9]+(?:\|([^>]*))?>/g, (_, name?: string) => `#${name || 'channel'}`)
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<![^>|]*(?:\|([^>]*))?>/g, (_, label?: string) => label ?? '')
    .replace(/<mailto:([^>|]+)(?:\|[^>]*)?>/g, '$1')
    .replace(/<((?:https?|slack):[^>|]+)(?:\|([^>]*))?>/g, (_, url: string, label?: string) =>
      label && label !== url ? `${label} (${url})` : url,
    )
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

function rawText({ text, blocks, attachments, files }: Message) {
  try {
    return slackMessageText(normalizeSlackContent({ text, attachments, files, blocks: text ? undefined : blocks }));
  } catch {
    return text;
  }
}

type Judged = { judgement: Judgement; message?: Spoken; spoken: Spoken[]; subject: string };

function slackSession(options: {
  identity: Identity;
  call: ReturnType<typeof memberCalls>;
  sourceVersion: (conversationId: string) => Promise<string | null>;
}) {
  const { identity, call } = options;
  const own = identity.slack_user_id;
  const bud = identity.bot_user_id;
  const channels = new Map<string, Promise<z.infer<typeof channelSchema>['channel']>>();
  const people = new Map<string, Promise<{ name: string; bot: boolean } | null>>();
  const person = (id: string) => {
    const lookup = async () => {
      try {
        const { user } = userSchema.parse(await call('users.info', { user: id }));
        const name = [user.profile?.display_name, user.profile?.real_name, user.real_name, user.name].find(Boolean);
        return { name: (name ?? '').slice(0, 200), bot: user.is_bot ?? false };
      } catch (error) {
        if (error instanceof SlackApiError && error.code !== 'provider-error') throw error;
        return null;
      }
    };
    const found = people.get(id) ?? lookup();
    people.set(id, found);
    return found;
  };
  const channel = (id: string) => {
    const found =
      channels.get(id) ?? call('conversations.info', { channel: id }).then(value => channelSchema.parse(value).channel);
    channels.set(id, found);
    return found;
  };
  async function messagesIn(channelId: string, thread: string | undefined) {
    if (!thread) {
      const page = pageSchema.parse(await call('conversations.history', { channel: channelId, limit: historyLimit }));
      return page.messages.toReversed();
    }
    const messages: Message[] = [];
    let cursor: string | undefined;
    for (let count = 0; count < threadPages; count++) {
      const page = pageSchema.parse(
        await call('conversations.replies', { channel: channelId, ts: thread, limit: 200, cursor }),
      );
      messages.push(...page.messages);
      cursor = page.response_metadata?.next_cursor || undefined;
      if (!cursor) return messages;
    }
    return null;
  }
  async function spokenIn(messages: Message[]) {
    const spoken: Spoken[] = [];
    for (const message of messages) {
      const { user } = message;
      if (!user || (message.subtype && !spokenSubtypes.has(message.subtype))) continue;
      if (user !== own) {
        if (user === bud || user === slackbot) continue;
        if (message.bot_id && ((await person(user))?.bot ?? true)) continue;
      }
      spoken.push({ ...message, user });
    }
    return spoken;
  }
  async function judge(conversationId: string): Promise<Judged> {
    const nothing = (kind: 'gone' | 'skip'): Judged => ({ judgement: { kind }, spoken: [], subject: '' });
    const parsed = conversationSchema.safeParse(conversationId.split('/'));
    if (!parsed.success || parsed.data[0] !== identity.team_id) return nothing('gone');
    const [, channelId, thread] = parsed.data;
    let info: Awaited<ReturnType<typeof channel>>;
    let messages: Message[] | null;
    try {
      info = await channel(channelId);
      if (info.is_archived || (info.is_im && (!info.user || [own, bud, slackbot].includes(info.user))))
        return nothing('skip');
      messages = await messagesIn(channelId, thread);
    } catch (error) {
      if (error instanceof AccessDenied) return nothing('gone');
      throw error;
    }
    if (!messages) return nothing('skip');
    if (!messages.length) return nothing('gone');
    const spoken = await spokenIn(messages);
    const personal = Boolean(info.is_im || info.is_mpim);
    const mentions = (message: Spoken) => extractSlackUserMentions([rawText(message)]);
    const subject = info.is_im ? 'Direct message' : info.is_mpim ? 'Group message' : `#${info.name ?? 'channel'}`;
    const result = (judgement: Judgement, message?: Spoken): Judged => ({
      judgement,
      spoken,
      subject,
      ...(message ? { message } : {}),
    });
    const lastOwn = spoken.findLastIndex(message => message.user === own);
    const candidate = personal
      ? spoken.at(-1)
      : spoken.findLast((message, index) => index > lastOwn && mentions(message).includes(own));
    if (!candidate) return result({ kind: lastOwn >= 0 ? 'answered' : 'skip' });
    if (candidate.user === own) return result({ kind: 'answered' });
    if (!thread && candidate.reply_count)
      return result({ kind: candidate.reply_users?.includes(own) ? 'answered' : 'skip' });
    const mentioned = mentions(candidate);
    if (mentioned.includes(bud)) return result({ kind: 'skip' });
    return result(
      {
        kind: 'waiting',
        message: {
          id: [channelId, candidate.ts, ...(candidate.edited ? [candidate.edited.ts] : [])].join(':'),
          receivedAt: Math.floor(Number(candidate.ts) * 1000),
          from: { name: (await person(candidate.user))?.name ?? '', address: candidate.user },
          replyToDiffers: false,
          direct: !info.is_mpim || !mentioned.length || mentioned.includes(own),
          canReply: identity.scopes.includes('chat:write'),
          automatic: false,
          mailingList: false,
        },
      },
      candidate,
    );
  }
  async function textOf({ spoken, subject, message }: Judged) {
    if (!message) return null;
    const recent = spoken.slice(0, spoken.indexOf(message) + 1).slice(-contextMessages);
    const names = new Map<string, string>();
    const mentioned = extractSlackUserMentions(recent.toReversed().map(rawText)).slice(0, mentionLimit);
    for (const id of new Set([...recent.map(entry => entry.user), ...mentioned]))
      names.set(id, (await person(id))?.name ?? '');
    const nameOf = (id: string) => names.get(id) || id;
    const text = plainText(rawText(message), nameOf).slice(0, 32_000);
    if (!text) return null;
    return {
      subject: subject.slice(0, 500),
      message: text,
      rfcMessageId: null,
      thread: recent.map(entry => ({
        from:
          entry.user === own
            ? ('the person' as const)
            : entry.user === message.user
              ? ('the sender' as const)
              : ('someone else' as const),
        name: nameOf(entry.user),
        sentAt: new Date(Number(entry.ts) * 1000).toISOString(),
        text: plainText(rawText(entry), nameOf).slice(0, 8000),
      })),
    };
  }
  return {
    person,
    conversation: available(async (conversationId: string) => {
      const version = await options.sourceVersion(conversationId);
      return { version, judgement: (await judge(conversationId)).judgement };
    }),
    read: available(async (conversationId: string) => {
      const version = await options.sourceVersion(conversationId);
      const judged = await judge(conversationId);
      return { version, judgement: judged.judgement, text: await textOf(judged) };
    }),
  };
}

export function slackMessages(options: {
  runtime: Runtime;
  settings: SlackMessageSettings | null;
  busy?: Busy;
}): MessageApp {
  const { runtime, settings, busy } = options;
  return {
    id: 'slack',
    account: async (tx, actor, need, integrationId) =>
      accountOf(await loadIdentity(settings, tx, actor, need, integrationId)),
    describe: async () => null,
    link(conversationId) {
      const [team = '', channel = '', thread] = conversationId.split('/');
      return `https://app.slack.com/client/${team}/${channel}${thread ? `/thread/${channel}-${thread}` : ''}`;
    },
    async sendStatus(tx, sendId) {
      if (!hasSlackMessages(tx)) return 'not-sent';
      const { rows } = await tx.client.query(`SELECT status FROM ${table(tx, 'reply_sends')} WHERE id=$1`, [sendId]);
      if (rows[0]?.status === 'succeeded') return 'sent';
      return rows[0] && rows[0].status !== 'failed' ? 'unknown' : 'not-sent';
    },
    open: available(async (workspaceId, actor, account) => {
      if (!settings) throw new AccessDenied();
      const transaction = <T>(run: (tx: AuthorizationTransaction) => Promise<T>) =>
        runtime.transaction(workspaceId, commonCompatibility, run);
      const identity = await transaction(async tx => {
        await lockAuthorization(tx);
        return loadIdentity(settings, tx, actor, 'read', account.integrationId);
      });
      if (identity.slack_user_id !== account.accountId || identity.generation !== account.generation)
        throw new MessageError('message-stale');
      const call = memberCalls({ runtime, settings, workspaceId, actor, identity });
      const pointers = (tx: AuthorizationTransaction) =>
        `${table(tx, 'message_pointers')} p JOIN ${qualified(tx.schema, 'tf_message_sources')} s ON s.id=p.source_id
         AND s.app='slack' AND s.membership_id=$1`;
      const session = slackSession({
        identity,
        call,
        sourceVersion: conversationId =>
          transaction(async tx => {
            const { rows } = await tx.client.query(`SELECT p.version FROM ${pointers(tx)} WHERE p.conversation_id=$2`, [
              actor.membershipId,
              conversationId,
            ]);
            return z.uuid().optional().parse(rows[0]?.version) ?? null;
          }),
      });
      const name = (await session.person(identity.slack_user_id))?.name;
      return {
        ownAddresses: [name ? `@${name}` : identity.slack_user_id],
        changes: available(() =>
          transaction(async tx =>
            z.array(z.object({ id: z.string(), version: z.string() })).parse(
              (
                await tx.client.query(
                  `SELECT p.conversation_id AS id,p.version FROM ${pointers(tx)}
                   WHERE p.seen_at>clock_timestamp()-interval '15 days' ORDER BY p.seen_at DESC LIMIT ${pointerLimit}`,
                  [actor.membershipId],
                )
              ).rows,
            ),
          ),
        ),
        conversation: session.conversation,
        read: session.read,
        busy: available(async (from, to) =>
          busy ? busy(workspaceId, actor, from, to) : { kind: 'not-connected' as const },
        ),
      };
    }),
  };
}

export function slackSender(options: { runtime: Runtime; settings: SlackMessageSettings | null }): SendReply {
  const { runtime, settings } = options;
  return async input => {
    const { workspaceId, account, commandId } = input;
    const [, channel, thread] = conversationSchema.parse(input.conversationId.split('/'));
    if (!settings) throw new MessageError('app-unavailable');
    await input.hold(commandId);
    const { actor, identity } = await runtime.transaction(workspaceId, commonCompatibility, async tx => {
      await lockAuthorization(tx);
      const actor = await resolveHuman(tx, input.userId);
      const identity = await loadIdentity(settings, tx, actor, 'send', account.integrationId);
      if (identity.slack_user_id !== account.accountId || identity.generation !== account.generation)
        throw new MessageError('message-stale');
      await tx.client.query(
        `INSERT INTO ${table(tx, 'reply_sends')} (id,membership_id,installation_id,generation) VALUES ($1,$2,$3,$4)`,
        [commandId, actor.membershipId, identity.installation_id, identity.generation],
      );
      return { actor, identity };
    });
    let status = 'succeeded';
    try {
      await memberCalls({ runtime, settings, workspaceId, actor, identity })(
        'chat.postMessage',
        {
          channel,
          text: input.body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
          thread_ts: thread,
          mrkdwn: false,
          unfurl_links: false,
          unfurl_media: false,
        },
        true,
      );
    } catch (error) {
      status = error instanceof SlackApiError && error.code === 'outcome-unknown' ? 'outcome-unknown' : 'failed';
    }
    await runtime.transaction(workspaceId, commonCompatibility, tx =>
      tx.client.query(`UPDATE ${table(tx, 'reply_sends')} SET status=$2 WHERE id=$1 AND status='executing'`, [
        commandId,
        status,
      ]),
    );
  };
}
