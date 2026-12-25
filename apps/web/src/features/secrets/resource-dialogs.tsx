import { useState, type ReactNode, type RefObject } from 'react';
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
import { Button } from '@tulipfarm/sprout/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@tulipfarm/sprout/dialog';
import { UnsavedChanges } from '@/features/tables/feedback';
import type { SecretGrant } from './contracts';
import { GrantsEditor, type People } from './grants-editor';
import { useAutoConfirm } from '@/features/settings/use-auto-review';

export function FormDialog({
  title,
  description,
  close,
  dirty,
  locked,
  initialFocus,
  children,
}: {
  title: string;
  description?: string | undefined;
  close: () => void;
  dirty?: boolean | undefined;
  locked?: boolean | undefined;
  initialFocus?: RefObject<HTMLInputElement | null> | undefined;
  children: ReactNode;
}) {
  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open && !locked) close();
      }}
    >
      <DialogContent size="form" initialFocus={initialFocus}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {dirty !== undefined && <UnsavedChanges dirty={dirty} />}
        <div className="min-h-0 overflow-y-auto">{children}</div>
      </DialogContent>
    </Dialog>
  );
}

export function DialogForm({
  submitLabel,
  sendingLabel = 'Saving…',
  sending,
  error,
  close,
  onSubmit,
  destructive,
  children,
}: {
  submitLabel: string;
  sendingLabel?: string | undefined;
  sending: boolean;
  error: string | null;
  close: () => void;
  onSubmit: () => void;
  destructive?: boolean | undefined;
  children: ReactNode;
}) {
  return (
    <form
      className="space-y-4"
      noValidate
      onSubmit={event => {
        event.preventDefault();
        onSubmit();
      }}
    >
      {children}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" disabled={sending} onClick={close}>
          Cancel
        </Button>
        <Button type="submit" variant={destructive ? 'destructive' : 'default'} disabled={sending} aria-busy={sending}>
          {sending ? sendingLabel : submitLabel}
        </Button>
      </div>
    </form>
  );
}

export function GrantsSharingDialog({
  workspaceId,
  name,
  initialGrants,
  owner,
  people,
  description,
  roles,
  sending,
  error,
  locked,
  onClearError,
  onSave,
  close,
}: {
  workspaceId: string;
  name: string;
  initialGrants: SecretGrant[];
  owner: string;
  people: People;
  description?: string | undefined;
  roles?: { use: { label: string; hint: string }; manage: { label: string; hint: string } } | undefined;
  sending: boolean;
  error: string | null;
  locked?: boolean | undefined;
  onClearError: () => void;
  onSave: (grants: SecretGrant[]) => void;
  close: () => void;
}) {
  const [grants, setGrants] = useState<SecretGrant[]>(initialGrants);
  return (
    <FormDialog title={`Who can use ${name}`} close={close} locked={locked}>
      <DialogForm submitLabel="Save" sending={sending} error={error} close={close} onSubmit={() => onSave(grants)}>
        <GrantsEditor
          workspaceId={workspaceId}
          value={grants}
          owner={owner}
          people={people}
          disabled={sending}
          description={description}
          roles={roles}
          onChange={next => {
            onClearError();
            setGrants(next);
          }}
        />
      </DialogForm>
    </FormDialog>
  );
}

export function ConfirmDeleteDialog({
  auto,
  title,
  description,
  cancelLabel,
  confirmLabel,
  sending,
  error,
  onConfirm,
  close,
}: {
  auto: boolean;
  title: string;
  description: string;
  cancelLabel: string;
  confirmLabel: string;
  sending: boolean;
  error: string | null;
  onConfirm: () => void;
  close: () => void;
}) {
  const open = useAutoConfirm(auto, onConfirm, error !== null);
  return (
    <AlertDialog
      open={open}
      onOpenChange={open => {
        if (!open && !sending) close();
      }}
    >
      <AlertDialogContent>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={sending}>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={sending} aria-busy={sending} onClick={onConfirm}>
            {sending ? 'Deleting…' : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
