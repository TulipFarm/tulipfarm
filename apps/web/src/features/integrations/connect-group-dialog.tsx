import { useId, useRef, useState } from 'react';
import { googleAppScopes, type GoogleApp } from '@tulipfarm/google-workspace/public-contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@tulipfarm/sprout/dialog';
import { Label } from '@tulipfarm/sprout/label';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { AppIcon } from './app-icon';
import { integrations, type Integration } from './catalog';
import { connector, startGoogleApps } from './connect';
import type { Status } from './status';

export function isGroupedConnect(app: Integration) {
  return app.provider === 'google' || app.provider === 'atlassian';
}

function groupMembers(app: Integration) {
  const members = integrations.filter(item => item.provider === app.provider);
  return [app, ...members.filter(item => item.id !== app.id)];
}

export function ConnectGroupDialog({
  app,
  workspaceId,
  label,
  status,
  onClose,
  onStarted,
}: {
  app: Integration;
  workspaceId: string;
  label: 'Connect' | 'Reconnect' | 'Grant access';
  status?: Status | null | undefined;
  onClose: () => void;
  onStarted?: () => Promise<void> | void;
}) {
  const idPrefix = useId();
  const isGoogle = app.provider === 'google';
  const members = groupMembers(app);
  const grantedScopes = status?.kind === 'off' ? status.granted : undefined;
  const alreadyConnected = (item: Integration) =>
    isGoogle &&
    label !== 'Reconnect' &&
    !!grantedScopes &&
    !!item.googleApp &&
    googleAppScopes[item.googleApp].every(scope => grantedScopes.includes(scope));

  const [selected, setSelected] = useState<string[]>(() =>
    members.filter(item => !alreadyConnected(item)).map(item => item.id),
  );
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const lock = useRef(false);

  const selectedGoogleApps: GoogleApp[] = isGoogle
    ? members.flatMap(item =>
        !alreadyConnected(item) && selected.includes(item.id) && item.googleApp ? [item.googleApp] : [],
      )
    : [];

  const verb = label === 'Reconnect' ? 'Reconnect' : 'Connect';
  const title = isGoogle ? `${verb} Google apps` : `${verb} Atlassian apps`;
  const description = isGoogle
    ? 'Select the Google apps you want to connect in one sign-in. You can add more later.'
    : 'Jira and Confluence share one Atlassian account connection. Signing in once connects both.';

  const submitLabel = isGoogle
    ? `${verb} ${selectedGoogleApps.length} ${selectedGoogleApps.length === 1 ? 'app' : 'apps'}`
    : `${verb} Jira & Confluence`;

  const toggle = (id: string, checked: boolean) => {
    setSelected(current => (checked ? [...new Set([...current, id])] : current.filter(item => item !== id)));
  };

  const submit = async () => {
    if (lock.current) return;
    if (isGoogle && selectedGoogleApps.length === 0) return;
    const run = isGoogle ? null : connector(app, workspaceId);
    if (!isGoogle && !run) return;
    lock.current = true;
    setBusy(true);
    setFailed(false);
    try {
      if (isGoogle) {
        await startGoogleApps(workspaceId, selectedGoogleApps);
      } else if (run) {
        await run();
      }
      await onStarted?.();
    } catch {
      setFailed(true);
      setBusy(false);
      lock.current = false;
    }
  };

  return (
    <Dialog open onOpenChange={open => !open && !busy && onClose()}>
      <DialogContent size="form" placement="top" data-steady-width="">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="space-y-4">
            {failed && (
              <Alert variant="destructive">
                <AlertDescription>Couldn’t start sign-in. Try again.</AlertDescription>
              </Alert>
            )}
            <ul
              aria-label={isGoogle ? 'Google apps to connect' : 'Atlassian apps to connect'}
              className="divide-y divide-border rounded-xl border border-border"
            >
              {members.map(item => {
                const connected = alreadyConnected(item);
                const interactive = isGoogle && !connected && !busy;
                const checked = !isGoogle || connected || selected.includes(item.id);
                const checkboxId = `${idPrefix}-${item.id}`;
                return (
                  <li key={item.id}>
                    <div className="flex items-center gap-3 px-3.5 py-3">
                      <Checkbox
                        id={checkboxId}
                        checked={checked}
                        disabled={!interactive}
                        onCheckedChange={value => toggle(item.id, value)}
                      />
                      <AppIcon brand={item.brand} size="md" />
                      <div className="min-w-0 flex-1">
                        <Label htmlFor={checkboxId}>{item.name}</Label>
                        <p className="truncate text-xs text-muted-foreground">{item.blurb}</p>
                      </div>
                      {connected && <Badge variant="success">Connected</Badge>}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={busy || (isGoogle && selectedGoogleApps.length === 0)}
            aria-busy={busy}
            onClick={() => void submit()}
          >
            {busy && <Spinner aria-hidden="true" />}
            {submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
