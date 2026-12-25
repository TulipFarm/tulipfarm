import { useId, useState } from 'react';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@tulipfarm/sprout/alert-dialog';
import { Input } from '@tulipfarm/sprout/input';
import { type People } from '@/components/sharing';
import {
  browserLoginErrorMessage,
  useBrowserLoginChanges,
  useBrowserLoginsApi,
  type BrowserLoginSummary,
} from '@/features/browser/logins';
import { type SecretSummary } from '@/features/secrets/contracts';
import { describedBy, Labelled } from '@/features/secrets/fields';
import { ConfirmDeleteDialog, DialogForm, FormDialog, GrantsSharingDialog } from '@/features/secrets/resource-dialogs';
import { useAutoReview } from '@/features/settings/use-auto-review';

export type BulkConfirm =
  | { kind: 'logout'; sites: string[] }
  | { kind: 'delete'; secrets: SecretSummary[]; logins: BrowserLoginSummary[] };

function useBrowserLoginChange(close: () => void) {
  const changes = useBrowserLoginChanges();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return {
    sending,
    error,
    clear: () => setError(null),
    run: async (work: () => Promise<unknown>) => {
      if (sending) return;
      setSending(true);
      setError(null);
      try {
        await work();
        await changes.changed();
        close();
      } catch (failure) {
        setError(browserLoginErrorMessage(failure));
      } finally {
        setSending(false);
      }
    },
  };
}

export function RenameBrowserLoginDialog({
  workspaceId,
  login,
  close,
}: {
  workspaceId: string;
  login: BrowserLoginSummary;
  close: () => void;
}) {
  const api = useBrowserLoginsApi(workspaceId);
  const change = useBrowserLoginChange(close);
  const [name, setName] = useState(login.name);
  const [attempted, setAttempted] = useState(false);
  const id = useId();
  const nameError = attempted && !name.trim() ? 'Give it a name.' : null;
  return (
    <FormDialog title={`Rename ${login.name}`} description={`Browser session for ${login.site}.`} close={close}>
      <DialogForm
        submitLabel="Save"
        sendingLabel="Saving…"
        sending={change.sending}
        error={change.error}
        close={close}
        onSubmit={() => {
          setAttempted(true);
          if (!name.trim()) return;
          void change.run(() => api.rename(login.id, name.trim()));
        }}
      >
        <Labelled id={id} label="Name" error={nameError}>
          <Input
            id={id}
            value={name}
            maxLength={80}
            autoComplete="off"
            aria-invalid={!!nameError}
            aria-describedby={describedBy(id, null, nameError)}
            disabled={change.sending}
            onChange={event => {
              change.clear();
              setName(event.target.value);
            }}
          />
        </Labelled>
      </DialogForm>
    </FormDialog>
  );
}

export function ShareBrowserLoginDialog({
  workspaceId,
  login,
  people,
  close,
}: {
  workspaceId: string;
  login: BrowserLoginSummary;
  people: People;
  close: () => void;
}) {
  const api = useBrowserLoginsApi(workspaceId);
  const change = useBrowserLoginChange(close);
  return (
    <GrantsSharingDialog
      workspaceId={workspaceId}
      name={login.name}
      initialGrants={login.grants}
      owner={login.ownerMembershipId}
      people={people}
      sending={change.sending}
      error={change.error}
      onClearError={change.clear}
      onSave={grants => void change.run(() => api.share(login.id, grants))}
      close={close}
    />
  );
}

export function ShareProfileSiteDialog({
  workspaceId,
  site,
  people,
  close,
}: {
  workspaceId: string;
  site: string;
  people: People;
  close: () => void;
}) {
  const api = useBrowserLoginsApi(workspaceId);
  const change = useBrowserLoginChange(close);
  return (
    <GrantsSharingDialog
      workspaceId={workspaceId}
      name={`${site} login`}
      initialGrants={[]}
      owner={people.you}
      people={people}
      sending={change.sending}
      error={change.error}
      onClearError={change.clear}
      onSave={grants => void change.run(() => api.shareProfileSite({ name: `${site} login`, site, grants }))}
      close={close}
    />
  );
}

export function DeleteBrowserLoginDialog({
  workspaceId,
  login,
  close,
}: {
  workspaceId: string;
  login: BrowserLoginSummary;
  close: () => void;
}) {
  const api = useBrowserLoginsApi(workspaceId);
  const change = useBrowserLoginChange(close);
  const { auto } = useAutoReview(workspaceId);
  return (
    <ConfirmDeleteDialog
      auto={auto}
      title={`Delete ${login.name}?`}
      description="Agents stop using this browser session at once. This cannot be undone."
      cancelLabel="Keep session"
      confirmLabel="Delete session"
      sending={change.sending}
      error={change.error}
      onConfirm={() => void change.run(() => api.remove(login.id))}
      close={close}
    />
  );
}

export function BulkActionDialog({
  action,
  running,
  error,
  onConfirm,
  close,
}: {
  action: BulkConfirm;
  running: boolean;
  error: string | null;
  onConfirm: () => void;
  close: () => void;
}) {
  const count = action.kind === 'logout' ? action.sites.length : action.secrets.length + action.logins.length;
  const title =
    action.kind === 'logout'
      ? `Log out of ${count} browser ${count === 1 ? 'session' : 'sessions'}?`
      : `Delete ${count} ${count === 1 ? 'credential' : 'credentials'}?`;
  const description =
    action.kind === 'logout'
      ? 'This signs your personal browser out of the selected websites. Shared browser sessions stay available.'
      : 'Agents stop using the selected credentials at once. This cannot be undone.';
  const confirmLabel =
    action.kind === 'logout'
      ? running
        ? 'Logging out…'
        : `Log out (${count})`
      : running
        ? 'Deleting…'
        : `Delete (${count})`;
  return (
    <AlertDialog open onOpenChange={open => !open && !running && close()}>
      <AlertDialogContent>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={running}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={running}
            aria-busy={running}
            onClick={event => {
              event.preventDefault();
              onConfirm();
            }}
          >
            {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
