import { useId, useRef, useState, type ReactNode } from 'react';
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, CopyIcon } from '@tulipfarm/icons';
import { editListed, useOptimisticUpdate } from '@/lib/query';
import { Button } from '@tulipfarm/sprout/button';
import { Input } from '@tulipfarm/sprout/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { ToggleGroup, ToggleGroupItem } from '@tulipfarm/sprout/toggle-group';
import { TableRequestError } from '@/features/tables/request-state';
import { GrantsEditor, type People } from '@/components/sharing';
import { ConfirmDeleteDialog, DialogForm, FormDialog, GrantsSharingDialog } from '@/features/secrets/resource-dialogs';
import { secretErrorMessage } from '@/features/secrets/api';
import {
  MAX_DESTINATIONS,
  destinationInput,
  destinationLabel,
  kindLabels,
  placementError,
  placementPhrase,
  suggestVariableName,
  valueError,
  type Placement,
  type SecretGrant,
  type SecretKind,
  type SecretSummary,
  type SecretValue,
} from '@/features/secrets/contracts';
import {
  DestinationsEditor,
  ExpiryPicker,
  Labelled,
  PlacementEditor,
  SecretValueInput,
  VariableNameInput,
  describedBy,
  emptyValue,
  expiryAt,
  expiryError,
  formatDate,
  variableNameError,
  type ExpiryChoice,
} from '@/features/secrets/fields';
import {
  secretsKeys,
  useSecretHistory,
  useSecretReveals,
  useSecretsApi,
  useSecretsChanges,
} from '@/features/secrets/queries';
import { useAutoReview } from '@/features/settings/use-auto-review';

export type SecretAction =
  | { kind: 'add' }
  | {
      kind: 'details' | 'rename' | 'replace' | 'take' | 'destinations' | 'sharing' | 'expiry' | 'save' | 'delete';
      secret: SecretSummary;
    };

type SecretEdit = (secret: Record<string, unknown>) => Record<string, unknown> | null;

function useChange(close: () => void) {
  const changes = useSecretsChanges();
  const optimistic = useOptimisticUpdate();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return {
    sending,
    error,
    clear: () => setError(null),
    run: async (
      change: () => Promise<unknown>,
      handled?: (failure: unknown) => boolean,
      succeeded?: () => void,
      shown?: { id: string; edit: SecretEdit },
    ) => {
      if (sending) return;
      setSending(true);
      setError(null);
      const undo = shown ? await optimistic([secretsKeys.list], data => editListed(data, shown.id, shown.edit)) : null;
      try {
        await change();
        succeeded?.();
        await changes.changed();
        close();
      } catch (failure) {
        undo?.();
        if (!handled?.(failure)) setError(secretErrorMessage(failure));
        if (undo || (failure instanceof TableRequestError && failure.code === 'secret-conflict'))
          await changes.changed();
      } finally {
        setSending(false);
      }
    },
  };
}

