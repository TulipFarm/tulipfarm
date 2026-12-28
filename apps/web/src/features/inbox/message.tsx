import { useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import type { MessageItem, MessageOutcome } from '@tulipfarm/messages/contracts';
import { CheckIcon, ExternalLinkIcon, ReplyIcon, SendIcon } from '@tulipfarm/icons';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { toast } from '@tulipfarm/sprout/toast';
import { GoogleRequestError } from '@/lib/google-workspace';
import { MessageMeeting } from '@/features/inbox/message-meeting';
import { messageApi } from '@/lib/messages';

const outcomes: Record<
  MessageOutcome['outcome'],
  { title: string; description?: string; type: 'success' | 'info' | 'error' }
> = {
  sent: { title: 'Reply sent', type: 'success' },
  sending: { title: 'This reply is already being sent', type: 'info' },
  unknown: {
    title: 'Could not confirm the reply was sent',
    description: 'Check the conversation in Gmail. It will not be sent again.',
    type: 'error',
  },
  'not-sent': {
    title: 'Reply not sent',
    description: 'Gmail refused it. Your reply is still in your Inbox.',
    type: 'error',
  },
  answered: { title: 'Nothing was sent', description: 'You already answered this email in Gmail.', type: 'info' },
  'newer-message': {
    title: 'Nothing was sent',
    description: 'A newer message arrived in this conversation. It will be checked again.',
    type: 'info',
  },
  'message-gone': {
    title: 'Nothing was sent',
    description: 'The email is no longer in your Gmail inbox.',
    type: 'info',
  },
  'time-taken': {
    title: 'Nothing was sent',
    description: 'A time in your reply is no longer free. Review it, then approve again.',
    type: 'info',
  },
  'calendar-unavailable': {
    title: 'Nothing was sent',
    description: 'Your calendar could not be checked. Review the times, then approve again to send.',
    type: 'info',
  },
  drafting: { title: 'Writing a reply', description: 'It will appear here in a moment.', type: 'info' },
  closed: { title: 'This message was already closed', type: 'info' },
};

type Action = 'approve' | 'draft' | 'done' | 'not-useful';

const statuses: Record<MessageItem['status'], { label: string; variant: 'warning' | 'destructive' | 'secondary' }> = {
  attention: { label: 'Needs attention', variant: 'warning' },
  drafting: { label: 'Writing reply', variant: 'secondary' },
  ready: { label: 'Reply ready', variant: 'warning' },
  sending: { label: 'Sending', variant: 'warning' },
  unknown: { label: 'Not confirmed', variant: 'destructive' },
};

function failure(error: unknown, action: Action) {
  const sending = action === 'approve';
  if (error instanceof GoogleRequestError) {
    if (error.code === 'app-unavailable')
      return sending
        ? 'Gmail could not be reached, so nothing was sent. Try again.'
        : 'Gmail could not be reached. Try again.';
    if (error.code === 'message-conflict' || error.code === 'message-stale')
      return sending
        ? 'This message changed, so nothing was sent. Review it again.'
        : 'This message changed. Review it again.';
    if (['reconnect-required', 'integration-required', 'insufficient-scope', 'stale-integration'].includes(error.code))
      return sending ? 'Nothing was sent. Reconnect Gmail, then try again.' : 'Reconnect Gmail, then try again.';
    if (error.status === 404) return 'This message is no longer available.';
  }
  return sending
    ? 'Could not confirm what happened. Check the conversation in Gmail before trying again.'
    : 'The change could not be saved. Try again.';
}

export function MessageRow({
  workspaceId,
  workspaceSlug,
  item,
  snooze,
  refresh,
  onNavigate,
}: {
  workspaceId: string;
  workspaceSlug: string;
  item: MessageItem;
  snooze: ReactNode;
  refresh: () => Promise<unknown>;
  onNavigate: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sender = item.from.name || item.from.address;
  const reply = draft ?? item.reply ?? '';
  const detailId = `message-${item.id}`;
  const attention = item.status === 'attention';
  const ready = item.status === 'ready';
  const status = statuses[item.status];
  const showActions = attention || open;

  async function run(action: Action) {
    if (busy) return;
    setBusy(action);
    setError(null);
    try {
      const { revision } = item;
      const { outcome } =
        action === 'approve'
          ? await messageApi.approve(workspaceId, item.id, { revision, reply })
          : action === 'draft'
            ? await messageApi.draft(workspaceId, item.id, { revision })
            : await messageApi.close(workspaceId, item.id, { revision, notUseful: action === 'not-useful' });
      toast.add(
        outcome === 'closed' && action === 'done'
          ? { title: 'Message done', type: 'success' }
          : outcome === 'closed' && action === 'not-useful'
            ? { title: 'Marked as not useful', type: 'success' }
            : outcomes[outcome],
      );
    } catch (caught) {
      setError(failure(caught, action));
    } finally {
      await refresh().catch(() => undefined);
      setBusy(null);
    }
  }

  return (
    <li className="flex min-w-0 flex-col gap-2 px-3 py-2">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 grow basis-40 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <Badge size="chip" variant={status.variant}>
              {status.label}
            </Badge>
            {item.urgent && (
              <Badge size="chip" variant="destructive">
                Urgent
              </Badge>
            )}
            {item.due && (
              <Badge size="chip" variant="secondary">
                Due {new Date(`${item.due}T00:00`).toLocaleDateString(undefined, { dateStyle: 'medium' })}
              </Badge>
            )}
            <span className="text-muted-foreground">Gmail</span>
            <span className="text-muted-foreground">
              {new Date(item.receivedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
            </span>
          </div>
          <p className="truncate text-sm font-medium text-foreground">{sender}</p>
          <p className="truncate text-xs text-muted-foreground">{item.subject || 'No subject'}</p>
          {item.summary && <p className="text-sm break-words text-foreground">{item.summary}</p>}
          {item.action && <p className="text-sm break-words text-muted-foreground">What to do: {item.action}</p>}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(attention || ready) && snooze}
          <Button
            size="sm"
            variant="outline"
            aria-expanded={open}
            aria-controls={detailId}
            onClick={() => setOpen(current => !current)}
          >
            {open ? 'Hide' : item.reply === null ? 'Show message' : 'Review reply'}
          </Button>
        </div>
      </div>
      {open && (
        <div id={detailId} className="flex min-w-0 flex-col gap-3">
          <div className="space-y-1 text-sm">
            <p className="break-words text-muted-foreground">
              From {item.from.name ? `${item.from.name} <${item.from.address}>` : item.from.address}
            </p>
            <p className="max-h-48 overflow-y-auto rounded-lg bg-muted p-3 break-words whitespace-pre-wrap">
              {item.message || 'This message has no text.'}
            </p>
          </div>
          {item.reply !== null && (
            <div className="space-y-1 text-sm">
              <p className="break-words text-muted-foreground">Your reply to {item.from.address}</p>
              <Textarea
                aria-label={`Reply to ${sender}`}
                rows={Math.min(14, Math.max(5, reply.split('\n').length + 1))}
                maxLength={20_000}
                value={reply}
                readOnly={!ready || busy !== null}
                onChange={event => {
                  setDraft(event.target.value);
                  setError(null);
                }}
              />
            </div>
          )}
          {item.meeting && ready && <MessageMeeting meeting={item.meeting} />}
          {item.check && ready && (
            <Alert>
              <AlertDescription>Check before sending: {item.check}</AlertDescription>
            </Alert>
          )}
          {item.replyToDiffers && ready && (
            <Alert>
              <AlertDescription>
                This email asks for replies at a different address. This reply goes only to {item.from.address}.
              </AlertDescription>
            </Alert>
          )}
          {item.problem === 'not-sent' && !error && (
            <Alert variant="destructive">
              <AlertDescription>Gmail refused this reply last time, so it was not sent.</AlertDescription>
            </Alert>
          )}
        </div>
      )}
      {item.problem === 'draft-failed' && !error && (
        <Alert>
          <AlertDescription>A reply could not be written. Try again, or answer in Gmail.</AlertDescription>
        </Alert>
      )}
      {item.status === 'unknown' && (
        <Alert variant="destructive">
          <AlertDescription>
            Gmail did not confirm this reply. Check the conversation in Gmail. It will not be sent again.
          </AlertDescription>
        </Alert>
      )}
      {(item.status === 'sending' || item.status === 'drafting') && (
        <p role="status" className="text-sm text-muted-foreground">
          {item.status === 'sending' ? 'Sending your reply…' : 'Writing a reply…'}
        </p>
      )}
      {item.needsReconnect && showActions && ready && (
        <Alert>
          <AlertDescription>Gmail is disconnected. Reconnect it to reply from here.</AlertDescription>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {showActions && (
        <div className="flex flex-wrap gap-1.5">
          {item.needsReconnect && (ready || (attention && item.canDraft)) && (
            <Button
              size="sm"
              variant={ready ? 'default' : 'outline'}
              nativeButton={false}
              render={
                <Link
                  to="/$workspaceSlug/integrations/$integrationId"
                  params={{ workspaceSlug, integrationId: 'gmail' }}
                  search={{ tab: 'accounts' }}
                />
              }
              onClick={onNavigate}
            >
              Reconnect Gmail
            </Button>
          )}
          {!item.needsReconnect && ready && (
            <Button size="sm" disabled={busy !== null || !reply.trim()} onClick={() => void run('approve')}>
              <SendIcon size="sm" />
              {busy === 'approve' ? 'Sending…' : 'Approve and send'}
            </Button>
          )}
          {!item.needsReconnect && attention && item.canDraft && (
            <Button
              size="sm"
              variant={item.category === 'question' || item.category === 'request' ? 'default' : 'outline'}
              disabled={busy !== null}
              onClick={() => void run('draft')}
            >
              <ReplyIcon size="sm" />
              {busy === 'draft' ? 'Starting…' : 'Draft a reply'}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            nativeButton={false}
            render={<a href={item.url} target="_blank" rel="noreferrer" />}
          >
            <ExternalLinkIcon size="sm" />
            Open in Gmail
          </Button>
          {item.status !== 'sending' && (
            <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void run('done')}>
              <CheckIcon size="sm" />
              {busy === 'done' ? 'Saving…' : 'Done'}
            </Button>
          )}
          {(attention || ready) && (
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void run('not-useful')}>
              {busy === 'not-useful' ? 'Saving…' : 'Not useful'}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}
