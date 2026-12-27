import { useState } from 'react';
import type { MessageNotice, MessageSettingsView } from '@tulipfarm/messages/contracts';
import type { ProactivityMode } from '@tulipfarm/workspace-storage/proactivity-contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { Switch } from '@tulipfarm/sprout/switch';
import { useAssistantName } from '@/features/chat/bud-context';
import { MeetingHoursRow } from '@/features/integrations/meeting-hours';
import { useIntegrationChanges, useMessageSettings } from '@/features/integrations/queries';
import { GoogleReadFeedback } from '@/features/google/read';
import { googleError, GoogleRequestError } from '@/lib/google-workspace';
import { messageApi } from '@/lib/messages';
import { browserTimeZone } from '@/lib/time-zone';

const modes: { value: ProactivityMode; label: string; description: string }[] = [
  { value: 'draft', label: 'Draft & ask first', description: 'Shows each message as soon as it is ready.' },
  { value: 'daily', label: 'Batch daily', description: 'Shows new messages together at 9:00 each morning.' },
  {
    value: 'blockers',
    label: 'Blockers only',
    description: 'Shows only messages that are urgent or have waited more than 2 days.',
  },
];

const notices: Record<MessageNotice, string> = {
  'model-configuration': 'Checks are paused because no AI model is set up. Add one in workspace settings.',
  'model-disabled': 'Checks are paused because the workspace’s AI model is turned off.',
  'credits-exhausted': 'Checks are paused because the workspace has run out of credits.',
  'app-unavailable': 'Gmail could not be checked last time. It will be tried again.',
  'check-failed': 'The last message could not be checked. It will be tried again.',
  'daily-limit': 'Today’s limit of 100 checked messages is reached. Checks continue tomorrow.',
  'draft-limit':
    'The limit for automatic replies is reached for now. New messages still appear, and you can ask for a draft on each one.',
};

function saveError(error: unknown) {
  if (
    error instanceof GoogleRequestError &&
    ['integration-required', 'reconnect-required', 'insufficient-scope'].includes(error.code)
  )
    return 'Reconnect Gmail with permission to read and send email, then turn this on.';
  return googleError(error);
}

export function MessageSettings({ workspaceId, connected }: { workspaceId: string; connected: boolean }) {
  const read = useMessageSettings(workspaceId);
  if (read.data?.state === 'unavailable') return null;
  return (
    <section aria-label="Messages" className="space-y-3">
      {!read.data && (
        <GoogleReadFeedback busy={read.busy} error={read.error} hasData={false} title="message settings" />
      )}
      {!read.data && read.error && (
        <Button variant="outline" disabled={read.busy} onClick={() => void read.refresh()}>
          Retry message settings
        </Button>
      )}
      {read.data && (
        <MessageControls workspaceId={workspaceId} settings={read.data} connected={connected} refresh={read.refresh} />
      )}
    </section>
  );
}

function MessageControls({
  workspaceId,
  settings,
  connected,
  refresh,
}: {
  workspaceId: string;
  settings: MessageSettingsView;
  connected: boolean;
  refresh: () => Promise<unknown>;
}) {
  const assistantName = useAssistantName();
  const changes = useIntegrationChanges();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(run: () => Promise<MessageSettingsView>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await run();
      await changes.messages(workspaceId);
    } catch (caught) {
      setError(saveError(caught));
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  const problem =
    settings.state === 'reconnect-required'
      ? 'Reconnect Gmail to keep checking messages.'
      : settings.state === 'account-changed'
        ? 'Your connected Gmail account changed. Turn this off and on again to use the new account.'
        : settings.state !== 'confirm' && settings.notice && notices[settings.notice];
  return (
    <>
      <SettingsGroup title="Messages">
        <SettingsRow
          label="Prepare replies and flag important messages"
          description={
            <>
              {assistantName} reads new messages in {settings.account ?? 'your Gmail'}, starting with the newest 50. It
              puts a draft reply in your Inbox when someone needs an answer, and flags bills, alerts and anything it is
              unsure about. Nothing is sent until you approve it. Uses workspace credits.
              {!connected && !settings.enabled && ' Connect Gmail to turn this on.'}
            </>
          }
        >
          <Switch
            aria-label="Prepare replies and flag important messages"
            checked={settings.enabled}
            disabled={busy || (!connected && !settings.enabled)}
            onCheckedChange={enabled =>
              void save(() =>
                messageApi.configure(workspaceId, 'gmail', {
                  enabled,
                  revision: settings.revision,
                  timeZone: browserTimeZone(),
                }),
              )
            }
          />
        </SettingsRow>
        {settings.enabled && (
          <SettingsRow label="When to show messages" description="Applies only to you.">
            <Select
              value={settings.proactivity.mode}
              disabled={busy}
              items={modes}
              onValueChange={mode => {
                if (mode === null || mode === settings.proactivity.mode) return;
                void save(() => messageApi.setProactivity(workspaceId, 'gmail', { mode, timeZone: browserTimeZone() }));
              }}
            >
              <SelectTrigger aria-label="When to show messages">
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
        {settings.enabled && settings.meetingHours && (
          <MeetingHoursRow
            hours={settings.meetingHours}
            disabled={busy}
            assistantName={assistantName}
            save={hours =>
              void save(() =>
                messageApi.setMeetingHours(workspaceId, 'gmail', { ...hours, timeZone: browserTimeZone() }),
              )
            }
          />
        )}
      </SettingsGroup>
      {settings.state === 'confirm' && (
        <Alert>
          <AlertDescription>
            <p>
              This used to prepare replies to customers only. It now checks every new message in your Gmail inbox.
              Checks are paused until you agree.
            </p>
            <Button
              size="sm"
              disabled={busy || !connected}
              onClick={() =>
                void save(() =>
                  messageApi.configure(workspaceId, 'gmail', {
                    enabled: true,
                    revision: settings.revision,
                    timeZone: browserTimeZone(),
                  }),
                )
              }
            >
              Check every message
            </Button>
          </AlertDescription>
        </Alert>
      )}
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