function destinationsError(list: string[]) {
  const filled = list.map(item => item.trim()).filter(Boolean);
  if (!filled.length) return "Add the website or API it's for.";
  if (filled.length > MAX_DESTINATIONS) return `Add up to ${MAX_DESTINATIONS}.`;
  if (filled.some(item => /^http:\/\//i.test(item))) return 'Use https addresses.';
  if (filled.some(item => /\s/.test(item))) return 'Remove the spaces.';
  return null;
}

const keyKinds = ['api-key', 'token', 'password', 'header'] as const satisfies readonly SecretKind[];

function hasValue(value: SecretValue) {
  return 'value' in value ? !!value.value : !!(value.username || value.password);
}

type Saving = 'key' | 'login';

function isVariableNameTaken(failure: unknown) {
  return failure instanceof TableRequestError && failure.code === 'secret-variable-name-taken';
}

export function AddSecretDialog({
  workspaceId,
  people,
  close,
}: {
  workspaceId: string;
  people: People;
  close: () => void;
}) {
  const api = useSecretsApi(workspaceId);
  const change = useChange(close);
  const id = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const requestId = useRef(crypto.randomUUID());
  const frozenExpiry = useRef<{ requestId: string; at: string | null } | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState<Saving>('key');
  const [keyKind, setKeyKind] = useState<(typeof keyKinds)[number]>('api-key');
  const [name, setName] = useState('');
  const [value, setValue] = useState<SecretValue>(emptyValue('api-key'));
  const [destinations, setDestinations] = useState(['']);
  const [grants, setGrants] = useState<SecretGrant[]>([]);
  const [advanced, setAdvanced] = useState(false);
  const [placement, setPlacement] = useState<Placement>({ kind: 'bearer' });
  const [expiry, setExpiry] = useState<ExpiryChoice>({ preset: 'none', custom: '' });
  const [variableName, setVariableName] = useState<string | null>(null);
  const [takenName, setTakenName] = useState<string | null>(null);
  const variableInput = useRef<HTMLInputElement>(null);
  const kind: SecretKind = saving === 'login' ? 'username-password' : keyKind;
  const suggestedName = suggestVariableName(name, kind);
  const edited =
    <T,>(set: (value: T) => void) =>
    (next: T) => {
      requestId.current = crypto.randomUUID();
      change.clear();
      set(next);
    };
  const errors = {
    name: name.trim() ? null : 'Give it a name.',
    value: valueError(value),
    destinations: destinationsError(destinations),
    placement: placementError(kind, placement),
    expiry: expiryError(expiry),
    variableName:
      variableName === null
        ? null
        : variableName.trim().toUpperCase() === takenName
          ? `You already have a credential called ${takenName}.`
          : variableNameError(variableName),
  };
  const shown = (error: string | null) => (attempted ? (error ?? undefined) : undefined);
  return (
    <FormDialog
      title="Add key or password"
      description="Agents can use it for you. Nobody can read the value back."
      close={close}
      dirty={hasValue(value) || !!name || grants.length > 0}
      initialFocus={nameInput}
    >
      <DialogForm
        submitLabel="Add credential"
        sendingLabel="Adding…"
        sending={change.sending}
        error={change.error}
        close={close}
        onSubmit={() => {
          setAttempted(true);
          if (errors.placement || errors.expiry || errors.variableName) setAdvanced(true);
          if (Object.values(errors).some(Boolean)) return;
          if (frozenExpiry.current?.requestId !== requestId.current)
            frozenExpiry.current = { requestId: requestId.current, at: expiryAt(expiry) };
          const expiresAt = frozenExpiry.current.at;
          void change.run(
            () =>
              api.create({
                requestId: requestId.current,
                name: name.trim(),
                kind,
                value,
                placement,
                destinations: destinations.filter(item => item.trim()).map(destinationInput),
                expiresAt,
                grants,
                ...(variableName === null ? {} : { variableName: variableName.trim().toUpperCase() }),
              }),
            failure => {
              if (!isVariableNameTaken(failure)) return false;
              setTakenName((variableName ?? suggestedName).trim().toUpperCase());
              setVariableName(variableName ?? suggestedName);
              setAdvanced(true);
              requestAnimationFrame(() => variableInput.current?.focus());
              return true;
            },
            () => setValue(emptyValue(kind)),
          );
        }}
      >
        <div className="space-y-1.5">
          <p id={`${id}-saving`} className="text-sm font-medium">
            What are you saving?
          </p>
          <ToggleGroup
            aria-labelledby={`${id}-saving`}
            variant="outline"
            spacing={0}
            value={[saving]}
            disabled={change.sending}
            onValueChange={next => {
              const choice = next[0];
              if (choice !== 'key' && choice !== 'login') return;
              edited(setSaving)(choice);
              setValue(emptyValue(choice === 'login' ? 'username-password' : keyKind));
              setPlacement(choice === 'login' ? { kind: 'basic' } : { kind: 'bearer' });
            }}
          >
            <ToggleGroupItem value="key">Key or token</ToggleGroupItem>
            <ToggleGroupItem value="login">Username and password</ToggleGroupItem>
          </ToggleGroup>
        </div>
        <Labelled id={`${id}-name`} label="Name" error={shown(errors.name)}>
          <Input
            ref={nameInput}
            id={`${id}-name`}
            value={name}
            maxLength={80}
            autoComplete="off"
            placeholder="e.g. Stripe"
            aria-invalid={!!shown(errors.name)}
            aria-describedby={describedBy(`${id}-name`, null, shown(errors.name))}
            disabled={change.sending}
            onChange={event => edited(setName)(event.target.value)}
          />
        </Labelled>
        <SecretValueInput
          kind={kind}
          label="Key or token"
          value={value}
          error={shown(errors.value)}
          disabled={change.sending}
          onChange={edited(setValue)}
        />
        <DestinationsEditor
          value={destinations}
          error={shown(errors.destinations)}
          disabled={change.sending}
          onChange={edited(setDestinations)}
        />
        <div className="space-y-1.5">
          <p className="text-sm font-medium">Who can use it</p>
          <GrantsEditor
            workspaceId={workspaceId}
            value={grants}
            owner={people.you}
            people={people}
            disabled={change.sending}
            onChange={edited(setGrants)}
          />
        </div>
        <div>
          <div>
            <Button
              variant="link"
              size="sm"
              aria-expanded={advanced}
              aria-controls={`${id}-advanced`}
              onClick={() => setAdvanced(!advanced)}
            >
              Advanced
              {advanced ? (
                <ChevronUpIcon size="md" aria-hidden="true" />
              ) : (
                <ChevronDownIcon size="md" aria-hidden="true" />
              )}
            </Button>
          </div>
          {advanced && (
            <div id={`${id}-advanced`} className="mt-2 space-y-3 rounded-lg bg-muted p-3">
              {saving === 'key' && (
                <div className="sm:w-1/2">
                  <Labelled id={`${id}-kind`} label="Type">
                    <Select
                      value={keyKind}
                      disabled={change.sending}
                      onValueChange={next => {
                        if (next) edited(setKeyKind)(next);
                      }}
                    >
                      <SelectTrigger id={`${id}-kind`} width="full">
                        <SelectValue>{kindLabels[keyKind]}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {keyKinds.map(option => (
                          <SelectItem key={option} value={option}>
                            {kindLabels[option]}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Labelled>
                </div>
              )}
              <PlacementEditor
                kind={kind}
                value={placement}
                error={shown(errors.placement)}
                disabled={change.sending}
                onChange={edited(setPlacement)}
              />
              <VariableNameInput
                inputRef={variableInput}
                value={variableName ?? suggestedName}
                suggestion={suggestedName}
                error={variableName === null ? null : attempted || takenName ? errors.variableName : null}
                disabled={change.sending}
                onChange={edited(setVariableName)}
                onReset={() => {
                  change.clear();
                  setVariableName(null);
                }}
              />
              <ExpiryPicker
                allowNone
                value={expiry}
                error={shown(errors.expiry)}
                disabled={change.sending}
                onChange={edited(setExpiry)}
              />
            </div>
          )}
        </div>
      </DialogForm>
    </FormDialog>
  );
}

export function SecretDialog({
  workspaceId,
  action,
  people,
  close,
}: {
  workspaceId: string;
  action: Exclude<SecretAction, { kind: 'add' }>;
  people: People;
  close: () => void;
}) {
  const { secret } = action;
  switch (action.kind) {
    case 'details':
      return <DetailsDialog workspaceId={workspaceId} secret={secret} people={people} close={close} />;
    case 'rename':
      return <RenameDialog workspaceId={workspaceId} secret={secret} close={close} />;
    case 'replace':
    case 'take':
      return <ValueDialog workspaceId={workspaceId} secret={secret} take={action.kind === 'take'} close={close} />;
    case 'destinations':
      return <DestinationsDialog workspaceId={workspaceId} secret={secret} close={close} />;
    case 'sharing':
      return <SharingDialog workspaceId={workspaceId} secret={secret} people={people} close={close} />;
    case 'expiry':
    case 'save':
      return <ExpiryDialog workspaceId={workspaceId} secret={secret} save={action.kind === 'save'} close={close} />;
    case 'delete':
      return <DeleteDialog workspaceId={workspaceId} secret={secret} close={close} />;
  }
}

function RenameDialog({
  workspaceId,
  secret,
  close,
}: {
  workspaceId: string;
  secret: SecretSummary;
  close: () => void;
}) {
  const api = useSecretsApi(workspaceId);
  const change = useChange(close);
  const id = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const variableInput = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(secret.name);
  const [variableName, setVariableName] = useState(secret.variableName);
  const [takenName, setTakenName] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const nextVariableName = variableName.trim().toUpperCase();
  const errors = {
    name: name.trim() ? null : 'Give it a name.',
    variableName:
      nextVariableName === takenName
        ? `You already have a credential called ${takenName}.`
        : variableNameError(variableName),
  };
  const changes = {
    ...(name.trim() === secret.name ? {} : { name: name.trim() }),
    ...(nextVariableName === secret.variableName ? {} : { variableName: nextVariableName }),
  };
  return (
    <FormDialog
      title={`Rename ${secret.name}`}
      description="Agents and tools use the new names right away."
      close={close}
      dirty={Object.keys(changes).length > 0}
      initialFocus={nameInput}
    >
      <DialogForm
        submitLabel="Save"
        sendingLabel="Saving…"
        sending={change.sending}
        error={change.error}
        close={close}
        onSubmit={() => {
          setAttempted(true);
          if (Object.values(errors).some(Boolean)) return;
          if (Object.keys(changes).length === 0) return close();
          void change.run(
            () => api.rename(secret.id, changes),
            failure => {
              if (!isVariableNameTaken(failure)) return false;
              setTakenName(nextVariableName);
              variableInput.current?.focus();
              return true;
            },
            undefined,
            { id: secret.id, edit: item => ({ ...item, ...changes }) },
          );
        }}
      >
        <Labelled id={`${id}-name`} label="Name" error={attempted ? errors.name : null}>
          <Input
            ref={nameInput}
            id={`${id}-name`}
            value={name}
            aria-invalid={attempted && !!errors.name}
            aria-describedby={describedBy(`${id}-name`, null, attempted && errors.name)}
            disabled={change.sending}
            onChange={event => {
              change.clear();
              setName(event.target.value);
            }}
          />
        </Labelled>
        <VariableNameInput
          inputRef={variableInput}
          value={variableName}
          suggestion={secret.variableName}
          error={attempted || takenName ? errors.variableName : null}
          disabled={change.sending}
          onChange={next => {
            change.clear();
            setVariableName(next);
          }}
          onReset={() => {
            change.clear();
            setVariableName(secret.variableName);
          }}
        />
      </DialogForm>
    </FormDialog>
  );
}

function ValueDialog({
  workspaceId,
  secret,
  take,
  close,
}: {
  workspaceId: string;
  secret: SecretSummary;
  take: boolean;
  close: () => void;
}) {
  const api = useSecretsApi(workspaceId);
  const change = useChange(close);
  const [value, setValue] = useState<SecretValue>(emptyValue(secret.kind));
  const [attempted, setAttempted] = useState(false);
  const error = valueError(value);
  return (
    <FormDialog
      title={take ? `Take ownership of ${secret.name}` : `Replace ${secret.name}`}
      description={
        take
          ? 'Its owner left. Enter a new value to become the owner. Everything else stays the same.'
          : 'The old value stops working right away. Everything else stays the same.'
      }
      close={close}
      dirty={hasValue(value)}
    >
      <DialogForm
        submitLabel={take ? 'Take ownership' : 'Replace value'}
        sendingLabel="Saving…"
        sending={change.sending}
        error={change.error}
        close={close}
        onSubmit={() => {
          setAttempted(true);
          if (error) return;
          void change.run(
            () =>
              take
                ? api.takeOwnership(secret.id, secret.version, value)
                : api.replace(secret.id, secret.version, value),
            undefined,
            () => setValue(emptyValue(secret.kind)),
          );
        }}
      >
        <SecretValueInput
          kind={secret.kind}
          label="New key or token"
          value={value}
          error={attempted ? (error ?? undefined) : undefined}
          disabled={change.sending}
          onChange={next => {
            change.clear();
            setValue(next);
          }}
        />
      </DialogForm>
    </FormDialog>
  );
}

function DestinationsDialog({
  workspaceId,
  secret,
  close,
}: {
  workspaceId: string;
  secret: SecretSummary;
  close: () => void;
}) {
  const api = useSecretsApi(workspaceId);
  const change = useChange(close);
  const [list, setList] = useState(secret.destinations.map(destination => destination.value));
  const [attempted, setAttempted] = useState(false);
  const error = destinationsError(list);
  return (
    <FormDialog
      title={`Where ${secret.name} is used`}
      description="It's only sent to these websites or APIs. Changes take effect right away."
      close={close}
    >
      <DialogForm
        submitLabel="Save"
        sendingLabel="Saving…"
        sending={change.sending}
        error={change.error}
        close={close}
        onSubmit={() => {
          setAttempted(true);
          if (error) return;
          void change.run(() =>
            api.destinations(secret.id, secret.policyVersion, list.filter(item => item.trim()).map(destinationInput)),
          );
        }}
      >
        <DestinationsEditor
          value={list}
          error={attempted ? error : null}
          disabled={change.sending}
          onChange={next => {
            change.clear();
            setList(next);
          }}
        />
      </DialogForm>
    </FormDialog>
  );
}

function SharingDialog({
  workspaceId,
  secret,
  people,
  close,
}: {
  workspaceId: string;
  secret: SecretSummary;
  people: People;
  close: () => void;
}) {
  const api = useSecretsApi(workspaceId);
  const change = useChange(close);
  return (
    <GrantsSharingDialog
      workspaceId={workspaceId}
      name={secret.name}
      initialGrants={secret.grants}
      owner={secret.ownerMembershipId}
      people={people}
      sending={change.sending}
      error={change.error}
      onClearError={change.clear}
      onSave={grants => void change.run(() => api.grants(secret.id, secret.policyVersion, grants))}
      close={close}
    />
  );
}

function ExpiryDialog({
  workspaceId,
  secret,
  save,
  close,
}: {
  workspaceId: string;
  secret: SecretSummary;
  save: boolean;
  close: () => void;
}) {
  const api = useSecretsApi(workspaceId);
  const change = useChange(close);
  const [name, setName] = useState(secret.name);
  const [expiry, setExpiry] = useState<ExpiryChoice>({
    preset: save || !secret.expiresAt ? 'none' : 'keep',
    custom: '',
  });
  const [attempted, setAttempted] = useState(false);
  const error = expiryError(expiry);
  const temporary = secret.lifetime === 'conversation' && !save;
  const id = useId();
  const nameError = attempted && !name.trim() ? 'Give it a name.' : null;
  return (
    <FormDialog
      title={save ? `Save ${secret.name}` : `When to delete ${secret.name}`}
      description={
        save
          ? "Keep it after this chat to reuse and share it. You don't need to enter it again."
          : "Once it's deleted, agents can't use it."
      }
      close={close}
    >
      <DialogForm
        submitLabel={save ? 'Save credential' : 'Save'}
        sendingLabel="Saving…"
        sending={change.sending}
        error={change.error}
        close={close}
        onSubmit={() => {
          setAttempted(true);
          if (error || !name.trim()) return;
          const expiresAt = expiryAt(expiry, secret.expiresAt);
          void change.run(() =>
            save
              ? api.save(secret.id, secret.policyVersion, { name: name.trim(), expiresAt })
              : api.expiry(secret.id, secret.policyVersion, expiresAt),
          );
        }}
      >
        {save && (
          <Labelled id={`${id}-name`} label="Name" error={nameError}>
            <Input
              id={`${id}-name`}
              value={name}
              maxLength={80}
              autoComplete="off"
              aria-invalid={!!nameError}
              aria-describedby={describedBy(`${id}-name`, null, nameError)}
              disabled={change.sending}
              onChange={event => setName(event.target.value)}
            />
          </Labelled>
        )}
        <ExpiryPicker
          allowNone={!temporary}
          current={secret.expiresAt}
          value={expiry}
          error={attempted ? error : null}
          helper={temporary ? 'A one-time chat credential is always deleted at some point.' : undefined}
          disabled={change.sending}
          onChange={next => {
            change.clear();
            setExpiry(next);
          }}
        />
      </DialogForm>
    </FormDialog>
  );
}

function DeleteDialog({
  workspaceId,
  secret,
  close,
}: {
  workspaceId: string;
  secret: SecretSummary;
  close: () => void;
}) {
  const api = useSecretsApi(workspaceId);
  const change = useChange(close);
  const { auto } = useAutoReview(workspaceId);
  return (
    <ConfirmDeleteDialog
      auto={auto}
      title={`Delete ${secret.name}?`}
      description="Agents stop using it at once, and anything that relies on it will fail. This cannot be undone."
      cancelLabel="Keep credential"
      confirmLabel="Delete credential"
      sending={change.sending}
      error={change.error}
      onConfirm={() =>
        void change.run(() => api.remove(secret.id, secret.version), undefined, undefined, {
          id: secret.id,
          edit: () => null,
        })
      }
      close={close}
    />
  );
}

const operations: Record<string, string> = {
  created: 'Added',
  replaced: 'Value replaced',
  'destinations-changed': 'Websites changed',
  'grants-changed': 'Sharing changed',
  'expiry-changed': 'Delete time changed',
  saved: 'Saved for reuse',
  'ownership-taken': 'Ownership taken',
  used: 'Used',
  deleted: 'Deleted',
  'reveal-granted': 'Value shared with a package',
  'reveal-revoked': 'Value no longer shared with a package',
};

function CopyableName({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="flex items-center gap-1">
      <span className="min-w-0 break-all font-mono">{value}</span>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={copied ? 'Copied' : `Copy ${value}`}
        title={copied ? 'Copied' : 'Copy'}
        onClick={() =>
          void navigator.clipboard.writeText(value).then(
            () => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            },
            () => undefined,
          )
        }
      >
        {copied ? <CheckIcon size="sm" aria-hidden="true" /> : <CopyIcon size="sm" aria-hidden="true" />}
      </Button>
    </span>
  );
}

function DetailsDialog({
  workspaceId,
  secret,
  people,
  close,
}: {
  workspaceId: string;
  secret: SecretSummary;
  people: People;
  close: () => void;
}) {
  const rows: [string, ReactNode][] = [
    ['Variable name', <CopyableName key="variable" value={secret.variableName} />],
    ['Type', kindLabels[secret.kind]],
    [
      "How it's sent",
      `Sent ${placementPhrase(secret.placement)}${secret.placementSource === 'agent' ? ', as the agent asked' : ''}`,
    ],
    [
      'Used with',
      <ul key="destinations" className="space-y-0.5">
        {secret.destinations.map(destination => (
          <li key={destination.value} className="break-all font-mono">
            {destinationLabel(destination)}
          </li>
        ))}
      </ul>,
    ],
    ['Owner', people.name(secret.ownerMembershipId)],
    ['Kept for', secret.lifetime === 'saved' ? 'Until deleted' : 'One chat or task'],
    ['Added', formatDate(secret.createdAt)],
    ['Last replaced', secret.replacedAt ? formatDate(secret.replacedAt) : 'Never'],
    ['Auto-delete', secret.expiresAt ? formatDate(secret.expiresAt) : 'Never'],
    ['Last used', secret.lastUsedAt ? formatDate(secret.lastUsedAt) : 'Not yet'],
  ];
  return (
    <FormDialog title={secret.name} description="The value is never shown." close={close}>
      <div className="space-y-6">
        <dl className="grid grid-cols-3 gap-x-4 gap-y-2 text-sm">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="col-span-2 min-w-0 break-words">{value}</dd>
            </div>
          ))}
        </dl>
        {secret.ownerMembershipId === people.you && <Reveals workspaceId={workspaceId} secretId={secret.id} />}
        {secret.canManage && <History workspaceId={workspaceId} secretId={secret.id} people={people} />}
      </div>
    </FormDialog>
  );
}

function Reveals({ workspaceId, secretId }: { workspaceId: string; secretId: string }) {
  const api = useSecretsApi(workspaceId);
  const read = useSecretReveals(workspaceId, secretId);
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  if (read.state.kind !== 'ready' || read.state.data.length === 0) return null;
  return (
    <section aria-labelledby="secret-reveals" className="space-y-2">
      <h3 id="secret-reveals" className="text-sm font-medium">
        Packages that can read the value
      </h3>
      <p className="text-sm text-muted-foreground">
        These hosted MCP packages get the value itself, not only requests that send it.
      </p>
      <ul className="space-y-2">
        {read.state.data.map(reveal => (
          <li key={reveal.serverIdentity} className="flex items-center justify-between gap-2 text-sm">
            <span className="min-w-0 break-all font-mono text-xs">
              Package {reveal.serverIdentity.slice(0, 12)} · {formatDate(reveal.grantedAt)}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={pending !== null}
              onClick={() => {
                setPending(reveal.serverIdentity);
                setFailed(false);
                void api
                  .setReveal(secretId, { serverIdentity: reveal.serverIdentity, revealed: false })
                  .then(() => read.refresh())
                  .catch(() => setFailed(true))
                  .finally(() => setPending(null));
              }}
            >
              {pending === reveal.serverIdentity ? 'Stopping…' : 'Stop sharing'}
            </Button>
          </li>
        ))}
      </ul>
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          Could not stop sharing the value. Try again.
        </p>
      )}
    </section>
  );
}

