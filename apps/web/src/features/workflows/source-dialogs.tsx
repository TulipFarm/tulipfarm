import { useRef, useState, type ReactNode } from 'react';
import type { z } from 'zod';
import type { providerIntegrationSchema } from '@tulipfarm/workflows/contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@tulipfarm/sprout/dialog';
import { CheckboxField, Field } from '@tulipfarm/sprout/field';
import { Input } from '@tulipfarm/sprout/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { workflowRequest, WorkflowRequestError } from './api';
import { providerIssues } from './provider-fields';
import { sourceApps, sourceFailure, type SourceApp } from './source-catalog';
import { SourceFields } from './source-fields';
import { WorkflowSharing } from './sharing';

export type WorkflowSource = z.infer<typeof providerIntegrationSchema>;
type Command = { path: string; method: 'POST' | 'PATCH'; body: unknown };

const sourceIds = Object.keys(sourceApps) as SourceApp[];
const tokenProblem = 'Paste the token exactly, up to 4096 characters, with no spaces or line breaks.';
const validToken = (token: string) => /^[\x21-\x7e]{1,4096}$/.test(token);

export function useSourceCommand(workspaceId: string, saved: () => Promise<void>) {
  const [state, setState] = useState<{ kind: 'idle' | 'sending' | 'unconfirmed' } | { kind: 'refused'; text: string }>({
    kind: 'idle',
  });
  const pending = useRef<Command | null>(null);
  const lock = useRef(false);
  async function send(command: Command) {
    if (lock.current) return;
    lock.current = true;
    pending.current = command;
    setState({ kind: 'sending' });
    try {
      await workflowRequest(
        `/workspaces/${workspaceId}/workflows/provider-integrations${command.path}`,
        command.method,
        command.body,
      );
      pending.current = null;
      await saved();
      setState({ kind: 'idle' });
    } catch (failure) {
      if (failure instanceof WorkflowRequestError && failure.status < 500) {
        pending.current = null;
        setState({ kind: 'refused', text: sourceFailure(failure) });
      } else setState({ kind: 'unconfirmed' });
    } finally {
      lock.current = false;
    }
  }
  return {
    state,
    send,
    update: (source: WorkflowSource, change: { enabled: boolean; token?: string }) =>
      send({
        path: `/${source.id}`,
        method: 'PATCH',
        body: { commandId: crypto.randomUUID(), expectedGeneration: source.generation, ...change },
      }),
    retry: () => (pending.current ? send(pending.current) : Promise.resolve()),
  };
}
type SourceCommand = ReturnType<typeof useSourceCommand>;

export function SourceCommandProblem({ command }: { command: SourceCommand }) {
  if (command.state.kind !== 'refused' && command.state.kind !== 'unconfirmed') return null;
  return (
    <Alert variant="destructive">
      <AlertDescription>
        {command.state.kind === 'refused'
          ? command.state.text
          : 'We couldn’t confirm this was saved. Try again to finish it; nothing will be added twice.'}
      </AlertDescription>
    </Alert>
  );
}

