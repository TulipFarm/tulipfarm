import { z } from 'zod';
import { AccessDenied, lockAuthorization, type HumanActor } from '@tulipfarm/access';
import type { CalendarBusy } from '@tulipfarm/messages/meetings';
import { commonCompatibility, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import type { ConversationText, MessageApp, SendReply } from '@tulipfarm/messages/app';
import { MessageError } from '@tulipfarm/messages/contracts';
import { createMessageProvider } from './message-provider.ts';
import { judgeThread, replySubject, withoutQuotedHistory } from './message-rules.ts';
import type { createGoogleApproval } from './operation-approval.ts';
import type { createGoogleOperations } from './operations.ts';
import { loadIntegration, table } from './operation-store.ts';
import { GoogleWorkspaceError } from './contracts.ts';
import { GoogleLifecycleError } from './lifecycle-contracts.ts';
import type { createGoogleWorkspaceService, GoogleExecutionFence } from './service.ts';

const readScopes = ['https://www.googleapis.com/auth/gmail.modify'];
const sendScopes = [...readScopes, 'https://www.googleapis.com/auth/gmail.send'];
const calendarScopes = ['https://www.googleapis.com/auth/calendar'];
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

export function gmailMessages(options: {
  integrations: Pick<ReturnType<typeof createGoogleWorkspaceService>, 'withCredential'>;
  providerFetch?: typeof fetch;
}): MessageApp {
  const provider = createMessageProvider(options.integrations, options.providerFetch);
  return {
    id: 'gmail',
    account: (tx, actor, need, integrationId) =>
      loadIntegration(tx, actor, need === 'send' ? sendScopes : readScopes, integrationId),
    async describe(tx, integrationId) {
      const row = (await tx.client.query(`SELECT email FROM ${table(tx, 'integrations')} WHERE id=$1`, [integrationId]))
        .rows[0];
      return z.object({ email: z.string().nullable() }).optional().parse(row)?.email ?? null;
    },
    link: conversationId => `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(conversationId)}`,
    async sendStatus(tx, sendId) {
      const row = (await tx.client.query(`SELECT status FROM ${table(tx, 'receipts')} WHERE proposal_id=$1`, [sendId]))
        .rows[0];
      const status = z.enum(['executing', 'succeeded', 'failed', 'outcome-unknown']).optional().parse(row?.status);
      if (status === 'succeeded') return 'sent';
      return status === 'executing' || status === 'outcome-unknown' ? 'unknown' : 'not-sent';
    },
    open: available(async (workspaceId, actor, account) => {
      const fence: GoogleExecutionFence = {
        workspaceId,
        actor,
        integrationId: account.integrationId,
        accountId: account.accountId,
        generation: account.generation,
        requiredScopes: readScopes,
      };
      const own = await provider.ownAddresses(fence);
      const load = async (conversationId: string) => {
        const thread = await provider.thread(fence, conversationId);
        const judged = thread ? judgeThread(thread.messages, own) : { kind: 'gone' as const };
        return { thread, judged, version: thread?.historyId ?? null };
      };
      return {
        ownAddresses: own,
        changes: available(async () =>
          (await provider.recentThreads(fence)).map(thread => ({ id: thread.id, version: thread.historyId })),
        ),
        busy: available(async (from, to) => {
          try {
            const periods = await provider.busy({ ...fence, requiredScopes: calendarScopes }, from, to);
            return { kind: 'busy' as const, periods };
          } catch (error) {
            if (error instanceof GoogleWorkspaceError && error.code === 'insufficient-scope')
              return { kind: 'not-connected' as const };
            throw error;
          }
        }),
        conversation: available(async conversationId => {
          const { judged, version } = await load(conversationId);
          return { version, judgement: judged };
        }),
        read: available(async conversationId => {
          const { thread, judged, version } = await load(conversationId);
          const result = { version, judgement: judged };
          if (!thread || judged.kind !== 'waiting') return { ...result, text: null };
          const newest = thread.messages.find(message => message.id === judged.message.id);
          if (!newest) return { ...result, text: null };
          const recent = thread.messages
            .filter(entry => !entry.labels.includes('DRAFT') && entry.receivedAt <= newest.receivedAt)
            .sort((left, right) => left.receivedAt - right.receivedAt)
            .slice(-4);
          const subject = (newest.headers.subject ?? '')
            .replace(/[\p{Cc}\s]+/gu, ' ')
            .trim()
            .slice(0, 500);
          const entries: ConversationText['thread'] = [];
          let message = '';
          for (const entry of recent) {
            const content = await provider.messageText(fence, entry.id);
            let text = withoutQuotedHistory(content?.text ?? '');
            if (entry.id === newest.id) {
              if (content?.calendar) return { ...result, text: null };
              text ||= subject;
              message = text;
            }
            entries.push({
              from:
                judgeThread([entry], own).kind === 'answered'
                  ? 'the person'
                  : entry.headers.from === newest.headers.from
                    ? 'the sender'
                    : 'someone else',
              name: (entry.headers.from ?? '').slice(0, 300),
              sentAt: new Date(entry.receivedAt).toISOString(),
              text: text.slice(0, 8000),
            });
          }
          if (!message) return { ...result, text: null };
          const rfcMessageId = newest.headers['message-id']?.trim() ?? '';
          return {
            ...result,
            text: {
              subject,
              message,
              rfcMessageId:
                rfcMessageId.length <= 254 && /^<[^<>\s]+@[^<>\s]+>$/.test(rfcMessageId) ? rfcMessageId : null,
              thread: entries,
            },
          };
        }),
      };
    }),
  };
}

export function calendarBusy(options: {
  runtime: Pick<ReturnType<typeof createWorkspaceRuntime>, 'transaction'>;
  integrations: Pick<ReturnType<typeof createGoogleWorkspaceService>, 'withCredential'>;
  providerFetch?: typeof fetch;
}) {
  const provider = createMessageProvider(options.integrations, options.providerFetch);
  return async (workspaceId: string, actor: HumanActor, from: Date, to: Date): Promise<CalendarBusy> => {
    const integration = await options.runtime.transaction(workspaceId, commonCompatibility, async tx => {
      await lockAuthorization(tx);
      return loadIntegration(tx, actor, calendarScopes).catch((error: unknown) => {
        if (
          error instanceof GoogleWorkspaceError ||
          error instanceof GoogleLifecycleError ||
          error instanceof AccessDenied
        )
          return null;
        throw error;
      });
    });
    if (!integration) return { kind: 'not-connected' };
    const { integrationId, accountId, generation } = integration;
    const periods = await provider.busy(
      { workspaceId, actor, integrationId, accountId, generation, requiredScopes: calendarScopes },
      from,
      to,
    );
    return { kind: 'busy', periods };
  };
}

export function gmailSender(sending: {
  operations: Pick<ReturnType<typeof createGoogleOperations>, 'propose' | 'executeForPerson'>;
  record: ReturnType<typeof createGoogleApproval>;
}): SendReply {
  return async input => {
    const { workspaceId, userId } = input;
    const proposal = await sending.operations.propose(workspaceId, userId, {
      commandId: input.commandId,
      integrationId: input.account.integrationId,
      operation: {
        kind: 'gmail.messages.send',
        message: {
          to: [input.to],
          subject: replySubject(input.subject),
          body: input.body,
          threadId: input.conversationId,
          ...(input.rfcMessageId ? { inReplyTo: input.rfcMessageId } : {}),
        },
      },
    });
    if (proposal.integration.accountId !== input.account.accountId) throw new MessageError('message-stale');
    await sending.record(workspaceId, userId, proposal.id, { decision: 'approve', digest: proposal.digest });
    await input.hold(proposal.id);
    await sending.operations.executeForPerson(workspaceId, userId, proposal.id);
  };
}
