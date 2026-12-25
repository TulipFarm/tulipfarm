import { useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@tulipfarm/sprout/combobox';
import { Input } from '@tulipfarm/sprout/input';
import { Label } from '@tulipfarm/sprout/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { AuditDenied, type AuditApi, type Confirmation, type Management } from './audit-api';

type SectionProps = {
  api: AuditApi;
  data: Management;
  busy: boolean;
  run: (work: () => Promise<void>, message: string) => Promise<void>;
};

export function AuditManagement({ api, deny }: { api: AuditApi; deny: () => void }) {
  const [data, setData] = useState<Management>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [notice, setNotice] = useState('');
  const request = useRef<AbortController | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    void api
      .manage(controller.signal)
      .then(result => {
        if (controller.signal.aborted) return;
        setData(result);
        setError(false);
      })
      .catch(cause => {
        if (controller.signal.aborted) return;
        if (cause instanceof AuditDenied) return deny();
        setData(undefined);
        setError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [api, revision, deny]);
  const refresh = () => setRevision(value => value + 1);
  async function run(work: () => Promise<void>, message: string) {
    if (busy) return;
    setBusy(true);
    setError(false);
    setNotice('');
    try {
      await work();
      if (request.current?.signal.aborted) return;
      setNotice(message);
      refresh();
    } catch (cause) {
      if (request.current?.signal.aborted) return;
      if (cause instanceof AuditDenied) return deny();
      setError(true);
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-col gap-6 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status">{busy ? 'Loading audit settings…' : notice}</p>
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => {
            setNotice('');
            refresh();
          }}
        >
          Refresh settings
        </Button>
      </div>
      {error && (
        <Alert>
          <AlertDescription>
            {data
              ? 'Could not confirm the change. Refresh settings before trying again.'
              : 'Could not load audit settings. Try refreshing.'}
          </AlertDescription>
        </Alert>
      )}
      {data && (
        <>
          <Access api={api} data={data} busy={busy} run={run} />
          <Retention key={data.retentionDays} api={api} data={data} busy={busy} run={run} />
          <Delivery api={api} data={data} busy={busy} run={run} />
        </>
      )}
    </div>
  );
}

function Access({ api, data, busy, run }: SectionProps) {
  const [member, setMember] = useState<string | null>(null);
  const names = new Map(data.members.map(person => [person.id, `${person.name} · ${person.email}`]));
  const eligible = data.members
    .filter(person => person.role !== 'admin' && !data.auditors.includes(person.id))
    .map(person => person.id);
  return (
    <SettingsGroup title="Auditor access">
      <SettingsRow
        label="Direct auditors"
        description="Auditors can view and download events. Only admins can change settings."
      >
        <div className="flex flex-wrap items-center gap-2">
          <Combobox<string>
            items={eligible}
            value={member}
            disabled={busy}
            itemToStringLabel={id => names.get(id) ?? id}
            onValueChange={setMember}
          >
            <ComboboxInput aria-label="Find a member" placeholder="Search by name or email" />
            <ComboboxContent>
              <ComboboxEmpty>No matching members</ComboboxEmpty>
              <ComboboxList>
                {(id: string) => (
                  <ComboboxItem key={id} value={id}>
                    {names.get(id)}
                  </ComboboxItem>
                )}
              </ComboboxList>
            </ComboboxContent>
          </Combobox>
          <Button
            disabled={busy || !member || !eligible.includes(member)}
            onClick={() =>
              run(async () => {
                await api.write(`/auditors/${member}`, 'PUT');
                setMember(null);
              }, 'Auditor access granted.')
            }
          >
            Grant access
          </Button>
        </div>
      </SettingsRow>
      {!data.auditors.length && <p className="text-sm text-muted-foreground">No direct auditors.</p>}
      {data.auditors.map(id => (
        <SettingsRow key={id} label={names.get(id) ?? id}>
          <Button
            variant="outline"
            disabled={busy}
            aria-label={`Revoke access for ${names.get(id) ?? id}`}
            onClick={() => run(() => api.write(`/auditors/${id}`, 'DELETE'), 'Auditor access revoked.')}
          >
            Revoke access
          </Button>
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

function Retention({ api, data, busy, run }: SectionProps) {
  const [days, setDays] = useState(String(data.retentionDays));
  const [pending, setPending] = useState<Confirmation | null>(null);
  const duration = Number(days);
  const save = (confirm?: Confirmation) =>
    run(
      async () => {
        setPending(await api.retention(duration, confirm));
      },
      duration < data.retentionDays ? '' : 'Retention updated.',
    );
  return (
    <SettingsGroup title="Retention">
      <SettingsRow
        label="Retention days"
        htmlFor="audit-days"
        description={`Currently ${data.retentionDays} days. Choose 1 to 3,650 days. Extending retention won’t restore expired events.`}
      >
        <div className="flex flex-wrap gap-2">
          <div className="w-28">
            <Input
              id="audit-days"
              type="number"
              min={1}
              max={3650}
              value={days}
              disabled={busy}
              onChange={event => {
                setDays(event.target.value);
                setPending(null);
              }}
            />
          </div>
          <Button
            disabled={
              busy ||
              !!pending ||
              duration === data.retentionDays ||
              !Number.isInteger(duration) ||
              duration < 1 ||
              duration > 3650
            }
            onClick={() => save()}
          >
            Save retention
          </Button>
        </div>
      </SettingsRow>
      {pending && (
        <div className="flex flex-col gap-3">
          <Alert>
            <AlertDescription>
              Shortening retention to {pending.days} days will permanently expire {pending.affected}{' '}
              {pending.affected === 1 ? 'event' : 'events'}. This cannot be undone.
            </AlertDescription>
          </Alert>
          <div className="flex gap-2">
            <Button variant="destructive" disabled={busy} onClick={() => save(pending)}>
              Confirm shortening
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setPending(null);
                setDays(String(data.retentionDays));
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </SettingsGroup>
  );
}

const status = { disabled: 'Disabled', scheduled: 'Scheduled', delivered: 'Delivered', retrying: 'Retrying' };
const fields = [
  ['endpoint', 'Endpoint', 'url', ''],
  ['region', 'Region', 'text', 'us-east-1'],
  ['bucket', 'Bucket', 'text', ''],
  ['prefix', 'Prefix', 'text', 'audit'],
  ['accessKeyId', 'Access key ID', 'password', ''],
  ['secretAccessKey', 'Secret access key', 'password', ''],
] as const;
function describe(destination: Management['secrets'][number]['destination']) {
  return `${destination.endpoint}/${destination.bucket}/${destination.prefix} · ${destination.region}`;
}

function Delivery({ api, data, busy, run }: SectionProps) {
  const { delivery, secrets } = data;
  const [adding, setAdding] = useState(false);
  const [choice, setChoice] = useState<string>();
  const [frequency, setFrequency] = useState<string>();
  const [history, setHistory] = useState(false);
  const cadence = frequency ?? delivery.cadence ?? 'hourly';
  const selected = secrets.find(item => item.secretId === (choice ?? delivery.secretId));
  const label = (item: Management['secrets'][number]) => `${describe(item.destination)} · ${item.secretId.slice(0, 8)}`;
  return (
    <SettingsGroup title="Scheduled JSONL delivery">
      <SettingsRow
        label={status[delivery.status]}
        description={
          delivery.destination ? describe(delivery.destination) : 'Send retained events to an S3-compatible bucket.'
        }
      >
        {delivery.secretId && (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await api.write('/delivery', 'DELETE');
                setChoice(undefined);
                setHistory(false);
                setFrequency(undefined);
              }, 'Delivery disabled.')
            }
          >
            Disable delivery
          </Button>
        )}
      </SettingsRow>
      {delivery.nextAt && (
        <p className="text-sm text-muted-foreground">
          {delivery.cadence === 'daily' ? 'Daily' : 'Hourly'} · Next attempt:{' '}
          {new Date(delivery.nextAt).toLocaleString()} · Last delivery:{' '}
          {delivery.lastSuccess ? new Date(delivery.lastSuccess).toLocaleString() : 'None yet'}
        </p>
      )}
      <SettingsRow
        label="Workspace signing secrets"
        description="Each secret works only for its destination. Delivery continues if the admin who added it leaves. Revoking the active secret disables delivery."
      >
        <Button variant="outline" disabled={busy || adding} onClick={() => setAdding(true)}>
          Add signing secret
        </Button>
      </SettingsRow>
      {adding && (
        <form
          autoComplete="off"
          className="flex flex-col gap-3"
          onSubmit={event => {
            event.preventDefault();
            const values = new FormData(event.currentTarget);
            event.currentTarget.reset();
            void run(async () => {
              setChoice(await api.createSigningSecret(values));
              setHistory(false);
              setAdding(false);
            }, 'Signing secret saved. Save delivery to start the schedule.');
          }}
        >
          <p className="text-sm text-muted-foreground">
            Use a public HTTPS origin without a path.{' '}
            {delivery.testEndpoint &&
              `For local testing only, ${delivery.testEndpoint} is also allowed. Use disposable credentials. The first local delivery runs on the next worker sweep. `}
            Allow conditional uploads and metadata checks. Credentials can’t be viewed after saving.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            {fields.map(([name, title, type, value]) => (
              <div key={name} className="flex flex-col gap-1">
                <Label htmlFor={`audit-${name}`}>{title}</Label>
                <Input
                  id={`audit-${name}`}
                  name={name}
                  type={type}
                  required
                  defaultValue={name === 'endpoint' && delivery.testEndpoint ? delivery.testEndpoint : value}
                  disabled={busy}
                  autoComplete={type === 'password' ? 'new-password' : 'off'}
                  placeholder={type === 'url' ? 'https://s3.us-east-1.amazonaws.com' : undefined}
                />
              </div>
            ))}
          </div>
          <div className="flex gap-2">
            <Button type="submit" disabled={busy}>
              Save signing secret
            </Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {secrets.map(item => (
        <SettingsRow
          key={item.secretId}
          label={<span className="wrap-anywhere">{label(item)}</span>}
          description={item.secretId === delivery.secretId ? 'Active destination' : 'Not active'}
        >
          <Button
            variant="outline"
            disabled={busy}
            aria-label={`Revoke signing secret ${item.secretId.slice(0, 8)}`}
            onClick={() =>
              run(async () => {
                await api.write(`/delivery-secrets/${item.secretId}`, 'DELETE');
                if (selected === item) {
                  setChoice(undefined);
                  setHistory(false);
                }
              }, 'Signing secret revoked.')
            }
          >
            Revoke signing secret
          </Button>
        </SettingsRow>
      ))}
      {!!secrets.length && (
        <>
          <SettingsRow label="Destination">
            <Select
              value={selected?.secretId ?? null}
              disabled={busy}
              onValueChange={value => {
                setChoice(value ?? undefined);
                setHistory(false);
              }}
            >
              <SelectTrigger aria-label="Destination">
                <SelectValue>{selected ? label(selected) : 'Choose a signing secret'}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {secrets.map(item => (
                  <SelectItem key={item.secretId} value={item.secretId}>
                    {label(item)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsRow>
          <SettingsRow label="Delivery frequency">
            <Select value={cadence} disabled={busy} onValueChange={value => setFrequency(value ?? undefined)}>
              <SelectTrigger aria-label="Delivery frequency">
                <SelectValue>{cadence === 'daily' ? 'Daily' : 'Hourly'}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="hourly">Hourly</SelectItem>
                <SelectItem value="daily">Daily</SelectItem>
              </SelectContent>
            </Select>
          </SettingsRow>
          <SettingsRow
            label="Include retained history"
            htmlFor="audit-history"
            description="New destinations receive only events recorded after activation unless you include earlier retained events."
          >
            <Checkbox id="audit-history" checked={history} disabled={busy} onCheckedChange={setHistory} />
          </SettingsRow>
          <Button
            disabled={!selected || busy}
            onClick={() =>
              run(async () => {
                await api.write('/delivery', 'PUT', {
                  secretId: selected?.secretId,
                  cadence,
                  includeRetained: history,
                });
                setChoice(undefined);
                setFrequency(undefined);
                setHistory(false);
              }, 'Delivery saved.')
            }
          >
            Save delivery
          </Button>
        </>
      )}
    </SettingsGroup>
  );
}
