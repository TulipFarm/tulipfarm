import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type { FollowUpView } from '@tulipfarm/agents/follow-up-contracts';
import { consumeLocalMessage } from '@/features/chat/conversation-api';
import { BellIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import {
  browserNotificationPermission,
  currentBrowserEndpoint,
  enableBrowserPush,
  isCurrentBrowserSubscribed,
  isWebPushSupported,
  readInboxPushPreferences,
  updateInboxPushPreferences,
  type InboxPushPreferences,
} from './web-push';

const dismissTtlMs = 7 * 24 * 60 * 60 * 1000;
const dismissedKey = (workspaceId: string) => `tulipfarm:inbox-push-prompt-dismissed:${workspaceId}`;

function isDismissed(workspaceId: string): boolean {
  try {
    const raw = window.localStorage.getItem(dismissedKey(workspaceId));
    if (!raw) return false;
    const until = Number(raw);
    return Number.isFinite(until) && until > Date.now();
  } catch {
    return false;
  }
}

export function InboxPushPrompt({
  workspaceId,
  reminder,
  messageId,
}: {
  workspaceId: string;
  reminder?: FollowUpView;
  messageId?: string;
}) {
  const [waiting, setWaiting] = useState(false);
  const live = useRef(false);
  const [preferences, setPreferences] = useState<InboxPushPreferences | null>(null);
  const [browserEndpoint, setBrowserEndpoint] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(() => !reminder && isDismissed(workspaceId));
  const [enabling, setEnabling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [permission, setPermission] = useState(() => browserNotificationPermission());

  useEffect(() => {
    setDismissed(!reminder && isDismissed(workspaceId));
  }, [workspaceId, reminder]);

  useEffect(() => {
    if (dismissed || !isWebPushSupported()) return;
    const controller = new AbortController();
    Promise.all([readInboxPushPreferences(workspaceId, controller.signal), currentBrowserEndpoint()])
      .then(([loaded, endpoint]) => {
        setPreferences(loaded);
        setBrowserEndpoint(endpoint);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [workspaceId, dismissed]);

  const browserSubscribed = Boolean(
    permission === 'granted' && preferences && isCurrentBrowserSubscribed(preferences, browserEndpoint),
  );

  const handleEnable = async () => {
    if (!preferences?.vapidPublicKey || enabling) return;
    setEnabling(true);
    setError(null);
    try {
      let next = preferences;
      if (!browserSubscribed) {
        const result = await enableBrowserPush(workspaceId, preferences.vapidPublicKey);
        setPermission(result.permission);
        if (!result.preferences) return;
        next = result.preferences;
      }
      if (reminder && !next.kinds.reminder)
        next = await updateInboxPushPreferences(workspaceId, { ...next.kinds, reminder: true });
      if (live.current && reminder?.browserReminder && reminder.status === 'fired') {
        const registration = await navigator.serviceWorker.ready;
        await registration.showNotification('Reminder', {
          body: reminder.browserReminder,
          tag: `reminder-${reminder.id}`,
          data: { url: window.location.pathname },
        });
        live.current = false;
      }
      setPreferences(next);
      setBrowserEndpoint(await currentBrowserEndpoint());
    } catch {
      setError('Could not enable browser notifications. Try again.');
    } finally {
      setEnabling(false);
    }
  };
  const resume = useEffectEvent(() => void handleEnable());
  useEffect(() => {
    if (!waiting) return;
    const controller = new AbortController();
    const { signal } = controller;
    const check = () => {
      if (signal.aborted) return;
      const current = browserNotificationPermission();
      setPermission(current);
      if (current !== 'granted') return;
      controller.abort();
      setWaiting(false);
      resume();
    };
    window.addEventListener('focus', check, { signal });
    navigator.permissions
      ?.query({ name: 'notifications' })
      .then(status => {
        status.addEventListener('change', check, { signal });
        check();
      })
      .catch(() => {});
    check();
    return () => controller.abort();
  }, [waiting, permission]);

  const [requestPending, setRequestPending] = useState(false);
  const requestForNewReminder = useEffectEvent(() => {
    if (
      !messageId ||
      !reminder?.browserReminder ||
      !preferences?.configured ||
      !preferences.vapidPublicKey ||
      !consumeLocalMessage(messageId)
    )
      return;
    if (browserSubscribed && preferences.kinds.reminder) return;
    live.current = true;
    if (!preferences.kinds.reminder) return;
    if (permission === 'granted') {
      void handleEnable();
      return;
    }
    setWaiting(true);
    if (permission === 'default') {
      setRequestPending(true);
      const refresh = () => {
        setRequestPending(false);
        setPermission(browserNotificationPermission());
      };
      void Notification.requestPermission().then(refresh, refresh);
    }
  });
  useEffect(() => {
    if (preferences) requestForNewReminder();
  }, [preferences, messageId]);

  if (reminder && permission === 'denied')
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Your browser blocked notifications. Open site settings and allow notifications for TulipFarm.
      </p>
    );
  if (reminder && requestPending && permission === 'default')
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Choose Allow in your browser’s notification prompt. If you don’t see it, check the address bar.
      </p>
    );
  if (reminder && (permission === 'unsupported' || preferences?.configured === false))
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Browser notifications are unavailable. You’ll still get reminders in your Inbox.
      </p>
    );

  if (
    dismissed ||
    !preferences?.configured ||
    !preferences.vapidPublicKey ||
    (browserSubscribed && (!reminder || preferences.kinds.reminder)) ||
    permission === 'denied' ||
    permission === 'unsupported'
  ) {
    return null;
  }

  const handleDismiss = () => {
    setDismissed(true);
    if (reminder) return;
    try {
      window.localStorage.setItem(dismissedKey(workspaceId), String(Date.now() + dismissTtlMs));
    } catch {}
  };

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2.5">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          <BellIcon size="sm" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">
            {reminder ? 'Get reminders in this browser' : 'Turn on browser notifications'}
          </p>
          <p className="text-xs text-muted-foreground">
            {reminder
              ? 'Get a desktop alert when a reminder reaches your Inbox.'
              : 'Get desktop alerts when Inbox items arrive, even when TulipFarm isn’t open.'}
          </p>
        </div>
      </div>
      <div className="flex items-center justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={enabling} onClick={handleDismiss}>
          Not now
        </Button>
        <Button size="sm" variant="outline" disabled={enabling} onClick={() => void handleEnable()}>
          {enabling
            ? 'Turning on…'
            : !reminder
              ? 'Turn on'
              : browserSubscribed
                ? 'Turn on reminders'
                : 'Turn on browser notifications'}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
