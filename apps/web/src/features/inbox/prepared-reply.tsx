import { useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import type { PreparedReplyItem, ReplyOutcome } from '@tulipfarm/google-workspace/replies-contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { toast } from '@tulipfarm/sprout/toast';
import { googleApi, GoogleRequestError } from '@/lib/google-workspace';

const outcomes: Record<
  ReplyOutcome['outcome'],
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
    description: 'A newer message arrived in this conversation. A new reply will be prepared if it needs one.',
    type: 'info',
  },
  'message-gone': {
    title: 'Nothing was sent',
    description: 'The email is no longer in your Gmail inbox.',
    type: 'info',
  },
  closed: { title: 'This reply was already closed', type: 'info' },
};

function failure(error: unknown) {
  if (error instanceof GoogleRequestError) {
    if (error.code === 'gmail-unavailable') return 'Gmail could not be reached, so nothing was sent. Try again.';
    if (error.code === 'reply-conflict' || error.code === 'reply-stale')
      return 'This reply changed, so nothing was sent. Review it again.';
    if (['reconnect-required', 'integration-required', 'insufficient-scope', 'stale-integration'].includes(error.code))
      return 'Nothing was sent. Reconnect Gmail, then try again.';
    if (error.status === 404) return 'This reply is no longer available.';
  }
  return 'Could not confirm what happened. Check the conversation in Gmail before trying again.';
}

export function PreparedReplyRow({
  workspaceId,
  workspaceSlug,
  item,
  snooze,
  refresh,
  onNavigate,
}: {
  workspaceId: string;
  workspaceSlug: string;
  item: PreparedReplyItem;
  snooze: ReactNode;
  refresh: () => Promise<unknown>;
  onNavigate: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState<'approve' | 'dismiss' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reply = draft ?? item.reply;
  const sender = item.from.name || item.from.address;
  const detailId = `prepared-reply-${item.id}`;

  async function run(action: 'approve' | 'dismiss') {
    if (busy) return;
    setBusy(action);
    setError(null);
    try {
      if (action === 'approve') {
        const { outcome } = await googleApi.approveReply(workspaceId, item.id, { revision: item.revision, reply });
        toast.add(outcomes[outcome]);
      } else {
        const { outcome } = await googleApi.dismissReply(workspaceId, item.id, { revision: item.revision });
        toast.add(outcome === 'closed' ? { title: 'Reply dismissed', type: 'success' } : outcomes[outcome]);
      }
    } catch (caught) {
      setError(failure(caught));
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
            <Badge size="chip" variant={item.status === 'unknown' ? 'destructive' : 'warning'}>
              {item.status === 'sending' ? 'Sending' : item.status === 'unknown' ? 'Not confirmed' : 'Reply ready'}
            </Badge>
            {item.urgent && (
              <Badge size="chip" variant="destructive">
                Blocked
              </Badge>
            )}
            <span className="text-muted-foreground">Gmail</span>
            <span className="text-muted-foreground">
              {new Date(item.receivedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
            </span>
          </div>
          <p className="truncate text-sm font-medium text-foreground">{sender}</p>
          <p className="truncate text-xs text-muted-foreground">{item.subject || 'No subject'}</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {item.status === 'ready' && snooze}
          <Button
            size="sm"
            variant="outline"
            aria-expanded={open}
            aria-controls={detailId}
            onClick={() => setOpen(current => !current)}
          >
            {open ? 'Hide reply' : 'Review reply'}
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
              {item.message}
            </p>
          </div>
          <div className="space-y-1 text-sm">
            <p className="break-words text-muted-foreground">Your reply to {item.from.address}</p>
            <Textarea
              aria-label={`Reply to ${sender}`}
              rows={Math.min(14, Math.max(5, reply.split('\n').length + 1))}
              maxLength={20_000}
              value={reply}
              readOnly={item.status !== 'ready' || busy !== null}
              onChange={event => {
                setDraft(event.target.value);
                setError(null);
              }}
            />
          </div>
          {item.check && item.status === 'ready' && (
            <Alert>
              <AlertDescription>Check before sending: {item.check}</AlertDescription>
            </Alert>
          )}
          {item.replyToDiffers && item.status === 'ready' && (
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
          {item.status === 'unknown' && (
            <Alert variant="destructive">
              <AlertDescription>
                Gmail did not confirm this reply. Check the conversation in Gmail. It will not be sent again.
              </AlertDescription>
            </Alert>
          )}
          {item.status === 'sending' && (
            <p role="status" className="text-sm text-muted-foreground">
              Sending your reply…
            </p>
          )}
          {item.needsReconnect && item.status === 'ready' && (
            <Alert>
              <AlertDescription>Gmail is disconnected. Reconnect it to send this reply.</AlertDescription>
            </Alert>
          )}
          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          <div className="flex flex-wrap gap-1.5">
            {item.status === 'ready' &&
              (item.needsReconnect ? (
                <Button
                  size="sm"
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
              ) : (
                <Button size="sm" disabled={busy !== null || !reply.trim()} onClick={() => void run('approve')}>
                  {busy === 'approve' ? 'Sending…' : 'Approve and send'}
                </Button>
              ))}
            <Button
              size="sm"
              variant="outline"
              nativeButton={false}
              render={<a href={item.threadUrl} target="_blank" rel="noreferrer" />}
            >
              Open in Gmail
            </Button>
            {item.status !== 'sending' && (
              <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void run('dismiss')}>
                {busy === 'dismiss' ? 'Dismissing…' : 'Dismiss'}
              </Button>
            )}
          </div>
        </div>
      )}
    </li>
  );
}
