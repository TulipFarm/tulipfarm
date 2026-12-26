import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, type AuthorizationTransaction, type HumanActor } from '@tulipfarm/access';
import { errorAttributes, log } from '@tulipfarm/observability';
import {
  hasPreparedReplies,
  hasProactivity,
  readProactivity,
  saveProactivity,
} from '@tulipfarm/workspace-storage/proactivity';
import {
  proactivitySchema,
  type Proactivity,
  type ProactivityMode,
} from '@tulipfarm/workspace-storage/proactivity-contracts';
import { heartbeatTransactions } from './heartbeat-store.ts';
import type { createGoogleApproval } from './operation-approval.ts';
import type { createGoogleOperations } from './operations.ts';
import { loadIntegration, table, type GoogleOperationRuntime } from './operation-store.ts';
import {
  approveReplySchema,
  dismissReplySchema,
  preparedReplyContentSchema,
  PreparedReplyError,
  replySettingsCommandSchema,
  replySettingsViewSchema,
  replyWorkSchema,
  type ReplyBlockedReason,
  type ReplyNotice,
  type ReplyOutcome,
  type ReplySettingsView,
  type ReplyWork,
} from './replies-contracts.ts';
import { createReplyProvider } from './replies-provider.ts';
import { judgeThread, replySubject, withoutQuotedHistory, type Judgement } from './replies-rules.ts';
import {
  closeReplyItem,
  currentReplyIntegration,
  loadReplyItem,
  loadReplySettings,
  openReplyItems,
  recoverExpiredSends,
  replyReadScopes,
  replySendScopes,
  settleSending,
  type ReplySettingsRow,
} from './replies-store.ts';
import type { createGoogleWorkspaceService, GoogleExecutionFence } from './service.ts';

const firstCheckReplies = 10;
const retrying = '(attempts>0 OR retry_at>clock_timestamp())';
const dailyReplies = 20;
const dailyChecks = 60;
const threadsPerCheck = 40;
const repliesPerRun = 4;
type Guard = (tx: AuthorizationTransaction) => Promise<void>;
export type ReplyDraft =
  | { kind: 'reply'; reply: string; check: string | null; blocked: boolean }
  | { kind: 'skip' }
  | { kind: 'blocked'; reason: ReplyBlockedReason };
export type ReplyProcessor = (input: {
  workspaceId: string;
  userId: string;
  membershipId: string;
  itemId: string;
  epoch: number;
  subject: string;
  ownAddresses: string[];
  sender: { name: string; address: string };
  thread: { from: 'customer' | 'me' | 'someone else'; name: string; sentAt: string; text: string }[];
  authorize: (guard?: Guard) => Promise<void>;
  dispatch: <T>(run: () => Promise<T>) => Promise<T>;
}) => Promise<ReplyDraft>;

type MemoryTransaction = AuthorizationTransaction & { workspaceId: string };

