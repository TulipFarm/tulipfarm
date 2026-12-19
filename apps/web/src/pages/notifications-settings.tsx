import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { z } from 'zod';
import { ChatIcon, InboxIcon, LockIcon, MonitorIcon } from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { Switch } from '@tulipfarm/sprout/switch';
import {
  browserNotificationPermission,
  currentBrowserEndpoint,
  disableBrowserPush,
  enableBrowserPush,
  inboxKindsSchema,
  inboxPushKinds,
  isCurrentBrowserSubscribed,
  isWebPushSupported,
  readInboxPushPreferences,
  updateInboxPushPreferences,
  type BrowserPushPermission,
  type InboxPushPreferences,
} from '@/features/inbox/web-push';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson } from '@/lib/http';
import { workspaceRoute } from '@/router';

const slackPreferencesSchema = z.object({
  connected: z.boolean(),
  kinds: inboxKindsSchema,
});
type SlackPreferences = z.infer<typeof slackPreferencesSchema>;
type KindMap = SlackPreferences['kinds'];

const defaultKinds: KindMap = {
  assigned: true,
  waiting: true,
  finished: true,
  failed: true,
  mention: true,
  reminder: true,
};

function countEnabled(kinds: KindMap): number {
  return inboxPushKinds.filter(({ kind }) => kinds[kind]).length;
}

function allKindsSet(on: boolean): KindMap {
  return {
    assigned: on,
    waiting: on,
    finished: on,
    failed: on,
    mention: on,
    reminder: on,
  };
}

