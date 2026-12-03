import { z } from 'zod';
import { AccessDenied, type AuthorizationTransaction } from '@tulipfarm/access';
import { log } from '@tulipfarm/observability';
import { messageSchema, postBotMessage, type slackCredentialCipher } from '@tulipfarm/slack';
import { qualified } from '@tulipfarm/workspace-storage/runtime';

type SlackMessage = NonNullable<Parameters<typeof postBotMessage>[0]['presentation']>;

export const slackAdmissionReasons = [
  'request-changed',
  'request-not-in-thread',
  'thread-changed',
  'message-edited',
  'private-context-missing',
  'publication-unverified',
  'prior-answer-sources',
  'access-denied',
] as const;
export type SlackAdmissionReason = (typeof slackAdmissionReasons)[number];

export class SlackAdmissionDenied extends AccessDenied {
  readonly reason: SlackAdmissionReason;
  constructor(reason: SlackAdmissionReason) {
    super();
    this.reason = reason;
  }
}

export function slackAdmissionReason(error: unknown): SlackAdmissionReason {
  return error instanceof SlackAdmissionDenied ? error.reason : 'access-denied';
}

const notices: Record<SlackAdmissionReason, string> = {
  'request-changed': 'your message changed or was deleted before I could check it',
  'request-not-in-thread': 'I could not find your message in this thread with your Slack access',
  'thread-changed': 'a message in this thread changed or was deleted after I last read it',
  'message-edited': 'a message in this thread changed or was deleted after I last read it',
  'private-context-missing': 'I could not verify this conversation with your Slack access',
  'publication-unverified': 'I could not verify one of my earlier replies in this thread',
  'prior-answer-sources': 'an earlier reply in this thread used sources you cannot currently access',
  'access-denied': 'I could not confirm you can access everything this thread depends on',
};

export function slackRejectionNotice(reason: SlackAdmissionReason) {
  return `I can't answer this in this thread because ${notices[reason]}. Mention me in a new thread and I'll start fresh. (reason: ${reason})`;
}

type NoticeTarget = {
  channel: string;
  threadTs: string;
  installationId: string;
  generation: number;
  credential: unknown;
};

export async function recordSlackRejection(
  tx: AuthorizationTransaction,
  eventId: string,
): Promise<NoticeTarget | undefined> {
  const inserted = await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_slack_agent_rejections')} (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id`,
    [eventId],
  );
  if (!inserted.rowCount) return undefined;
  return mentionTarget(tx, eventId);
}

export async function mentionTarget(tx: AuthorizationTransaction, eventId: string): Promise<NoticeTarget | undefined> {
  const row = z
    .object({
      payload: messageSchema,
      reacted: z.boolean(),
      installation_id: z.uuid(),
      generation: z.number().int(),
      bot_user_id: z.string(),
      bot_credential: z.unknown(),
    })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT e.payload,e.payload ? 'tf_reaction' AS reacted,e.installation_id,e.generation,s.bot_user_id,s.bot_credential FROM ${qualified(tx.schema, 'tf_slack_events')} e JOIN ${qualified(tx.schema, 'tf_slack_installations')} s ON s.id=e.installation_id AND s.generation=e.generation AND s.state='active' WHERE e.id=$1`,
          [eventId],
        )
      ).rows[0],
    );
  if (!row) return undefined;
  const mentioned =
    row.reacted || row.payload.type === 'app_mention' || row.payload.text.includes(`<@${row.bot_user_id}>`);
  if (!mentioned) return undefined;
  return {
    channel: row.payload.channel,
    threadTs: row.payload.thread_ts ?? row.payload.ts,
    installationId: row.installation_id,
    generation: row.generation,
    credential: row.bot_credential,
  };
}

async function postNotice(input: {
  workspaceId: string;
  target: NoticeTarget;
  text: string;
  presentation?: SlackMessage | undefined;
  cipher: ReturnType<typeof slackCredentialCipher>;
  fetcher?: typeof fetch | undefined;
}) {
  const { target } = input;
  try {
    const result = await postBotMessage({
      token: input.cipher.decrypt(
        {
          workspaceId: input.workspaceId,
          installationId: target.installationId,
          generation: target.generation,
          kind: 'bot',
        },
        target.credential,
      ),
      channel: target.channel,
      rootTs: target.threadTs,
      text: input.text,
      presentation: input.presentation,
      ...(input.fetcher ? { fetcher: input.fetcher } : {}),
    });
    return result.kind === 'sent';
  } catch {
    return false;
  }
}

export async function announceSlackRejection(input: {
  surface: 'default' | 'channel';
  workspaceId: string;
  eventId: string;
  reason: SlackAdmissionReason;
  target: NoticeTarget | undefined;
  cipher: ReturnType<typeof slackCredentialCipher>;
  fetcher?: typeof fetch | undefined;
}) {
  let outcome: 'rejected' | 'rejected_notified' | 'rejected_notice_failed' = 'rejected';
  if (input.target)
    outcome = (await postNotice({ ...input, target: input.target, text: slackRejectionNotice(input.reason) }))
      ? 'rejected_notified'
      : 'rejected_notice_failed';
  log(outcome === 'rejected_notice_failed' ? 'error' : 'warn', 'activity', 'call_failed', {
    operation: `slack.${input.surface}.admission`,
    outcome,
    'error.type': input.reason,
    'slack.event_id': input.eventId,
  });
  return outcome;
}

export const slackReplyFailureNotice = "I couldn't finish an answer to this. Press Retry to try again.";
const slackReplyFailureMentionNotice = "I couldn't finish an answer to this. Mention me again to retry.";
export const slackReplyRetryAction = 'slack_reply_retry';

export const slackReplyFailureNotices: readonly string[] = [slackReplyFailureNotice, slackReplyFailureMentionNotice];

function failureNotice(workspaceId: string, eventId: string, target: NoticeTarget): SlackMessage | undefined {
  if (!/^[CG]/.test(target.channel)) return undefined;
  return {
    kind: 'message',
    text: slackReplyFailureNotice,
    blocks: [
      { type: 'section', text: { type: 'plain_text', text: slackReplyFailureNotice } },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: slackReplyRetryAction,
            text: { type: 'plain_text', text: 'Retry' },
            value: JSON.stringify({ workspaceId, eventId }),
          },
        ],
      },
    ],
  };
}

export async function announceSlackReplyFailure(input: {
  workspaceId: string;
  eventId: string;
  reason: string;
  target: NoticeTarget | undefined;
  cipher: ReturnType<typeof slackCredentialCipher>;
  fetcher?: typeof fetch | undefined;
}) {
  let outcome: 'blocked' | 'blocked_notified' | 'blocked_notice_failed' = 'blocked';
  if (input.target) {
    const presentation = failureNotice(input.workspaceId, input.eventId, input.target);
    outcome = (await postNotice({
      ...input,
      target: input.target,
      text: presentation ? slackReplyFailureNotice : slackReplyFailureMentionNotice,
      presentation,
    }))
      ? 'blocked_notified'
      : 'blocked_notice_failed';
  }
  log(outcome === 'blocked_notice_failed' ? 'error' : 'warn', 'activity', 'call_failed', {
    operation: 'slack.default.reply',
    outcome,
    'error.type': input.reason,
    'slack.event_id': input.eventId,
  });
  return outcome;
}