function History({ workspaceId, secretId, people }: { workspaceId: string; secretId: string; people: People }) {
  const read = useSecretHistory(workspaceId, secretId);
  return (
    <section aria-labelledby="secret-history" className="space-y-2">
      <h3 id="secret-history" className="text-sm font-medium">
        History
      </h3>
      {read.state.kind === 'loading' ? (
        <Skeleton />
      ) : read.state.kind !== 'ready' ? (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">Could not load the history.</p>
          <Button variant="outline" size="sm" onClick={() => void read.refresh()}>
            Try again
          </Button>
        </div>
      ) : read.state.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing yet.</p>
      ) : (
        <ul className="space-y-2">
          {read.state.data.map((event, index) => (
            <li key={`${event.createdAt}:${index}`} className="text-sm">
              <span className="font-medium">{operations[event.operation] ?? 'Changed'}</span>
              {event.actorMembershipId && (
                <span className="text-muted-foreground"> by {people.name(event.actorMembershipId)}</span>
              )}
              <span className="text-muted-foreground"> · {formatDate(event.createdAt)}</span>
              {event.operation === 'used' && typeof event.details.url === 'string' && (
                <span className="block break-all font-mono text-xs text-muted-foreground">
                  {typeof event.details.tool === 'string' ? `${event.details.tool} · ` : ''}
                  {event.details.url}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
