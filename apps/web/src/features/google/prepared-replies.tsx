import { useState } from 'react';
import type { ReplyNotice, ReplySettingsView } from '@tulipfarm/google-workspace/replies-contracts';
import type { ProactivityMode } from '@tulipfarm/workspace-storage/proactivity-contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { Switch } from '@tulipfarm/sprout/switch';
import { useAssistantName } from '@/features/chat/bud-context';
import { useIntegrationChanges, useReplySettings } from '@/features/integrations/queries';
import { googleApi, googleError, GoogleRequestError } from '@/lib/google-workspace';
import { browserTimeZone } from '@/lib/time-zone';
import { GoogleReadFeedback } from './read';

const modes: { value: ProactivityMode; label: string; description: string }[] = [
  { value: 'draft', label: 'Draft & ask first', description: 'Shows each reply as soon as it is ready.' },
  { value: 'daily', label: 'Batch daily', description: 'Shows new replies together at 9:00 each morning.' },
  {
    value: 'blockers',
    label: 'Blockers only',
    description: 'Shows a reply only when a customer is blocked or has waited more than 2 days.',
  },
];

const notices: Record<ReplyNotice, string> = {
  'model-configuration': 'Replies are paused because no AI model is set up. Add one in workspace settings.',
  'model-disabled': 'Replies are paused because the workspace’s AI model is turned off.',
  'credits-exhausted': 'Replies are paused because the workspace has run out of credits.',
  'gmail-unavailable': 'Gmail could not be checked last time. It will be tried again.',
  'preparation-failed': 'The last reply could not be prepared. It will be tried again.',
};

function saveError(error: unknown) {
  if (
    error instanceof GoogleRequestError &&
    ['integration-required', 'reconnect-required', 'insufficient-scope'].includes(error.code)
  )
    return 'Reconnect Gmail with permission to read and send email, then turn this on.';
  return googleError(error);
}

export function PreparedRepliesSettings({ workspaceId, connected }: { workspaceId: string; connected: boolean }) {
  const read = useReplySettings(workspaceId);
  if (read.data?.state === 'unavailable') return null;
  return (
    <section aria-label="Prepared replies" className="space-y-3">
      {!read.data && (
        <GoogleReadFeedback busy={read.busy} error={read.error} hasData={false} title="prepared replies" />
      )}
      {!read.data && read.error && (
        <Button variant="outline" disabled={read.busy} onClick={() => void read.refresh()}>
          Retry prepared replies
        </Button>
      )}
      {read.data && (
        <ReplyControls workspaceId={workspaceId} settings={read.data} connected={connected} refresh={read.refresh} />
      )}
    </section>
  );
}

function ReplyControls({
  workspaceId,
  settings,
  connected,
  refresh,
}: {
  workspaceId: string;
  settings: ReplySettingsView;
  connected: boolean;
  refresh: () => Promise<unknown>;
}) {
  const assistantName = useAssistantName();
  const changes = useIntegrationChanges();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(run: () => Promise<ReplySettingsView>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await run();
      await changes.preparedReplies(workspaceId);
    } catch (caught) {
      setError(saveError(caught));
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  const problem =
    settings.state === 'reconnect-required'
      ? 'Reconnect Gmail to keep getting prepared replies.'
      : settings.state === 'account-changed'
        ? 'Your connected Gmail account changed. Turn this off and on again to use the new account.'
        : settings.notice && notices[settings.notice];
  return (
    <>
      <SettingsGroup title="Prepared replies">
        <SettingsRow
          label="Prepare replies to customers"
          description={
            <>
              {assistantName} checks {settings.account ?? 'your Gmail'} for customer emails you have not answered and
              puts a reply for each in your Inbox. Nothing is sent until you approve it. Uses workspace credits.
              {!connected && !settings.enabled && ' Connect Gmail to turn this on.'}
            </>
          }
        >
          <Switch
            aria-label="Prepare replies to customers"
            checked={settings.enabled}
            disabled={busy || (!connected && !settings.enabled)}
            onCheckedChange={enabled =>
              void save(() =>
                googleApi.saveReplySettings(workspaceId, {
                  enabled,
                  revision: settings.revision,
                  timeZone: browserTimeZone(),
                }),
              )
            }
          />
        </SettingsRow>
        {settings.enabled && (
          <SettingsRow label="When to show replies" description="Applies only to you.">
            <Select
              value={settings.proactivity.mode}
              disabled={busy}
              items={modes}
              onValueChange={mode => {
                if (mode === null || mode === settings.proactivity.mode) return;
                void save(() => googleApi.setProactivity(workspaceId, { mode, timeZone: browserTimeZone() }));
              }}
            >
              <SelectTrigger aria-label="When to show replies">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end" alignItemWithTrigger={false}>
                {modes.map(({ value, label, description }) => (
                  <SelectItem key={value} value={value} label={label}>
                    <span className="grid gap-0.5 py-1">
                      <span className="font-medium">{label}</span>
                      <span className="text-sm text-muted-foreground">{description}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsRow>
        )}
      </SettingsGroup>
      {problem && (
        <Alert>
          <AlertDescription>{problem}</AlertDescription>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </>
  );
}
