import { useEffect, useState } from 'react';
import { BellIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import {
  browserNotificationPermission,
  currentBrowserEndpoint,
  enableBrowserPush,
  isCurrentBrowserSubscribed,
  isWebPushSupported,
  readInboxPushPreferences,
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

export function InboxPushPrompt({ workspaceId, openCount }: { workspaceId: string; openCount: number }) {
  const [preferences, setPreferences] = useState<InboxPushPreferences | null>(null);
  const [browserEndpoint, setBrowserEndpoint] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(() => isDismissed(workspaceId));
  const [enabling, setEnabling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [permission, setPermission] = useState(() => browserNotificationPermission());

  useEffect(() => {
    setDismissed(isDismissed(workspaceId));
  }, [workspaceId]);

  useEffect(() => {
    if (!openCount || dismissed || !isWebPushSupported() || permission === 'denied' || permission === 'unsupported')
      return;
    const controller = new AbortController();
    Promise.all([readInboxPushPreferences(workspaceId, controller.signal), currentBrowserEndpoint()])
      .then(([loaded, endpoint]) => {
        setPreferences(loaded);
        setBrowserEndpoint(endpoint);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [workspaceId, openCount, dismissed, permission]);

  const browserSubscribed = Boolean(preferences && isCurrentBrowserSubscribed(preferences, browserEndpoint));

  if (
    !openCount ||
    dismissed ||
    !preferences?.configured ||
    !preferences.vapidPublicKey ||
    browserSubscribed ||
    permission === 'denied' ||
    permission === 'unsupported'
  ) {
    return null;
  }

  const handleEnable = async () => {
    if (!preferences.vapidPublicKey) return;
    setEnabling(true);
    setError(null);
    try {
      const result = await enableBrowserPush(workspaceId, preferences.vapidPublicKey);
      setPermission(result.permission);
      if (result.preferences) {
        setPreferences(result.preferences);
        setBrowserEndpoint(await currentBrowserEndpoint());
      }
    } catch {
      setError('Could not enable browser notifications. Try again.');
    } finally {
      setEnabling(false);
    }
  };

  const handleDismiss = () => {
    setDismissed(true);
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
          <p className="text-sm font-medium text-foreground">Turn on browser notifications</p>
          <p className="text-xs text-muted-foreground">
            Get desktop alerts when Inbox items arrive, even when TulipFarm isn’t open.
          </p>
        </div>
      </div>
      <div className="flex items-center justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={enabling} onClick={handleDismiss}>
          Not now
        </Button>
        <Button size="sm" variant="outline" disabled={enabling} onClick={() => void handleEnable()}>
          {enabling ? 'Turning on…' : 'Turn on'}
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