function SourceFormDialog({
  title,
  description,
  submit,
  command,
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  description: ReactNode;
  submit: string;
  command: SourceCommand;
  onSubmit: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const sending = command.state.kind === 'sending';
  const unconfirmed = command.state.kind === 'unconfirmed';
  return (
    <Dialog open onOpenChange={open => !open && !sending && onClose()}>
      <DialogContent size="form" placement="top" data-steady-width="">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className="space-y-5">
            <fieldset disabled={sending || unconfirmed} className="min-w-0 space-y-5">
              {children}
            </fieldset>
            <SourceCommandProblem command={command} />
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" disabled={sending} onClick={onClose}>
            {unconfirmed ? 'Close' : 'Cancel'}
          </Button>
          <Button
            disabled={sending}
            aria-busy={sending}
            onClick={() => (unconfirmed ? void command.retry() : onSubmit())}
          >
            {sending && <Spinner aria-hidden="true" />}
            {unconfirmed ? 'Try again' : submit}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function AddSourceDialog({
  workspaceId,
  changed,
  onClose,
}: {
  workspaceId: string;
  changed: () => Promise<void>;
  onClose: () => void;
}) {
  const [source, setSource] = useState(sourceApps.sheets.initial);
  const [name, setName] = useState('');
  const [token, setToken] = useState('');
  const [consent, setConsent] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const command = useSourceCommand(workspaceId, async () => {
    await changed();
    onClose();
  });
  const draft = { name, source, token, consent };
  const problems = providerIssues(draft);
  const issues = attempted ? problems : {};
  const app = sourceApps[source.provider];
  return (
    <SourceFormDialog
      title="Add a source"
      description="Pick what a workflow should watch. Only you can use it until you share it."
      submit="Connect"
      command={command}
      onClose={onClose}
      onSubmit={() => {
        setAttempted(true);
        if (!Object.keys(problems).length)
          void command.send({ path: '', method: 'POST', body: { id: crypto.randomUUID(), ...draft } });
      }}
    >
      <Field label="App" required>
        <Select
          value={source.provider}
          items={sourceIds.map(value => ({ value, label: sourceApps[value].name }))}
          onValueChange={value => {
            if (!value || value === source.provider) return;
            setSource(sourceApps[value].initial);
            setToken('');
            setConsent(false);
            setAttempted(false);
          }}
        >
          <SelectTrigger width="full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {sourceIds.map(value => (
              <SelectItem key={value} value={value}>
                {sourceApps[value].name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field label="Name" required helper="How you’ll recognize it in a trigger." error={issues.name}>
        <Input value={name} autoComplete="off" onChange={event => setName(event.target.value)} />
      </Field>
      <Field label="Access token" required helper={app.token} error={issues.token}>
        <Input
          type="password"
          autoComplete="off"
          value={token}
          onChange={event => setToken(event.target.value.trim())}
        />
      </Field>
      <SourceFields workspaceId={workspaceId} source={source} token={token} issues={issues} onChange={setSource} />
      <CheckboxField
        label="I’m allowed to connect this"
        helper="TulipFarm keeps checking it in the background, even when you’re away."
        checked={consent}
        onCheckedChange={setConsent}
        error={issues.consent}
      />
    </SourceFormDialog>
  );
}

export function ReplaceTokenDialog({
  workspaceId,
  source,
  changed,
  onClose,
}: {
  workspaceId: string;
  source: WorkflowSource;
  changed: () => Promise<void>;
  onClose: () => void;
}) {
  const [token, setToken] = useState('');
  const [attempted, setAttempted] = useState(false);
  const command = useSourceCommand(workspaceId, async () => {
    await changed();
    onClose();
  });
  return (
    <SourceFormDialog
      title={`Replace the token for ${source.name}`}
      description="Workflows that use this source keep working with the new token."
      submit="Replace token"
      command={command}
      onClose={onClose}
      onSubmit={() => {
        setAttempted(true);
        if (validToken(token)) void command.update(source, { enabled: source.enabled, token });
      }}
    >
      <Field
        label="Access token"
        required
        helper={sourceApps[source.source.provider].token}
        error={attempted && !validToken(token) ? tokenProblem : undefined}
      >
        <Input
          type="password"
          autoComplete="off"
          value={token}
          onChange={event => setToken(event.target.value.trim())}
        />
      </Field>
    </SourceFormDialog>
  );
}

export function ShareSourceDialog({
  workspaceId,
  source,
  changed,
  onClose,
}: {
  workspaceId: string;
  source: WorkflowSource;
  changed: () => Promise<void>;
  onClose: () => void;
}) {
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent size="form" placement="top" data-steady-width="">
        <DialogHeader>
          <DialogTitle>Share {source.name}</DialogTitle>
          <DialogDescription>
            People you add can start their workflows from this source. They never see the token.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <WorkflowSharing workspaceId={workspaceId} id={source.id} provider changed={changed} />
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