export function createPreparedReplies(options: {
  runtime: GoogleOperationRuntime;
  integrations: Pick<ReturnType<typeof createGoogleWorkspaceService>, 'withCredential'>;
  providerFetch?: typeof fetch;
  memory?: {
    read: (tx: MemoryTransaction, actor: HumanActor) => Promise<ProactivityMode | null>;
    save: (tx: MemoryTransaction, actor: HumanActor, mode: ProactivityMode) => Promise<void>;
  };
}) {
  const db = heartbeatTransactions(options.runtime);
  const provider = createReplyProvider(options.integrations, options.providerFetch);
  const note = (tx: AuthorizationTransaction, settingsId: string, notice: ReplyNotice | null) =>
    tx.client.query(`UPDATE ${table(tx, 'reply_settings')} SET last_error=$2 WHERE id=$1`, [settingsId, notice]);

  async function settingsView(tx: AuthorizationTransaction, membershipId: string): Promise<ReplySettingsView> {
    const proactivity = await readProactivity(tx, membershipId);
    if (!hasPreparedReplies(tx))
      return { enabled: false, revision: 0, state: 'unavailable', notice: null, account: null, proactivity };
    const row = await loadReplySettings(tx, { membershipId });
    let state: ReplySettingsView['state'] = 'off';
    if (row?.enabled)
      try {
        state = (await currentReplyIntegration(tx, row, replySendScopes)) ? 'on' : 'account-changed';
      } catch {
        state = 'reconnect-required';
      }
    const account = row?.enabled
      ? z
          .object({ email: z.string().nullable() })
          .optional()
          .parse(
            (await tx.client.query(`SELECT email FROM ${table(tx, 'integrations')} WHERE id=$1`, [row.integration_id]))
              .rows[0],
          )
      : undefined;
    return replySettingsViewSchema.parse({
      enabled: row?.enabled ?? false,
      revision: row?.revision ?? 0,
      state,
      notice: row?.enabled ? row.last_error : null,
      account: account?.email ?? null,
      proactivity,
    });
  }

  async function claimScan(work: ReplyWork) {
    return db.transaction(work.workspaceId, async tx => {
      if (!hasPreparedReplies(tx)) return null;
      const row = await loadReplySettings(tx, { id: work.settingsId });
      if (!row?.enabled || (row.lease_until && row.lease_until.getTime() > Date.now())) return null;
      const integration = await currentReplyIntegration(tx, row, replyReadScopes).catch(() => null);
      if (!integration) {
        await tx.client.query(
          `UPDATE ${table(tx, 'reply_settings')} SET due_at=clock_timestamp()+interval '15 minutes' WHERE id=$1`,
          [row.id],
        );
        return null;
      }
      await recoverExpiredSends(tx, row.membership_id);
      await tx.client.query(
        `UPDATE ${table(tx, 'reply_settings')} SET epoch=epoch+1,lease_until=clock_timestamp()+interval '5 minutes' WHERE id=$1`,
        [row.id],
      );
      const { actor, ...current } = integration;
      const known = new Map(
        z
          .array(z.object({ thread_id: z.string(), history_id: z.string() }))
          .parse(
            (
              await tx.client.query(
                `SELECT thread_id,history_id FROM ${table(tx, 'reply_threads')} WHERE settings_id=$1`,
                [row.id],
              )
            ).rows,
          )
          .map(thread => [thread.thread_id, thread.history_id]),
      );
      return {
        row,
        epoch: row.epoch + 1,
        known,
        open: (await openReplyItems(tx, row.id)).map(item => item.thread_id),
        fence: { workspaceId: work.workspaceId, actor, ...current } satisfies GoogleExecutionFence,
      };
    });
  }

  const scanning = <T>(
    work: ReplyWork,
    epoch: number,
    run: (tx: AuthorizationTransaction, row: ReplySettingsRow) => Promise<T>,
  ) =>
    db.transaction(work.workspaceId, async tx => {
      const row = await loadReplySettings(tx, { id: work.settingsId });
      if (!row?.enabled || row.epoch !== epoch || !row.lease_until || row.lease_until.getTime() <= Date.now())
        throw new PreparedReplyError('reply-stale');
      if (!(await currentReplyIntegration(tx, row, replyReadScopes))) throw new PreparedReplyError('reply-stale');
      return run(tx, row);
    });

  async function applyJudgement(
    tx: AuthorizationTransaction,
    row: ReplySettingsRow,
    threadId: string,
    historyId: string | null,
    judgement: Judgement,
  ) {
    const open = await openReplyItems(tx, row.id, threadId);
    if (open.some(item => item.status === 'sending')) return;
    const waiting = judgement.kind === 'waiting' ? judgement.message : null;
    for (const item of open) {
      if (item.message_id === waiting?.id) continue;
      if (judgement.kind === 'answered') await closeReplyItem(tx, item.id, 'answered', 'answered');
      else
        await closeReplyItem(tx, item.id, 'superseded', judgement.kind === 'gone' ? 'message-gone' : 'newer-message');
    }
    if (waiting)
      await tx.client.query(
        `INSERT INTO ${table(tx, 'prepared_replies')}
           (id,settings_id,membership_id,user_id,integration_id,account_id,generation,thread_id,message_id,received_at,first_check)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
        [
          randomUUID(),
          row.id,
          row.membership_id,
          row.user_id,
          row.integration_id,
          row.account_id,
          row.generation,
          threadId,
          waiting.id,
          new Date(waiting.receivedAt),
          row.scanned_at === null,
        ],
      );
    if (historyId)
      await tx.client.query(
        `INSERT INTO ${table(tx, 'reply_threads')} (settings_id,thread_id,history_id) VALUES ($1,$2,$3)
         ON CONFLICT (settings_id,thread_id) DO UPDATE SET history_id=$3,seen_at=clock_timestamp()`,
        [row.id, threadId, historyId],
      );
  }

  async function check(fence: GoogleExecutionFence, threadId: string, messageId: string) {
    const [own, thread] = [await provider.ownAddresses(fence), await provider.thread(fence, threadId)];
    const judgement: Judgement = thread ? judgeThread(thread.messages, own) : { kind: 'gone' };
    return {
      own,
      thread,
      judgement,
      current: judgement.kind === 'waiting' && judgement.message.id === messageId ? judgement : null,
    };
  }

  async function claimItem(work: ReplyWork) {
    return db.transaction(work.workspaceId, async tx => {
      if (!hasPreparedReplies(tx)) return null;
      const row = await loadReplySettings(tx, { id: work.settingsId });
      if (!row?.enabled) return null;
      const integration = await currentReplyIntegration(tx, row, replyReadScopes).catch(() => null);
      if (!integration) return null;
      const items = table(tx, 'prepared_replies');
      const expired = z
        .array(z.object({ id: z.uuid(), attempts: z.number() }))
        .parse(
          (
            await tx.client.query(
              `SELECT id,attempts FROM ${items} WHERE settings_id=$1 AND status='preparing' AND lease_until<=clock_timestamp() FOR UPDATE`,
              [row.id],
            )
          ).rows,
        );
      for (const item of expired)
        if (item.attempts >= 3) await closeReplyItem(tx, item.id, 'failed', 'preparation-failed');
        else
          await tx.client.query(`UPDATE ${items} SET status='queued',epoch=epoch+1,lease_until=NULL WHERE id=$1`, [
            item.id,
          ]);
      const used = z.object({ replies: z.number(), checks: z.number(), first: z.number(), held: z.number() }).parse(
        (
          await tx.client.query(
            `SELECT count(*) FILTER (WHERE status='preparing' OR (status<>'queued' AND prepared_at>clock_timestamp()-interval '1 day'))::integer AS replies,
                    count(*) FILTER (WHERE checked_at>clock_timestamp()-interval '1 day')::integer AS checks,
                    count(*) FILTER (WHERE first_check AND (status='preparing' OR (status<>'queued' AND prepared_at>=$2)))::integer AS first,
                    count(*) FILTER (WHERE first_check AND status='queued' AND ${retrying})::integer AS held
             FROM ${items} WHERE membership_id=$1`,
            [row.membership_id, row.enabled_at],
          )
        ).rows[0],
      );
      if (used.replies >= dailyReplies || used.checks >= dailyChecks) return null;
      const next = z
        .object({ id: z.uuid(), first_check: z.boolean() })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT id,first_check FROM ${items} WHERE settings_id=$1 AND status='queued' AND retry_at<=clock_timestamp()
                 AND NOT (first_check AND ($2::boolean OR ($3::boolean AND NOT ${retrying}))) ORDER BY received_at DESC,id LIMIT 1 FOR UPDATE`,
              [
                row.id,
                row.scanned_at === null || used.first >= firstCheckReplies,
                used.first + used.held >= firstCheckReplies,
              ],
            )
          ).rows[0],
        );
      if (!next) return null;
      await tx.client.query(
        `UPDATE ${items} SET status='preparing',epoch=epoch+1,attempts=attempts+1,lease_until=clock_timestamp()+interval '3 minutes' WHERE id=$1`,
        [next.id],
      );
      const item = await loadReplyItem(tx, integration.actor, next.id);
      if (!item) return null;
      const { actor, ...current } = integration;
      return {
        row,
        item,
        fence: { workspaceId: work.workspaceId, actor, ...current } satisfies GoogleExecutionFence,
      };
    });
  }

  async function finishFirstCheck(work: ReplyWork) {
    await db.transaction(work.workspaceId, async tx => {
      if (!hasPreparedReplies(tx)) return;
      const row = await loadReplySettings(tx, { id: work.settingsId });
      if (!row?.enabled || row.scanned_at === null) return;
      const items = table(tx, 'prepared_replies');
      const prepared = z.number().parse(
        (
          await tx.client.query(
            `SELECT count(*)::integer AS count FROM ${items} WHERE settings_id=$1 AND first_check
                 AND status NOT IN ('queued','preparing') AND prepared_at>=$2`,
            [row.id, row.enabled_at],
          )
        ).rows[0]?.count,
      );
      if (prepared < firstCheckReplies) return;
      for (const item of await openReplyItems(tx, row.id))
        if (item.first_check && item.status === 'queued')
          await closeReplyItem(tx, item.id, 'skipped', 'first-check-limit');
    });
  }

  return {
    async read(workspaceId: string, userId: string) {
      return db.owner(workspaceId, userId, (tx, actor) => settingsView(tx, actor.membershipId));
    },
    async configure(workspaceId: string, userId: string, input: z.input<typeof replySettingsCommandSchema>) {
      const command = replySettingsCommandSchema.parse(input);
      return db.owner(workspaceId, userId, async (tx, actor) => {
        if (!hasPreparedReplies(tx)) throw new PreparedReplyError('reply-unavailable');
        const row = await loadReplySettings(tx, { membershipId: actor.membershipId });
        if ((row?.revision ?? 0) !== command.revision) throw new PreparedReplyError('reply-conflict');
        if (!command.enabled) {
          if (!row?.enabled) return settingsView(tx, actor.membershipId);
          await recoverExpiredSends(tx, actor.membershipId);
          await tx.client.query(
            `UPDATE ${table(tx, 'prepared_replies')} SET status='queued',content=NULL,urgent=false,reason=NULL,
               lease_until=NULL,attempts=0,retry_at=clock_timestamp(),epoch=epoch+1,revision=revision+1
             WHERE settings_id=$1 AND status IN ('queued','preparing','ready')`,
            [row.id],
          );
          for (const item of await openReplyItems(tx, row.id))
            if (item.status === 'unknown') await closeReplyItem(tx, item.id, 'dismissed', 'dismissed');
          await tx.client.query(
            `UPDATE ${table(tx, 'reply_settings')} SET enabled=false,revision=revision+1,epoch=epoch+1,lease_until=NULL,last_error=NULL WHERE id=$1`,
            [row.id],
          );
          return settingsView(tx, actor.membershipId);
        }
        const integration = await loadIntegration(tx, actor, replySendScopes);
        const mode = (await hasProactivity(tx, actor.membershipId))
          ? (await readProactivity(tx, actor.membershipId)).mode
          : await options.memory?.read({ ...tx, workspaceId }, actor);
        await saveProactivity(tx, actor.membershipId, { mode: mode ?? 'draft', timeZone: command.timeZone });
        if (row) {
          const sameAccount =
            row.integration_id === integration.integrationId && row.account_id === integration.accountId;
          if (row.enabled && sameAccount) return settingsView(tx, actor.membershipId);
          const oldest = Date.now() - 7 * 86_400_000;
          for (const item of await openReplyItems(tx, row.id))
            if (item.status === 'sending') continue;
            else if (!sameAccount) await closeReplyItem(tx, item.id, 'skipped', 'account-changed');
            else if (item.received_at.getTime() < oldest) await closeReplyItem(tx, item.id, 'skipped', 'too-old');
          await tx.client.query(`DELETE FROM ${table(tx, 'reply_threads')} WHERE settings_id=$1`, [row.id]);
        }
        await tx.client.query(
          `INSERT INTO ${table(tx, 'reply_settings')} AS saved (id,membership_id,user_id,integration_id,account_id,generation,revision,enabled)
           VALUES ($1,$2,$3,$4,$5,$6,$7,true)
           ON CONFLICT (membership_id) DO UPDATE SET integration_id=$4,account_id=$5,generation=$6,revision=$7,enabled=true,
             enabled_at=clock_timestamp(),scanned_at=NULL,epoch=saved.epoch+1,lease_until=NULL,due_at=clock_timestamp(),last_error=NULL`,
          [
            row?.id ?? randomUUID(),
            actor.membershipId,
            actor.userId,
            integration.integrationId,
            integration.accountId,
            integration.generation,
            command.revision + 1,
          ],
        );
        return settingsView(tx, actor.membershipId);
      });
    },
    async setProactivity(workspaceId: string, userId: string, input: Proactivity) {
      const value = proactivitySchema.parse(input);
      return db.owner(workspaceId, userId, async (tx, actor) => {
        if (!hasPreparedReplies(tx)) throw new PreparedReplyError('reply-unavailable');
        await saveProactivity(tx, actor.membershipId, value);
        await options.memory?.save({ ...tx, workspaceId }, actor, value.mode);
        return settingsView(tx, actor.membershipId);
      });
    },
    async due(workspaceId: string): Promise<ReplyWork[]> {
      return db.transaction(workspaceId, async tx =>
        hasPreparedReplies(tx)
          ? (
              await tx.client.query(
                `SELECT id FROM ${table(tx, 'reply_settings')} WHERE enabled AND due_at<=clock_timestamp()
                   AND (lease_until IS NULL OR lease_until<=clock_timestamp()) ORDER BY due_at,id LIMIT 20`,
              )
            ).rows.map(row => replyWorkSchema.parse({ workspaceId, settingsId: row.id }))
          : [],
      );
    },
    async find(raw: ReplyWork) {
      const work = replyWorkSchema.parse(raw);
      const claimed = await claimScan(work);
      if (!claimed) return;
      const { epoch, fence, known } = claimed;
      let complete = false;
      try {
        const own = await provider.ownAddresses(fence);
        const listed = await provider.recentThreads(fence);
        const changed = listed.filter(thread => known.get(thread.id) !== thread.historyId).map(thread => thread.id);
        const listedIds = new Set(listed.map(thread => thread.id));
        const unlisted = [...new Set(claimed.open)].filter(threadId => !listedIds.has(threadId));
        const pending = [...unlisted.slice(0, threadsPerCheck), ...changed.slice(0, threadsPerCheck)];
        for (const threadId of pending) {
          const thread = await provider.thread(fence, threadId);
          const judgement: Judgement = thread ? judgeThread(thread.messages, own) : { kind: 'gone' };
          await scanning(work, epoch, (tx, row) =>
            applyJudgement(tx, row, threadId, thread?.historyId ?? null, judgement),
          );
        }
        complete = changed.length <= threadsPerCheck;
        await scanning(work, epoch, async (tx, row) => {
          if (complete)
            await tx.client.query(
              `UPDATE ${table(tx, 'reply_settings')} SET scanned_at=COALESCE(scanned_at,clock_timestamp()) WHERE id=$1`,
              [row.id],
            );
          if (row.last_error === 'gmail-unavailable') await note(tx, row.id, null);
          await tx.client.query(
            `DELETE FROM ${table(tx, 'reply_threads')} WHERE settings_id=$1 AND seen_at<clock_timestamp()-interval '15 days'`,
            [row.id],
          );
        });
      } catch (error) {
        complete = true;
        if (!(error instanceof PreparedReplyError && error.code === 'reply-stale'))
          await db.transaction(work.workspaceId, tx =>
            tx.client.query(
              `UPDATE ${table(tx, 'reply_settings')} SET last_error='gmail-unavailable' WHERE id=$1 AND epoch=$2`,
              [work.settingsId, epoch],
            ),
          );
      } finally {
        await db.transaction(work.workspaceId, tx =>
          tx.client.query(
            `UPDATE ${table(tx, 'reply_settings')} SET lease_until=NULL,
               due_at=clock_timestamp()+CASE WHEN $3::boolean THEN interval '5 minutes' ELSE interval '1 second' END
             WHERE id=$1 AND epoch=$2`,
            [work.settingsId, epoch, complete],
          ),
        );
      }
    },
    async prepare(raw: ReplyWork, processor: ReplyProcessor) {
      const work = replyWorkSchema.parse(raw);
      let more = true;
      for (let count = 0; count < repliesPerRun; count++) {
        const claim = await claimItem(work);
        if (!claim) {
          more = false;
          break;
        }
        const { row, item, fence } = claim;
        let publicationGuard: Guard = async () => undefined;
        const authorized = <T>(run: (tx: AuthorizationTransaction) => Promise<T>) =>
          db.transaction(work.workspaceId, async tx => {
            const settings = await loadReplySettings(tx, { id: work.settingsId });
            if (!settings?.enabled || settings.revision !== row.revision) throw new PreparedReplyError('reply-stale');
            if (!(await currentReplyIntegration(tx, settings, replyReadScopes)))
              throw new PreparedReplyError('reply-stale');
            const current = await loadReplyItem(tx, fence.actor, item.id);
            if (
              current?.status !== 'preparing' ||
              current.epoch !== item.epoch ||
              !current.lease_until ||
              current.lease_until.getTime() <= Date.now()
            )
              throw new PreparedReplyError('reply-stale');
            return run(tx);
          });
        try {
          const checked = await check(fence, item.thread_id, item.message_id);
          if (!checked.current || !checked.thread) {
            await authorized(tx =>
              applyJudgement(tx, row, item.thread_id, checked.thread?.historyId ?? null, checked.judgement),
            );
            continue;
          }
          const { message, from, replyToDiffers } = checked.current;
          const recent = checked.thread.messages
            .filter(entry => !entry.labels.includes('DRAFT') && entry.receivedAt <= message.receivedAt)
            .sort((left, right) => left.receivedAt - right.receivedAt)
            .slice(-4);
          const thread: Parameters<ReplyProcessor>[0]['thread'] = [];
          let latest = '';
          let calendar = false;
          for (const entry of recent) {
            const content = await provider.messageText(fence, entry.id);
            const text = withoutQuotedHistory(content?.text ?? '');
            if (entry.id === message.id) {
              latest = text;
              calendar = content?.calendar ?? false;
            }
            const author = judgeThread([entry], checked.own);
            thread.push({
              from:
                author.kind === 'answered'
                  ? 'me'
                  : entry.headers.from === message.headers.from
                    ? 'customer'
                    : 'someone else',
              name: (entry.headers.from ?? '').slice(0, 300),
              sentAt: new Date(entry.receivedAt).toISOString(),
              text: text.slice(0, 8000),
            });
          }
          const subject = (message.headers.subject ?? '')
            .replace(/[\p{Cc}\s]+/gu, ' ')
            .trim()
            .slice(0, 500);
          if (calendar || !latest) {
            await authorized(tx => closeReplyItem(tx, item.id, 'skipped', 'skipped'));
            continue;
          }
          const draft = await processor({
            workspaceId: work.workspaceId,
            userId: row.user_id,
            membershipId: row.membership_id,
            itemId: item.id,
            epoch: item.epoch,
            subject,
            ownAddresses: checked.own,
            sender: from,
            thread,
            authorize: guard =>
              authorized(async tx => {
                if (guard) publicationGuard = guard;
                await publicationGuard(tx);
              }),
            dispatch: async run => {
              const started = await authorized(async tx => {
                await publicationGuard(tx);
                await tx.client.query(
                  `UPDATE ${table(tx, 'prepared_replies')} SET checked_at=clock_timestamp() WHERE id=$1`,
                  [item.id],
                );
                const result = run();
                void result.catch(() => undefined);
                return { result };
              });
              return started.result;
            },
          });
          if (draft.kind === 'blocked') {
            await authorized(async tx => {
              await tx.client.query(
                `UPDATE ${table(tx, 'prepared_replies')} SET status='queued',attempts=attempts-1,epoch=epoch+1,lease_until=NULL,
                   retry_at=clock_timestamp()+interval '5 minutes' WHERE id=$1`,
                [item.id],
              );
              await note(tx, row.id, draft.reason);
            });
            return;
          }
          if (draft.kind === 'skip') {
            await authorized(async tx => {
              await closeReplyItem(tx, item.id, 'skipped', 'not-customer');
              await note(tx, row.id, null);
            });
            continue;
          }
          const rfcMessageId = message.headers['message-id']?.trim() ?? '';
          const content = preparedReplyContentSchema.parse({
            from,
            replyToDiffers,
            subject,
            message: latest,
            rfcMessageId:
              rfcMessageId.length <= 254 && /^<[^<>\s]+@[^<>\s]+>$/.test(rfcMessageId) ? rfcMessageId : null,
            reply: draft.reply,
            check: draft.check,
          });
          await authorized(async tx => {
            await publicationGuard(tx);
            await tx.client.query(
              `UPDATE ${table(tx, 'prepared_replies')} SET status='ready',content=$2,urgent=$3,prepared_at=clock_timestamp(),
                 lease_until=NULL,reason=NULL WHERE id=$1`,
              [item.id, content, draft.blocked],
            );
            await note(tx, row.id, null);
          });
        } catch (error) {
          if (error instanceof PreparedReplyError && error.code === 'reply-stale') continue;
          const notice =
            error instanceof PreparedReplyError && error.code === 'gmail-unavailable'
              ? 'gmail-unavailable'
              : 'preparation-failed';
          log('warn', 'activity', 'call_failed', {
            operation: 'prepared-reply.prepare',
            workspaceId: work.workspaceId,
            ...errorAttributes(error),
          });
          await authorized(async tx => {
            if (item.attempts >= 3) await closeReplyItem(tx, item.id, 'failed', 'preparation-failed');
            else
              await tx.client.query(
                `UPDATE ${table(tx, 'prepared_replies')} SET status='queued',epoch=epoch+1,lease_until=NULL,
                   retry_at=clock_timestamp()+interval '2 minutes' WHERE id=$1`,
                [item.id],
              );
            await note(tx, row.id, notice);
          }).catch(failure => {
            if (!(failure instanceof PreparedReplyError)) throw failure;
          });
        }
      }
      await finishFirstCheck(work);
      if (more)
        await db.transaction(work.workspaceId, async tx => {
          if (!hasPreparedReplies(tx)) return;
          await tx.client.query(
            `UPDATE ${table(tx, 'reply_settings')} SET due_at=clock_timestamp()
               WHERE id=$1 AND enabled AND due_at>clock_timestamp()`,
            [work.settingsId],
          );
        });
    },
    async approve(
      workspaceId: string,
      userId: string,
      itemId: string,
      input: z.input<typeof approveReplySchema>,
      sending: {
        operations: Pick<ReturnType<typeof createGoogleOperations>, 'propose' | 'executeForPerson'>;
        record: ReturnType<typeof createGoogleApproval>;
      },
    ): Promise<ReplyOutcome> {
      const command = approveReplySchema.parse(input);
      const outcomeOf = (item: { status: string }): ReplyOutcome['outcome'] =>
        item.status === 'sent' || item.status === 'sending' || item.status === 'unknown' ? item.status : 'closed';
      const claimed = await db.owner(workspaceId, userId, async (tx, actor) => {
        if (!hasPreparedReplies(tx)) throw new AccessDenied();
        await recoverExpiredSends(tx, actor.membershipId);
        const item = await loadReplyItem(tx, actor, itemId);
        if (!item) throw new AccessDenied();
        if (item.status === 'queued' || item.status === 'preparing') throw new PreparedReplyError('reply-stale');
        if (item.status !== 'ready' || !item.content) return { kind: 'done' as const, outcome: outcomeOf(item) };
        if (item.revision !== command.revision) throw new PreparedReplyError('reply-conflict');
        const integration = await loadIntegration(tx, actor, replySendScopes, item.integration_id);
        if (integration.accountId !== item.account_id) throw new PreparedReplyError('reply-stale');
        const commandId = randomUUID();
        await tx.client.query(
          `UPDATE ${table(tx, 'prepared_replies')} SET status='sending',command_id=$2,sending_body=$3,proposal_id=NULL,reason=NULL,
             epoch=epoch+1,lease_until=clock_timestamp()+interval '2 minutes' WHERE id=$1`,
          [item.id, commandId, command.reply],
        );
        return {
          kind: 'claimed' as const,
          item,
          content: item.content,
          commandId,
          epoch: item.epoch + 1,
          fence: { workspaceId, actor, ...integration } satisfies GoogleExecutionFence,
        };
      });
      if (claimed.kind === 'done') return { outcome: claimed.outcome };
      const { item, content, commandId, epoch, fence } = claimed;
      const held = <T>(run: (tx: AuthorizationTransaction, current: typeof item) => Promise<T>) =>
        db.owner(workspaceId, userId, async (tx, actor) => {
          const current = await loadReplyItem(tx, actor, item.id);
          if (current?.status !== 'sending' || current.epoch !== epoch) throw new PreparedReplyError('reply-stale');
          return run(tx, current);
        });
      const checkAgain = (tx: AuthorizationTransaction) =>
        tx.client.query(`UPDATE ${table(tx, 'reply_settings')} SET due_at=clock_timestamp() WHERE id=$1`, [
          item.settings_id,
        ]);
      try {
        const checked = await check(fence, item.thread_id, item.message_id);
        if (!checked.current) {
          const [status, reason] =
            checked.judgement.kind === 'answered'
              ? (['answered', 'answered'] as const)
              : checked.judgement.kind === 'gone'
                ? (['superseded', 'message-gone'] as const)
                : (['superseded', 'newer-message'] as const);
          await held(async tx => {
            await closeReplyItem(tx, item.id, status, reason);
            await checkAgain(tx);
          });
          return { outcome: reason };
        }
        const proposal = await sending.operations.propose(workspaceId, userId, {
          commandId,
          integrationId: item.integration_id,
          operation: {
            kind: 'gmail.messages.send',
            message: {
              to: [content.from.address],
              subject: replySubject(content.subject),
              body: command.reply,
              threadId: item.thread_id,
              ...(content.rfcMessageId ? { inReplyTo: content.rfcMessageId } : {}),
            },
          },
        });
        if (proposal.integration.accountId !== item.account_id) throw new PreparedReplyError('reply-stale');
        await sending.record(workspaceId, userId, proposal.id, { decision: 'approve', digest: proposal.digest });
        await held(async (tx, current) => {
          if (!current.lease_until || current.lease_until.getTime() <= Date.now())
            throw new PreparedReplyError('reply-stale');
          await tx.client.query(
            `UPDATE ${table(tx, 'prepared_replies')} SET proposal_id=$2,lease_until=clock_timestamp()+interval '11 minutes' WHERE id=$1`,
            [item.id, proposal.id],
          );
        });
        await sending.operations.executeForPerson(workspaceId, userId, proposal.id);
        return { outcome: await held((tx, current) => settleSending(tx, current)) };
      } catch (error) {
        await held((tx, current) => settleSending(tx, current)).catch(() => undefined);
        throw error;
      }
    },
    async dismiss(workspaceId: string, userId: string, itemId: string, input: z.input<typeof dismissReplySchema>) {
      const command = dismissReplySchema.parse(input);
      return db.owner(workspaceId, userId, async (tx, actor): Promise<ReplyOutcome> => {
        if (!hasPreparedReplies(tx)) throw new AccessDenied();
        await recoverExpiredSends(tx, actor.membershipId);
        const item = await loadReplyItem(tx, actor, itemId);
        if (!item) throw new AccessDenied();
        if (item.status === 'ready' || item.status === 'unknown') {
          if (item.revision !== command.revision) throw new PreparedReplyError('reply-conflict');
          await closeReplyItem(tx, item.id, 'dismissed', 'dismissed');
          return { outcome: 'closed' };
        }
        if (item.status === 'sending') return { outcome: 'sending' };
        if (item.status === 'queued' || item.status === 'preparing') throw new PreparedReplyError('reply-stale');
        return { outcome: 'closed' };
      });
    },
  };
}
export type PreparedReplies = ReturnType<typeof createPreparedReplies>;