async function readSlackPreferences(workspaceId: string, signal: AbortSignal): Promise<SlackPreferences> {
  const response = await jsonResponse(`${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox/slack`, {
    method: 'GET',
    signal,
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('inbox-slack-load-failed');
  return slackPreferencesSchema.parse(await readJson(response));
}

async function updateSlackPreferences(workspaceId: string, kinds: KindMap): Promise<SlackPreferences> {
  const response = await jsonResponse(`${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox/slack`, {
    method: 'PUT',
    signal: AbortSignal.timeout(30_000),
    cache: 'no-store',
    body: { kinds },
  });
  if (!response.ok) throw new Error('inbox-slack-save-failed');
  return slackPreferencesSchema.parse(await readJson(response));
}

export function NotificationsSettingsPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  const workspaceId = workspace.id;
  const [push, setPush] = useState<InboxPushPreferences | null>(null);
  const [slack, setSlack] = useState<SlackPreferences | null>(null);
  const [browserEndpoint, setBrowserEndpoint] = useState<string | null>(null);
  const [permission, setPermission] = useState<BrowserPushPermission>(() => browserNotificationPermission());
  const [savingPush, setSavingPush] = useState(false);
  const [savingSlack, setSavingSlack] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    Promise.all([
      readInboxPushPreferences(workspaceId, controller.signal),
      readSlackPreferences(workspaceId, controller.signal).catch(() => null),
      currentBrowserEndpoint(),
    ])
      .then(([loadedPush, loadedSlack, endpoint]) => {
        setPush(loadedPush);
        setSlack(loadedSlack);
        setBrowserEndpoint(endpoint);
        setPermission(browserNotificationPermission());
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('Couldn’t load your notification settings. Refresh to try again.');
      });
    return () => controller.abort();
  }, [workspaceId]);

  const supported = isWebPushSupported();
  const canSubscribe = Boolean(push?.configured && push.vapidPublicKey && supported);
  const browserSubscribed = Boolean(push && isCurrentBrowserSubscribed(push, browserEndpoint));
  const otherDeviceCount = push ? Math.max(0, push.subscriptionCount - (browserSubscribed ? 1 : 0)) : 0;
  const browserActive = browserSubscribed || Boolean(push?.subscribed);
  const slackConnected = Boolean(slack?.connected);
  const pushKinds = push?.kinds ?? defaultKinds;
  const slackKinds = slack?.kinds ?? defaultKinds;
  const browserEnabledCount = countEnabled(pushKinds);
  const slackEnabledCount = countEnabled(slackKinds);

  const handleEnableBrowser = () => {
    if (!push?.vapidPublicKey) return;
    setSavingPush(true);
    setError(null);
    enableBrowserPush(workspaceId, push.vapidPublicKey)
      .then(async result => {
        setPermission(result.permission);
        if (result.preferences) {
          setPush(result.preferences);
          setBrowserEndpoint(await currentBrowserEndpoint());
        }
      })
      .catch(() => setError('Couldn’t enable browser notifications on this device. Try again.'))
      .finally(() => setSavingPush(false));
  };

  const handleDisableBrowser = () => {
    setSavingPush(true);
    setError(null);
    disableBrowserPush(workspaceId)
      .then(updated => {
        if (updated) setPush(updated);
      })
      .catch(() => setError('Couldn’t turn off browser notifications. Try again.'))
      .finally(() => setSavingPush(false));
  };

  const savePushKinds = (next: KindMap) => {
    if (!push) return;
    const previous = push;
    setPush({ ...push, kinds: next });
    setSavingPush(true);
    setError(null);
    updateInboxPushPreferences(workspaceId, next)
      .then(setPush)
      .catch(() => {
        setPush(previous);
        setError('Couldn’t save browser notification preference. Try again.');
      })
      .finally(() => setSavingPush(false));
  };

  const saveSlackKinds = (next: KindMap) => {
    if (!slack) return;
    const previous = slack;
    setSlack({ ...slack, kinds: next });
    setSavingSlack(true);
    setError(null);
    updateSlackPreferences(workspaceId, next)
      .then(setSlack)
      .catch(() => {
        setSlack(previous);
        setError('Couldn’t save Slack notification preference. Try again.');
      })
      .finally(() => setSavingSlack(false));
  };

  const browserSubtitle = !push
    ? 'Checking browser status…'
    : !push.configured
      ? 'Not configured on this server.'
      : !supported
        ? 'Not supported in this browser.'
        : permission === 'denied'
          ? 'Blocked in browser site settings. Allow notifications and reload.'
          : browserSubscribed
            ? otherDeviceCount > 0
              ? `Active on this browser and ${otherDeviceCount} other ${otherDeviceCount === 1 ? 'device' : 'devices'}.`
              : 'Active on this browser even when TulipFarm isn’t open.'
            : otherDeviceCount > 0
              ? `Active on ${otherDeviceCount} other ${otherDeviceCount === 1 ? 'device' : 'devices'}. Turn on to also get alerts on this browser.`
              : 'Desktop pop-up alerts even when TulipFarm isn’t open.';

  return (
    <PageContent>
      <PageHeader titleId="notifications-heading" focusable title="Notifications" />
      <div className="space-y-8 pb-20 pt-2">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <p aria-hidden="true" className="text-xl font-semibold tracking-tight text-foreground">
              Notifications
            </p>
            <Badge variant="secondary">
              <LockIcon size="xs" aria-hidden="true" />
              Private to you · {workspace.name}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            Choose where TulipFarm reaches you for Inbox activity in {workspace.name}. Other workspace members cannot
            see these settings.
          </p>
        </div>

        <section aria-labelledby="delivery-channels-heading" className="space-y-3">
          <div className="space-y-0.5">
            <h2 id="delivery-channels-heading" className="text-sm font-medium text-foreground">
              Delivery channels
            </h2>
            <p className="text-xs text-muted-foreground">
              Connect the channels you want to receive alerts on, then pick which events trigger each one below.
            </p>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <div className="flex items-start justify-between gap-4 rounded-xl border border-border bg-card p-4">
              <div className="flex min-w-0 items-start gap-3">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-foreground">
                  <MonitorIcon size="sm" aria-hidden="true" />
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium text-foreground">Browser</p>
                    {browserSubscribed ? (
                      <Badge variant="secondary">Active</Badge>
                    ) : otherDeviceCount > 0 ? (
                      <Badge variant="secondary">
                        Active on {otherDeviceCount} other {otherDeviceCount === 1 ? 'device' : 'devices'}
                      </Badge>
                    ) : permission === 'denied' ? (
                      <Badge variant="outline">Blocked</Badge>
                    ) : !canSubscribe && push ? (
                      <Badge variant="outline">Unavailable</Badge>
                    ) : (
                      <Badge variant="outline">Off</Badge>
                    )}
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">{browserSubtitle}</p>
                </div>
              </div>
              {canSubscribe && permission !== 'denied' && (
                <div className="shrink-0">
                  {browserSubscribed ? (
                    <Button size="sm" variant="outline" disabled={savingPush} onClick={handleDisableBrowser}>
                      Turn off
                    </Button>
                  ) : (
                    <Button size="sm" disabled={savingPush} onClick={handleEnableBrowser}>
                      Turn on
                    </Button>
                  )}
                </div>
              )}
            </div>

            <div className="flex items-start justify-between gap-4 rounded-xl border border-border bg-card p-4">
              <div className="flex min-w-0 items-start gap-3">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-foreground">
                  <ChatIcon size="sm" aria-hidden="true" />
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium text-foreground">Slack</p>
                    {slackConnected ? (
                      <Badge variant="secondary">Direct messages</Badge>
                    ) : (
                      <Badge variant="outline">Not connected</Badge>
                    )}
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {slackConnected
                      ? 'Inbox alerts are delivered to your linked Slack account as direct messages.'
                      : 'Connect Slack in Integrations to receive Inbox alerts as direct messages.'}
                  </p>
                </div>
              </div>
              {!slackConnected && (
                <div className="shrink-0">
                  <Button
                    size="sm"
                    variant="outline"
                    nativeButton={false}
                    render={<Link to="/$workspaceSlug/integrations" params={{ workspaceSlug: workspace.slug }} />}
                  >
                    Connect
                  </Button>
                </div>
              )}
            </div>
          </div>
        </section>

        <section aria-labelledby="notification-rules-heading" className="space-y-3">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <div className="space-y-0.5">
              <h2 id="notification-rules-heading" className="text-sm font-medium text-foreground">
                Notification rules
              </h2>
              <p className="text-xs text-muted-foreground">
                Choose which Inbox events trigger alerts on each active channel.
              </p>
            </div>
            <Badge variant="secondary">
              <InboxIcon size="xs" aria-hidden="true" />
              In-app Inbox always on
            </Badge>
          </div>

          <div className="overflow-x-auto rounded-xl border border-border bg-card">
            <div className="min-w-max">
              <div className="flex items-center gap-3 border-b border-border bg-muted/30 px-4 py-3">
                <div className="min-w-56 flex-1">
                  <span className="text-xs font-medium text-muted-foreground">Event</span>
                </div>
                <div className="flex w-28 shrink-0 flex-col items-center gap-1">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <MonitorIcon size="xs" aria-hidden="true" />
                    <span>Browser</span>
                  </div>
                  {browserActive ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={savingPush}
                      onClick={() => savePushKinds(allKindsSet(browserEnabledCount < inboxPushKinds.length))}
                    >
                      {browserEnabledCount === inboxPushKinds.length ? 'Mute all' : 'Enable all'}
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">Off</span>
                  )}
                </div>
                {slackConnected && (
                  <div className="flex w-28 shrink-0 flex-col items-center gap-1">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <ChatIcon size="xs" aria-hidden="true" />
                      <span>Slack</span>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={savingSlack}
                      onClick={() => saveSlackKinds(allKindsSet(slackEnabledCount < inboxPushKinds.length))}
                    >
                      {slackEnabledCount === inboxPushKinds.length ? 'Mute all' : 'Enable all'}
                    </Button>
                  </div>
                )}
              </div>

              <div className="divide-y divide-border/60">
                {inboxPushKinds.map(({ kind, label, description }) => (
                  <div key={kind} className="flex items-center gap-3 px-4 py-3.5 transition-colors hover:bg-muted/20">
                    <div className="min-w-56 flex-1 pr-3">
                      <p className="text-sm font-medium text-foreground">{label}</p>
                      <p className="text-xs text-muted-foreground">{description}</p>
                    </div>
                    <div className="flex w-28 shrink-0 justify-center">
                      <Switch
                        size="sm"
                        aria-label={`Browser notification for ${label}`}
                        checked={browserActive && pushKinds[kind]}
                        disabled={!browserActive || savingPush}
                        onCheckedChange={checked => savePushKinds({ ...pushKinds, [kind]: checked === true })}
                      />
                    </div>
                    {slackConnected && (
                      <div className="flex w-28 shrink-0 justify-center">
                        <Switch
                          size="sm"
                          aria-label={`Slack notification for ${label}`}
                          checked={slackKinds[kind]}
                          disabled={savingSlack}
                          onCheckedChange={checked => saveSlackKinds({ ...slackKinds, [kind]: checked === true })}
                        />
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {!browserActive && (
                <div className="border-t border-border/70 bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground">
                  Turn on Browser notifications above to enable the Browser column.
                </div>
              )}
            </div>
          </div>
        </section>

        {push?.recentDeliveries && (
          <section aria-labelledby="browser-deliveries-heading" className="space-y-3">
            <h2 id="browser-deliveries-heading" className="text-sm font-medium text-foreground">
              Recent browser notifications
            </h2>
            <p className="text-xs text-muted-foreground">
              Counts are across your devices. Accepted means the push provider accepted the notification, not that it
              appeared on your screen.
            </p>
            {push.recentDeliveries.length === 0 ? (
              <p className="text-xs text-muted-foreground">No recent browser notifications.</p>
            ) : (
              <ul className="divide-y divide-border rounded-xl border border-border bg-card text-xs">
                {push.recentDeliveries.map(({ kind, updatedAt, ...counts }, index) => (
                  <li key={`${kind}-${updatedAt}-${index}`} className="flex flex-wrap justify-between gap-2 px-4 py-3">
                    <span>
                      {inboxPushKinds.find(item => item.kind === kind)?.label}{' '}
                      <time dateTime={updatedAt} className="text-muted-foreground">
                        {new Date(updatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                      </time>
                    </span>
                    <span>
                      {Object.entries(counts)
                        .filter(([, count]) => count > 0)
                        .map(([status, count]) => `${count} ${status === 'retry' ? 'retrying' : status}`)
                        .join(' · ')}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    </PageContent>
  );
}
