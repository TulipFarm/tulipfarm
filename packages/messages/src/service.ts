import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, lockAuthorization, resolveHuman } from '@tulipfarm/access';
import type { AuthorizationTransaction, HumanActor } from '@tulipfarm/access';
import { uuidSchema } from '@tulipfarm/access/contracts';
import { errorAttributes, log } from '@tulipfarm/observability';
import {
  hasMeetingTimes,
  hasMessages,
  hasProactivity,
  readMeetingHours,
  readProactivity,
  saveMeetingHours,
  saveProactivity,
} from '@tulipfarm/workspace-storage/proactivity';
import {
  interruptsNow,
  proactivitySchema,
  type MeetingHours,
  type Proactivity,
  type ProactivityMode,
} from '@tulipfarm/workspace-storage/proactivity-contracts';
import { commonCompatibility, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import type { AppSession, Conversation, ConversationText, MessageApp, SendReply, WaitingMessage } from './app.ts';
import {
  approveMessageSchema,
  closeMessageSchema,
  draftMessageSchema,
  meetingHoursCommandSchema,
  MessageError,
  messageItemSchema,
  messageSettingsCommandSchema,
  messageSettingsViewSchema,
  messageWorkSchema,
  type MessageAppId,
  type MessageBlockedReason,
  type MessageContent,
  type MessageItem,
  type MessageNotice,
  type MessageOutcome,
  type MessageSettingsView,
  type MessageWork,
} from './contracts.ts';
import { dayIn, resultOf, type DecisionInput, type MessageDecision } from './decisions.ts';
import {
  freeTimes,
  offeredTimes,
  overlaps,
  searchRange,
  storedMeetingSchema,
  timesNotOffered,
  type OfferedTimes,
  type Period,
  type StoredMeeting,
} from './meetings.ts';
import {
  closeItem,
  currentAccount,
  loadItem,
  loadSource,
  openItems,
  recoverExpiredSends,
  saveMeeting,
  settleSending,
  sourceOf,
  table,
  usageOf,
  visibleItems,
  type ItemRow,
  type SourceRow,
} from './store.ts';

const limits = { firstDecisions: 50, dailyDecisions: 100, firstDrafts: 10, dailyDrafts: 20 };
const conversationsPerCheck = 40;
const itemsPerRun = 12;
const runMs = 4 * 60_000;
const maxAttempts = 3;

type Guard = (tx: AuthorizationTransaction) => Promise<void>;
type Blocked = { kind: 'blocked'; reason: MessageBlockedReason };
export type ModelCall = {
  workspaceId: string;
  userId: string;
  membershipId: string;
  itemId: string;
  attemptId: string;
  authorize: (guard?: Guard) => Promise<void>;
  dispatch: <T>(run: () => Promise<T>) => Promise<T>;
};
export type DraftInput = Pick<DecisionInput, 'today' | 'ownAddresses' | 'sender' | 'subject' | 'thread'> & {
  meeting: OfferedTimes | null;
};
export type MessageModel = {
  decide: (
    call: ModelCall,
    input: DecisionInput,
  ) => Promise<{ kind: 'decided'; decision: MessageDecision } | { kind: 'refused' } | Blocked>;
  draft: (
    call: ModelCall,
    input: DraftInput,
  ) => Promise<{ kind: 'drafted'; reply: string; check: string | null } | { kind: 'refused' } | Blocked>;
};
type MemoryTransaction = AuthorizationTransaction & { workspaceId: string };
type Decided = { decision: MessageDecision | null; message: WaitingMessage; text: ConversationText };

const isStale = (error: unknown) => error instanceof MessageError && error.code === 'message-stale';
const isAppUnavailable = (error: unknown) => error instanceof MessageError && error.code === 'app-unavailable';
const shortened = (thread: DecisionInput['thread']) =>
  thread.slice(-3).map((entry, index, all) => ({
    ...entry,
    text: entry.text.slice(0, index === all.length - 1 ? 4000 : 1000),
  }));

const periodsOf = (times: StoredMeeting['times']): Period[] =>
  times.map(({ start, end }) => ({ start: Date.parse(start), end: Date.parse(end) }));

function checkOf(drafted: { reply: string; check: string | null }, meeting: StoredMeeting | null, timeZone: string) {
  if (meeting?.state !== 'free') return drafted.check;
  const zones = [timeZone, ...(meeting.request.timeZone ? [meeting.request.timeZone] : [])];
  const wrong = [...new Set(timesNotOffered(drafted.reply, periodsOf(meeting.times), zones))].slice(0, 5);
  if (!wrong.length) return drafted.check;
  return [`The reply mentions ${wrong.join(', ')}, which is not one of your free times.`, drafted.check]
    .filter(Boolean)
    .join(' ')
    .slice(0, 1000);
}

async function checkCalendar(
  session: AppSession,
  { request }: StoredMeeting,
  hours: MeetingHours,
  timeZone: string,
): Promise<{ meeting: StoredMeeting; offered: OfferedTimes | null }> {
  const now = new Date();
  const range = searchRange(request, timeZone, now);
  const meeting: StoredMeeting = {
    request,
    state: null,
    checkedAt: now.toISOString(),
    timeZone,
    times: [],
    unconfirmed: false,
  };
  if (!range) return { meeting, offered: null };
  let busy: Awaited<ReturnType<AppSession['busy']>>;
  try {
    busy = await session.busy(range.from, range.to);
  } catch (error) {
    log('warn', 'activity', 'call_failed', { operation: 'message.calendar', ...errorAttributes(error) });
    return { meeting: { ...meeting, state: 'unavailable' }, offered: null };
  }
  if (busy.kind === 'not-connected') return { meeting: { ...meeting, state: 'not-connected' }, offered: null };
  const times = freeTimes({ request, busy: busy.periods, hours, timeZone, now });
  return {
    meeting: {
      ...meeting,
      state: times.length ? 'free' : 'full',
      times: times.map(({ start, end }) => ({
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        taken: false,
      })),
    },
    offered: offeredTimes(times, request, timeZone),
  };
}

async function confirmTimes(
  session: AppSession,
  meeting: StoredMeeting,
): Promise<{ outcome: 'time-taken' | 'calendar-unavailable'; meeting: StoredMeeting } | null> {
  const open = periodsOf(meeting.times.filter(time => !time.taken));
  if (meeting.state !== 'free' || !open.length) return null;
  const now = Date.now();
  const future = open.filter(time => time.start > now);
  let busy: Period[] | null = [];
  if (future.length) {
    const from = new Date(Math.min(...future.map(time => time.start)));
    const to = new Date(Math.max(...future.map(time => time.end)));
    busy = await session.busy(from, to).then(
      result => (result.kind === 'busy' ? result.periods : null),
      () => null,
    );
  }
  const times = meeting.times.map(time => {
    const [period] = periodsOf([time]);
    return { ...time, taken: time.taken || !period || period.start <= now || overlaps(period, busy ?? []) };
  });
  if (times.some((time, index) => time.taken && !meeting.times[index]?.taken))
    return { outcome: 'time-taken', meeting: { ...meeting, times, checkedAt: new Date(now).toISOString() } };
  if (busy || meeting.unconfirmed) return null;
  return { outcome: 'calendar-unavailable', meeting: { ...meeting, unconfirmed: true } };
}

export function createMessages(options: {
  runtime: Pick<ReturnType<typeof createWorkspaceRuntime>, 'transaction'>;
  apps: MessageApp[];
  memory?: {
    read: (tx: MemoryTransaction, actor: HumanActor) => Promise<ProactivityMode | null>;
    save: (tx: MemoryTransaction, actor: HumanActor, mode: ProactivityMode) => Promise<void>;
  };
}) {
  const appOf = (id: MessageAppId) => {
    const app = options.apps.find(entry => entry.id === id);
    if (!app) throw new MessageError('messages-unavailable');
    return app;
  };
  const transaction = <T>(workspaceId: string, run: (tx: AuthorizationTransaction) => Promise<T>) =>
    options.runtime.transaction(uuidSchema.parse(workspaceId), commonCompatibility, async tx => {
      await lockAuthorization(tx);
      return run(tx);
    });
  const owner = <T>(
    workspaceId: string,
    userId: string,
    run: (tx: AuthorizationTransaction, actor: HumanActor) => Promise<T>,
  ) =>
    transaction(workspaceId, async tx => {
      const actor = await resolveHuman(tx, userId);
      await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 841734))', [
        `${tx.schema}:${actor.membershipId}`,
      ]);
      return run(tx, actor);
    });
  const note = (tx: AuthorizationTransaction, sourceId: string, notice: MessageNotice | null) =>
    tx.client.query(`UPDATE ${table(tx, 'sources')} SET last_error=$2 WHERE id=$1`, [sourceId, notice]);
  const checkSoon = (tx: AuthorizationTransaction, sourceId: string) =>
    tx.client.query(
      `UPDATE ${table(tx, 'sources')} SET due_at=clock_timestamp() WHERE id=$1 AND enabled AND due_at>clock_timestamp()`,
      [sourceId],
    );

  async function settingsView(
    tx: AuthorizationTransaction,
    membershipId: string,
    appId: MessageAppId,
  ): Promise<MessageSettingsView> {
    const proactivity = await readProactivity(tx, membershipId);
    const meetingHours = await readMeetingHours(tx, membershipId);
    const view = {
      app: appId,
      enabled: false,
      revision: 0,
      notice: null,
      account: null,
      proactivity,
      ...(meetingHours ? { meetingHours } : {}),
    };
    if (!hasMessages(tx)) return { ...view, state: 'unavailable' };
    const app = appOf(appId);
    const row = await loadSource(tx, { membershipId, app: appId });
    if (!row?.enabled) return { ...view, revision: row?.revision ?? 0, state: 'off' };
    let state: MessageSettingsView['state'];
    try {
      const current = await currentAccount(tx, app, row, 'send');
      state = !current ? 'account-changed' : row.agreed ? 'on' : 'confirm';
    } catch {
      state = 'reconnect-required';
    }
    const usage = await usageOf(tx, row);
    const limit =
      usage.decisions >= limits.dailyDecisions && usage.waiting
        ? 'daily-limit'
        : usage.drafts >= limits.dailyDrafts
          ? 'draft-limit'
          : null;
    return messageSettingsViewSchema.parse({
      ...view,
      enabled: true,
      revision: row.revision,
      state,
      notice: row.last_error ?? limit,
      account: await app.describe(tx, row.integration_id),
    });
  }

  async function claimScan(work: MessageWork) {
    return transaction(work.workspaceId, async tx => {
      if (!hasMessages(tx)) return null;
      const row = await loadSource(tx, { id: work.sourceId });
      if (!row?.enabled || !row.agreed || (row.lease_until && row.lease_until.getTime() > Date.now())) return null;
      const app = appOf(row.app);
      const account = await currentAccount(tx, app, row, 'read').catch(() => null);
      if (!account) {
        await tx.client.query(
          `UPDATE ${table(tx, 'sources')} SET due_at=clock_timestamp()+interval '15 minutes' WHERE id=$1`,
          [row.id],
        );
        return null;
      }
      await recoverExpiredSends(tx, appOf, row.membership_id);
      await tx.client.query(
        `UPDATE ${table(tx, 'sources')} SET epoch=epoch+1,lease_until=clock_timestamp()+interval '5 minutes' WHERE id=$1`,
        [row.id],
      );
      const known = new Map(
        z
          .array(z.object({ conversation_id: z.string(), version: z.string() }))
          .parse(
            (
              await tx.client.query(
                `SELECT conversation_id,version FROM ${table(tx, 'conversations')} WHERE source_id=$1`,
                [row.id],
              )
            ).rows,
          )
          .map(entry => [entry.conversation_id, entry.version]),
      );
      return {
        app,
        account,
        epoch: row.epoch + 1,
        known,
        open: (await openItems(tx, row.id)).map(item => item.conversation_id),
      };
    });
  }

  const scanning = <T>(
    work: MessageWork,
    epoch: number,
    run: (tx: AuthorizationTransaction, row: SourceRow) => Promise<T>,
  ) =>
    transaction(work.workspaceId, async tx => {
      const row = await loadSource(tx, { id: work.sourceId });
      if (!row?.enabled || row.epoch !== epoch || !row.lease_until || row.lease_until.getTime() <= Date.now())
        throw new MessageError('message-stale');
      if (!(await currentAccount(tx, appOf(row.app), row, 'read'))) throw new MessageError('message-stale');
      return run(tx, row);
    });

  async function applyJudgement(
    tx: AuthorizationTransaction,
    row: SourceRow,
    conversationId: string,
    { version, judgement }: Conversation,
  ) {
    const open = await openItems(tx, row.id, conversationId);
    if (open.some(item => item.status === 'sending')) return;
    const waiting = judgement.kind === 'waiting' ? judgement.message : null;
    for (const item of open) {
      if (item.message_id === waiting?.id) continue;
      if (judgement.kind === 'answered') await closeItem(tx, item.id, 'answered', 'answered');
      else await closeItem(tx, item.id, 'superseded', judgement.kind === 'gone' ? 'message-gone' : 'newer-message');
    }
    if (waiting)
      await tx.client.query(
        `INSERT INTO ${table(tx, 'items')}
           (id,source_id,membership_id,user_id,app,integration_id,account_id,generation,conversation_id,message_id,received_at,first_check)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
        [
          randomUUID(),
          row.id,
          row.membership_id,
          row.user_id,
          row.app,
          row.integration_id,
          row.account_id,
          row.generation,
          conversationId,
          waiting.id,
          new Date(waiting.receivedAt),
          row.scanned_at === null,
        ],
      );
    if (version)
      await tx.client.query(
        `INSERT INTO ${table(tx, 'conversations')} (source_id,conversation_id,version) VALUES ($1,$2,$3)
         ON CONFLICT (source_id,conversation_id) DO UPDATE SET version=$3,seen_at=clock_timestamp()`,
        [row.id, conversationId, version],
      );
  }

  async function claimItem(work: MessageWork) {
    return transaction(work.workspaceId, async tx => {
      if (!hasMessages(tx)) return null;
      const row = await loadSource(tx, { id: work.sourceId });
      if (!row?.enabled || !row.agreed) return null;
      const app = appOf(row.app);
      const account = await currentAccount(tx, app, row, 'read').catch(() => null);
      if (!account) return null;
      const items = table(tx, 'items');
      await tx.client.query(
        `UPDATE ${items} SET status='queued',epoch=epoch+1,lease_until=NULL
         WHERE source_id=$1 AND status='working' AND lease_until<=clock_timestamp()`,
        [row.id],
      );
      for (const item of await openItems(tx, row.id)) {
        if (item.status !== 'queued') continue;
        if (item.step === 'draft' && item.attempts >= maxAttempts) await showWithoutDraft(tx, item.id);
        else if (item.step === 'decide' && item.received_at.getTime() < Date.now() - 7 * 86_400_000)
          await closeItem(tx, item.id, 'skipped', 'too-old');
      }
      const usage = await usageOf(tx, row);
      const next = z
        .object({ id: z.uuid() })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT id FROM ${items} WHERE source_id=$1 AND status='queued' AND retry_at<=clock_timestamp()
                 AND (step='draft' OR ($2::boolean AND (NOT first_check OR $3::boolean OR decided_at>=$4)))
               ORDER BY requested DESC,received_at DESC,id LIMIT 1 FOR UPDATE`,
              [
                row.id,
                usage.decisions < limits.dailyDecisions,
                row.scanned_at !== null && usage.first_decisions < limits.firstDecisions,
                row.enabled_at,
              ],
            )
          ).rows[0],
        );
      if (!next) return null;
      await tx.client.query(
        `UPDATE ${items} SET status='working',epoch=epoch+1,attempts=attempts+1,lease_until=clock_timestamp()+interval '3 minutes' WHERE id=$1`,
        [next.id],
      );
      const item = await loadItem(tx, account.actor, next.id);
      return item ? { app, row, item, account } : null;
    });
  }

  const showWithoutDraft = (tx: AuthorizationTransaction, itemId: string) =>
    tx.client.query(
      `UPDATE ${table(tx, 'items')} SET status='attention',reason='draft-failed',requested=false,revision=revision+1,
         shown_at=COALESCE(shown_at,clock_timestamp()),lease_until=NULL,epoch=epoch+1 WHERE id=$1`,
      [itemId],
    );

  async function finishFirstCheck(work: MessageWork) {
    await transaction(work.workspaceId, async tx => {
      if (!hasMessages(tx)) return;
      const row = await loadSource(tx, { id: work.sourceId });
      if (!row?.enabled || row.scanned_at === null) return;
      if ((await usageOf(tx, row)).first_decisions < limits.firstDecisions) return;
      for (const item of await openItems(tx, row.id))
        if (
          item.first_check &&
          item.status === 'queued' &&
          item.step === 'decide' &&
          (!item.decided_at || item.decided_at < row.enabled_at)
        )
          await closeItem(tx, item.id, 'skipped', 'first-check-limit');
    });
  }

  async function process(
    work: MessageWork,
    claim: NonNullable<Awaited<ReturnType<typeof claimItem>>>,
    session: AppSession,
    model: MessageModel,
  ): Promise<'done' | 'blocked'> {
    const { row, account } = claim;
    let { item } = claim;
    const authorized = <T>(run: (tx: AuthorizationTransaction, current: ItemRow) => Promise<T>) =>
      transaction(work.workspaceId, async tx => {
        const source = await loadSource(tx, { id: work.sourceId });
        if (!source?.enabled || source.revision !== row.revision) throw new MessageError('message-stale');
        if (!(await currentAccount(tx, appOf(source.app), source, 'read'))) throw new MessageError('message-stale');
        const current = await loadItem(tx, account.actor, item.id);
        if (
          current?.status !== 'working' ||
          current.epoch !== item.epoch ||
          !current.lease_until ||
          current.lease_until.getTime() <= Date.now()
        )
          throw new MessageError('message-stale');
        return run(tx, current);
      });
    const call = (column: 'decided_at' | 'drafted_at') => {
      let guard: Guard = async () => undefined;
      const modelCall: ModelCall = {
        workspaceId: work.workspaceId,
        userId: row.user_id,
        membershipId: row.membership_id,
        itemId: item.id,
        attemptId: `message:${item.id}:${item.step}:${item.epoch}`,
        authorize: next =>
          authorized(async tx => {
            if (next) guard = next;
            await guard(tx);
          }),
        dispatch: async run => {
          const started = await authorized(async tx => {
            await guard(tx);
            await tx.client.query(`UPDATE ${table(tx, 'items')} SET ${column}=clock_timestamp() WHERE id=$1`, [
              item.id,
            ]);
            const result = run();
            void result.catch(() => undefined);
            return { result };
          });
          return started.result;
        },
      };
      return { modelCall, publish: (run: Guard) => authorized(async tx => (await guard(tx), run(tx))) };
    };
    const retry = async (error: unknown) => {
      if (isStale(error)) return;
      const appFailed = isAppUnavailable(error);
      log('warn', 'activity', 'call_failed', {
        operation: `message.${item.step}`,
        workspaceId: work.workspaceId,
        ...errorAttributes(error),
      });
      await authorized(async tx => {
        if (item.step === 'draft' && !appFailed && item.attempts >= maxAttempts) await showWithoutDraft(tx, item.id);
        else
          await tx.client.query(
            `UPDATE ${table(tx, 'items')} SET status='queued',epoch=epoch+1,lease_until=NULL,attempts=attempts-$2::integer,
               retry_at=clock_timestamp()+$3::integer*interval '1 minute' WHERE id=$1`,
            [item.id, appFailed ? 1 : 0, appFailed ? 5 : 2],
          );
        await note(tx, row.id, appFailed ? 'app-unavailable' : 'check-failed');
      }).catch(failure => {
        if (!isStale(failure)) throw failure;
      });
    };

    try {
      const read = await session.read(item.conversation_id);
      const message =
        read.judgement.kind === 'waiting' && read.judgement.message.id === item.message_id
          ? read.judgement.message
          : null;
      if (!message) {
        await authorized(tx =>
          tx.client
            .query(`UPDATE ${table(tx, 'items')} SET status='queued',lease_until=NULL WHERE id=$1`, [item.id])
            .then(() => applyJudgement(tx, row, item.conversation_id, read)),
        );
        return 'done';
      }
      const { text } = read;
      if (!text) {
        await authorized(tx => closeItem(tx, item.id, 'skipped', 'skipped'));
        return 'done';
      }
      const { timeZone, hours } = await authorized(async tx => ({
        timeZone: (await readProactivity(tx, row.membership_id)).timeZone,
        hours: await readMeetingHours(tx, row.membership_id),
      }));
      const at = new Date();
      const today = dayIn(timeZone, at);
      const base = { today, ownAddresses: session.ownAddresses, sender: message.from, subject: text.subject };

      if (item.step === 'decide') {
        const { modelCall, publish } = call('decided_at');
        const answer = await model
          .decide(modelCall, {
            ...base,
            now: at.toISOString(),
            timeZone,
            app: row.app,
            sentTo: message.direct ? 'the person' : 'others, with the person copied',
            automatic: message.automatic,
            mailingList: message.mailingList,
            canReply: message.canReply,
            thread: shortened(text.thread),
          })
          .catch((error: unknown) => {
            if (isStale(error) || item.attempts < maxAttempts) throw error;
            return { kind: 'refused' as const };
          });
        if (answer.kind === 'blocked') {
          await authorized(async tx => {
            await tx.client.query(
              `UPDATE ${table(tx, 'items')} SET status='queued',attempts=attempts-1,epoch=epoch+1,lease_until=NULL,
                 retry_at=clock_timestamp()+interval '5 minutes' WHERE id=$1`,
              [item.id],
            );
            await note(tx, row.id, answer.reason);
          });
          return 'blocked';
        }
        const decision = answer.kind === 'decided' ? answer.decision : null;
        let drafting = false;
        await publish(async tx => {
          drafting = await publishDecision(tx, row, item, { decision, message, text });
          await note(tx, row.id, null);
        });
        if (!drafting) return 'done';
        const request = decision?.meeting;
        item = {
          ...item,
          step: 'draft',
          epoch: item.epoch + 1,
          attempts: 1,
          meeting: request ? storedMeetingSchema.parse({ request }) : null,
        };
      }

      const checked = item.meeting && hours ? await checkCalendar(session, item.meeting, hours, timeZone) : null;
      const { modelCall, publish } = call('drafted_at');
      const drafted = await model.draft(modelCall, {
        ...base,
        thread: text.thread,
        meeting: checked?.offered ?? null,
      });
      await publish(async tx => {
        if (drafted.kind !== 'drafted') {
          await showWithoutDraft(tx, item.id);
          await note(tx, row.id, drafted.kind === 'blocked' ? drafted.reason : null);
          return;
        }
        await tx.client.query(
          `UPDATE ${table(tx, 'items')} SET status='ready',content=content||$2::jsonb,shown_at=COALESCE(shown_at,clock_timestamp()),
             revision=revision+1,lease_until=NULL,reason=NULL WHERE id=$1`,
          [
            item.id,
            JSON.stringify({ reply: drafted.reply, check: checkOf(drafted, checked?.meeting ?? null, timeZone) }),
          ],
        );
        if (checked) await saveMeeting(tx, item.id, checked.meeting);
        await note(tx, row.id, null);
      });
      return drafted.kind === 'blocked' ? 'blocked' : 'done';
    } catch (error) {
      await retry(error);
      return 'done';
    }
  }

  async function publishDecision(
    tx: AuthorizationTransaction,
    row: SourceRow,
    item: ItemRow,
    { decision, message, text }: Decided,
  ) {
    const result = decision ? resultOf(decision, message) : 'attention';
    const content: MessageContent = {
      from: message.from,
      replyToDiffers: message.replyToDiffers,
      canReply: message.canReply,
      direct: message.direct,
      subject: text.subject,
      message: text.message,
      rfcMessageId: text.rfcMessageId,
      summary: decision?.summary ?? null,
      action: decision?.action ?? null,
      due: decision?.due ?? null,
      reply: null,
      check: null,
    };
    const usage = await usageOf(tx, row);
    const drafting =
      result === 'draft' &&
      usage.drafts < limits.dailyDrafts &&
      !(item.first_check && usage.first_drafts >= limits.firstDrafts);
    await tx.client.query(
      `UPDATE ${table(tx, 'items')} SET outcome=$2,category=$3,confidence=$4,urgent=$5 WHERE id=$1`,
      [
        item.id,
        decision?.outcome ?? null,
        decision?.category ?? null,
        decision?.confidence ?? null,
        result !== 'ignore' && (decision?.urgent ?? false),
      ],
    );
    await saveMeeting(tx, item.id, decision?.meeting ? storedMeetingSchema.parse({ request: decision.meeting }) : null);
    if (result === 'ignore') await closeItem(tx, item.id, 'ignored', 'ignored');
    else if (drafting)
      await tx.client.query(
        `UPDATE ${table(tx, 'items')} SET step='draft',content=$2,attempts=1,epoch=epoch+1,
           lease_until=clock_timestamp()+interval '3 minutes' WHERE id=$1`,
        [item.id, content],
      );
    else
      await tx.client.query(
        `UPDATE ${table(tx, 'items')} SET status='attention',content=$2,shown_at=clock_timestamp(),lease_until=NULL,reason=NULL WHERE id=$1`,
        [item.id, content],
      );
    return drafting;
  }

  return {
    async read(workspaceId: string, userId: string, app: MessageAppId) {
      return owner(workspaceId, userId, (tx, actor) => settingsView(tx, actor.membershipId, app));
    },
    async configure(
      workspaceId: string,
      userId: string,
      appId: MessageAppId,
      input: z.input<typeof messageSettingsCommandSchema>,
    ) {
      const command = messageSettingsCommandSchema.parse(input);
      const app = appOf(appId);
      return owner(workspaceId, userId, async (tx, actor) => {
        if (!hasMessages(tx)) throw new MessageError('messages-unavailable');
        const row = await loadSource(tx, { membershipId: actor.membershipId, app: appId });
        if ((row?.revision ?? 0) !== command.revision) throw new MessageError('message-conflict');
        if (!command.enabled) {
          if (!row?.enabled) return settingsView(tx, actor.membershipId, appId);
          await recoverExpiredSends(tx, appOf, actor.membershipId);
          await tx.client.query(
            `UPDATE ${table(tx, 'items')} SET status='queued',step='decide',requested=false,content=NULL,outcome=NULL,category=NULL,
               confidence=NULL,urgent=false,shown_at=NULL,reason=NULL,lease_until=NULL,attempts=0,
               retry_at=clock_timestamp(),epoch=epoch+1,revision=revision+1
             WHERE source_id=$1 AND status IN ('queued','working','attention','ready')`,
            [row.id],
          );
          if (hasMeetingTimes(tx))
            await tx.client.query(
              `UPDATE ${table(tx, 'items')} SET meeting=NULL WHERE source_id=$1 AND status='queued'`,
              [row.id],
            );
          for (const item of await openItems(tx, row.id))
            if (item.status === 'unknown') await closeItem(tx, item.id, 'dismissed', 'dismissed');
          await tx.client.query(
            `UPDATE ${table(tx, 'sources')} SET enabled=false,revision=revision+1,epoch=epoch+1,lease_until=NULL,last_error=NULL WHERE id=$1`,
            [row.id],
          );
          return settingsView(tx, actor.membershipId, appId);
        }
        const account = await app.account(tx, actor, 'send');
        const mode = (await hasProactivity(tx, actor.membershipId))
          ? (await readProactivity(tx, actor.membershipId)).mode
          : await options.memory?.read({ ...tx, workspaceId }, actor);
        await saveProactivity(tx, actor.membershipId, { mode: mode ?? 'draft', timeZone: command.timeZone });
        if (row) {
          const sameAccount = row.integration_id === account.integrationId && row.account_id === account.accountId;
          if (row.enabled && row.agreed && sameAccount) return settingsView(tx, actor.membershipId, appId);
          if (!sameAccount)
            for (const item of await openItems(tx, row.id))
              if (item.status !== 'sending') await closeItem(tx, item.id, 'skipped', 'account-changed');
          await tx.client.query(`DELETE FROM ${table(tx, 'conversations')} WHERE source_id=$1`, [row.id]);
        }
        await tx.client.query(
          `INSERT INTO ${table(tx, 'sources')} AS saved
             (id,membership_id,user_id,app,integration_id,account_id,generation,revision,enabled,agreed)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,true)
           ON CONFLICT (membership_id,app) DO UPDATE SET integration_id=$5,account_id=$6,generation=$7,revision=$8,enabled=true,
             agreed=true,enabled_at=clock_timestamp(),scanned_at=NULL,epoch=saved.epoch+1,lease_until=NULL,
             due_at=clock_timestamp(),last_error=NULL`,
          [
            row?.id ?? randomUUID(),
            actor.membershipId,
            actor.userId,
            appId,
            account.integrationId,
            account.accountId,
            account.generation,
            command.revision + 1,
          ],
        );
        return settingsView(tx, actor.membershipId, appId);
      });
    },
    async setProactivity(workspaceId: string, userId: string, app: MessageAppId, input: Proactivity) {
      const value = proactivitySchema.parse(input);
      return owner(workspaceId, userId, async (tx, actor) => {
        if (!hasMessages(tx)) throw new MessageError('messages-unavailable');
        await saveProactivity(tx, actor.membershipId, value);
        await options.memory?.save({ ...tx, workspaceId }, actor, value.mode);
        return settingsView(tx, actor.membershipId, app);
      });
    },
    async setMeetingHours(
      workspaceId: string,
      userId: string,
      app: MessageAppId,
      input: z.input<typeof meetingHoursCommandSchema>,
    ) {
      const { timeZone, ...hours } = meetingHoursCommandSchema.parse(input);
      return owner(workspaceId, userId, async (tx, actor) => {
        if (!hasMeetingTimes(tx)) throw new MessageError('messages-unavailable');
        if (!(await saveMeetingHours(tx, actor.membershipId, hours, timeZone))) throw new MessageError('message-stale');
        return settingsView(tx, actor.membershipId, app);
      });
    },
    async due(workspaceId: string): Promise<MessageWork[]> {
      return transaction(workspaceId, async tx =>
        hasMessages(tx)
          ? (
              await tx.client.query(
                `SELECT id FROM ${table(tx, 'sources')} WHERE enabled AND agreed AND due_at<=clock_timestamp()
                   AND (lease_until IS NULL OR lease_until<=clock_timestamp()) ORDER BY due_at,id LIMIT 20`,
              )
            ).rows.map(row => messageWorkSchema.parse({ workspaceId, sourceId: row.id }))
          : [],
      );
    },
    async find(raw: MessageWork) {
      const work = messageWorkSchema.parse(raw);
      const claimed = await claimScan(work);
      if (!claimed) return;
      const { app, account, epoch, known } = claimed;
      let complete = false;
      try {
        const session = await app.open(work.workspaceId, account.actor, account);
        const listed = await session.changes();
        const changed = listed.filter(entry => known.get(entry.id) !== entry.version).map(entry => entry.id);
        const listedIds = new Set(listed.map(entry => entry.id));
        const unlisted = [...new Set(claimed.open)].filter(id => !listedIds.has(id));
        for (const id of [...unlisted.slice(0, conversationsPerCheck), ...changed.slice(0, conversationsPerCheck)]) {
          const conversation = await session.conversation(id);
          await scanning(work, epoch, (tx, row) => applyJudgement(tx, row, id, conversation));
        }
        complete = changed.length <= conversationsPerCheck;
        await scanning(work, epoch, async (tx, row) => {
          if (complete)
            await tx.client.query(
              `UPDATE ${table(tx, 'sources')} SET scanned_at=COALESCE(scanned_at,clock_timestamp()) WHERE id=$1`,
              [row.id],
            );
          if (row.last_error === 'app-unavailable') await note(tx, row.id, null);
          await tx.client.query(
            `DELETE FROM ${table(tx, 'conversations')} WHERE source_id=$1 AND seen_at<clock_timestamp()-interval '15 days'`,
            [row.id],
          );
        });
      } catch (error) {
        complete = true;
        if (!isStale(error)) {
          log('warn', 'activity', 'call_failed', {
            operation: 'message.find',
            workspaceId: work.workspaceId,
            ...errorAttributes(error),
          });
          await transaction(work.workspaceId, tx =>
            tx.client.query(
              `UPDATE ${table(tx, 'sources')} SET last_error='app-unavailable' WHERE id=$1 AND epoch=$2`,
              [work.sourceId, epoch],
            ),
          );
        }
      } finally {
        await transaction(work.workspaceId, tx =>
          tx.client.query(
            `UPDATE ${table(tx, 'sources')} SET lease_until=NULL,
               due_at=clock_timestamp()+CASE WHEN $3::boolean THEN interval '5 minutes' ELSE interval '1 second' END
             WHERE id=$1 AND epoch=$2`,
            [work.sourceId, epoch, complete],
          ),
        );
      }
    },
    async prepare(raw: MessageWork, model: MessageModel) {
      const work = messageWorkSchema.parse(raw);
      const deadline = Date.now() + runMs;
      let session: { generation: number; value: AppSession } | undefined;
      let more = true;
      for (let count = 0; count < itemsPerRun && Date.now() < deadline; count++) {
        const claim = await claimItem(work);
        if (!claim) {
          more = false;
          break;
        }
        const { app, account } = claim;
        const open = async () => {
          if (session?.generation !== account.generation)
            session = {
              generation: account.generation,
              value: await app.open(work.workspaceId, account.actor, account),
            };
          return session.value;
        };
        const lazy: AppSession = {
          get ownAddresses() {
            return session?.value.ownAddresses ?? [];
          },
          changes: async () => (await open()).changes(),
          conversation: async id => (await open()).conversation(id),
          read: async id => (await open()).read(id),
          busy: async (from, to) => (await open()).busy(from, to),
        };
        if ((await process(work, claim, lazy, model)) === 'blocked') return;
      }
      await finishFirstCheck(work);
      if (more) await transaction(work.workspaceId, tx => checkSoon(tx, work.sourceId));
    },
    async inbox(tx: AuthorizationTransaction, actor: HumanActor, now = new Date()): Promise<MessageItem[]> {
      if (!hasMessages(tx)) return [];
      const setting = await readProactivity(tx, actor.membershipId);
      const connected = new Map<string, boolean>();
      const isConnected = async (item: ItemRow) => {
        const key = `${item.integration_id}:${item.account_id}`;
        const found =
          connected.get(key) ??
          (await appOf(item.app)
            .account(tx, actor, 'send', item.integration_id)
            .then(
              account => account.accountId === item.account_id,
              () => false,
            ));
        connected.set(key, found);
        return found;
      };
      const items: MessageItem[] = [];
      for (const item of await visibleItems(tx, actor)) {
        const { content, shown_at: shownAt } = item;
        if (!content || !shownAt) continue;
        const working = item.status === 'queued' || item.status === 'working';
        if (
          item.status !== 'sending' &&
          item.status !== 'unknown' &&
          !interruptsNow(setting, { preparedAt: shownAt, receivedAt: item.received_at, blocked: item.urgent }, now)
        )
          continue;
        const isUp = await isConnected(item);
        const { meeting } = item;
        items.push(
          messageItemSchema.parse({
            id: item.id,
            kind: 'message',
            app: item.app,
            revision: item.revision,
            status: working ? 'drafting' : item.status,
            from: content.from,
            replyToDiffers: content.replyToDiffers,
            canDraft: item.status === 'attention' && content.canReply,
            subject: content.subject,
            message: content.message,
            summary: content.summary,
            action: content.action,
            due: content.due,
            category: item.category,
            urgent: item.urgent,
            reply: item.status === 'attention' || working ? null : content.reply,
            check: content.check,
            ...(item.status === 'ready' && meeting?.state && meeting.checkedAt && meeting.timeZone
              ? {
                  meeting: {
                    state: meeting.state,
                    checkedAt: meeting.checkedAt,
                    timeZone: meeting.timeZone,
                    times: meeting.times,
                    unconfirmed: meeting.unconfirmed,
                  },
                }
              : {}),
            needsReconnect: !isUp,
            problem: item.reason === 'not-sent' || item.reason === 'draft-failed' ? item.reason : null,
            url: appOf(item.app).link(item.conversation_id),
            receivedAt: item.received_at.toISOString(),
            createdAt: item.received_at.toISOString(),
          }),
        );
        if (items.length === 100) break;
      }
      return items;
    },
    async requestDraft(
      workspaceId: string,
      userId: string,
      itemId: string,
      input: z.input<typeof draftMessageSchema>,
    ): Promise<MessageOutcome & { work: MessageWork | null }> {
      const command = draftMessageSchema.parse(input);
      return owner(workspaceId, userId, async (tx, actor) => {
        if (!hasMessages(tx)) throw new AccessDenied();
        const sourceId = await sourceOf(tx, actor, itemId);
        const source = sourceId && (await loadSource(tx, { id: sourceId }));
        const item = await loadItem(tx, actor, itemId);
        if (!item || !source) throw new AccessDenied();
        if (item.requested && item.shown_at && (item.status === 'queued' || item.status === 'working'))
          return { outcome: 'drafting' as const, work: null };
        if (item.status !== 'attention' || !item.content?.canReply) throw new MessageError('message-stale');
        if (item.revision !== command.revision) throw new MessageError('message-conflict');
        if (!source.enabled || !source.agreed || !(await currentAccount(tx, appOf(item.app), source, 'send')))
          throw new MessageError('message-stale');
        await tx.client.query(
          `UPDATE ${table(tx, 'items')} SET status='queued',step='draft',requested=true,attempts=0,reason=NULL,
             retry_at=clock_timestamp(),revision=revision+1,epoch=epoch+1 WHERE id=$1`,
          [item.id],
        );
        await checkSoon(tx, source.id);
        return { outcome: 'drafting' as const, work: { workspaceId, sourceId: source.id } };
      });
    },
    async approve(
      workspaceId: string,
      userId: string,
      itemId: string,
      input: z.input<typeof approveMessageSchema>,
      senders: Record<MessageAppId, SendReply>,
    ): Promise<MessageOutcome> {
      const command = approveMessageSchema.parse(input);
      const claimed = await owner(workspaceId, userId, async (tx, actor) => {
        if (!hasMessages(tx)) throw new AccessDenied();
        await recoverExpiredSends(tx, appOf, actor.membershipId);
        const item = await loadItem(tx, actor, itemId);
        if (!item) throw new AccessDenied();
        const { content, status } = item;
        if (status === 'queued' || status === 'working' || status === 'attention')
          throw new MessageError('message-stale');
        if (status !== 'ready' || !content)
          return {
            kind: 'done' as const,
            outcome: status === 'sent' || status === 'sending' || status === 'unknown' ? status : ('closed' as const),
          };
        if (item.revision !== command.revision) throw new MessageError('message-conflict');
        const account = await appOf(item.app).account(tx, actor, 'send', item.integration_id);
        if (account.accountId !== item.account_id) throw new MessageError('message-stale');
        const commandId = randomUUID();
        await tx.client.query(
          `UPDATE ${table(tx, 'items')} SET status='sending',command_id=$2,sending_body=$3,send_id=NULL,reason=NULL,
             epoch=epoch+1,lease_until=clock_timestamp()+interval '2 minutes' WHERE id=$1`,
          [item.id, commandId, command.reply],
        );
        return { kind: 'claimed' as const, item, content, commandId, epoch: item.epoch + 1, account, actor };
      });
      if (claimed.kind === 'done') return { outcome: claimed.outcome };
      const { item, content, commandId, epoch, account, actor } = claimed;
      const app = appOf(item.app);
      const held = <T>(run: (tx: AuthorizationTransaction, current: ItemRow) => Promise<T>) =>
        owner(workspaceId, userId, async (tx, member) => {
          const current = await loadItem(tx, member, item.id);
          if (current?.status !== 'sending' || current.epoch !== epoch) throw new MessageError('message-stale');
          return run(tx, current);
        });
      try {
        const session = await app.open(workspaceId, actor, account);
        const { judgement } = await session.conversation(item.conversation_id);
        if (judgement.kind !== 'waiting' || judgement.message.id !== item.message_id) {
          const [status, reason] =
            judgement.kind === 'answered'
              ? (['answered', 'answered'] as const)
              : judgement.kind === 'gone'
                ? (['superseded', 'message-gone'] as const)
                : (['superseded', 'newer-message'] as const);
          await held(tx => closeItem(tx, item.id, status, reason));
          await transaction(workspaceId, tx => checkSoon(tx, item.source_id));
          return { outcome: reason };
        }
        const stopped = item.meeting && (await confirmTimes(session, item.meeting));
        if (stopped) {
          await held(async tx => {
            await tx.client.query(
              `UPDATE ${table(tx, 'items')} SET status='ready',command_id=NULL,sending_body=NULL,lease_until=NULL,
                 content=content||$2::jsonb,epoch=epoch+1,revision=revision+1 WHERE id=$1`,
              [item.id, JSON.stringify({ reply: command.reply })],
            );
            await saveMeeting(tx, item.id, stopped.meeting);
          });
          return { outcome: stopped.outcome };
        }
        await senders[item.app]({
          workspaceId,
          userId,
          account,
          conversationId: item.conversation_id,
          commandId,
          to: content.from.address,
          subject: content.subject,
          body: command.reply,
          rfcMessageId: content.rfcMessageId,
          hold: sendId =>
            held(async (tx, current) => {
              if (!current.lease_until || current.lease_until.getTime() <= Date.now())
                throw new MessageError('message-stale');
              await tx.client.query(
                `UPDATE ${table(tx, 'items')} SET send_id=$2,lease_until=clock_timestamp()+interval '11 minutes' WHERE id=$1`,
                [item.id, sendId],
              );
            }),
        });
        return { outcome: await held((tx, current) => settleSending(tx, app, current)) };
      } catch (error) {
        await held((tx, current) => settleSending(tx, app, current)).catch(() => undefined);
        throw error;
      }
    },
    async close(
      workspaceId: string,
      userId: string,
      itemId: string,
      input: z.input<typeof closeMessageSchema>,
    ): Promise<MessageOutcome> {
      const command = closeMessageSchema.parse(input);
      return owner(workspaceId, userId, async (tx, actor) => {
        if (!hasMessages(tx)) throw new AccessDenied();
        await recoverExpiredSends(tx, appOf, actor.membershipId);
        const item = await loadItem(tx, actor, itemId);
        if (!item) throw new AccessDenied();
        if (item.status === 'sending') return { outcome: 'sending' };
        if (['ready', 'unknown', 'attention'].includes(item.status)) {
          if (item.revision !== command.revision) throw new MessageError('message-conflict');
          await closeItem(tx, item.id, 'dismissed', 'dismissed', command.notUseful ?? false);
          return { outcome: 'closed' };
        }
        if (item.status === 'queued' || item.status === 'working') throw new MessageError('message-stale');
        return { outcome: 'closed' };
      });
    },
  };
}
export type Messages = ReturnType<typeof createMessages>;
