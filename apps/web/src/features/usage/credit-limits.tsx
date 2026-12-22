import { useEffect, useState } from 'react';
import { z } from 'zod';
import { Button } from '@tulipfarm/sprout/button';
import { Input } from '@tulipfarm/sprout/input';
import { Label } from '@tulipfarm/sprout/label';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import {
  Combobox,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxEmpty,
} from '@tulipfarm/sprout/combobox';
import { settingsRequest } from '@/features/settings/api';
import type { Member } from './usage-dimensions.tsx';

const labels = {
  workspace: 'Workspace',
  sponsor: 'Sponsor',
  team: 'Team',
  agent: 'Agent',
  project: 'Project',
  workflow: 'Workflow',
  run: 'Run',
  action: 'Action',
};
const levels = z.enum(['workspace', 'sponsor', 'team', 'agent', 'project', 'workflow', 'run', 'action']);
const binding = z.object({
  agentId: z.uuid(),
  sponsorId: z.uuid(),
  teamId: z.uuid(),
  projectId: z.uuid().optional(),
  workflowId: z.uuid().optional(),
});
const snapshot = z.object({
  policy: z.object({ enabled: z.boolean(), bindings: z.array(binding).default([]) }).catchall(z.number()),
  directory: z.array(z.object({ kind: z.string(), id: z.uuid(), name: z.string() })),
  balances: z.array(z.object({ scope: z.string(), held: z.string(), settled: z.string() })),
  queue: z.array(z.object({ run_id: z.uuid(), scope: z.string(), queued_at: z.string() })),
  changes: z.array(z.object({ version: z.string(), operator: z.uuid(), created_at: z.string(), enabled: z.boolean() })),
  refusals: z.array(
    z.object({ sequence: z.string(), reason: z.string(), queued: z.boolean(), decided_at: z.string() }),
  ),
});
type Assignment = z.infer<typeof binding>;
type Choice = { name: string; id: string };

function Picker({
  label,
  items,
  value,
  choose,
}: {
  label: string;
  items: Choice[];
  value: string;
  choose: (id: string) => void;
}) {
  return (
    <Combobox<Choice>
      items={items}
      value={items.find(item => item.id === value) ?? null}
      itemToStringLabel={item => item.name}
      onValueChange={item => choose(item?.id ?? '')}
      autoHighlight
    >
      <ComboboxInput aria-label={label} placeholder={label} />
      <ComboboxContent>
        <ComboboxEmpty>No matches.</ComboboxEmpty>
        <ComboboxList>
          {(item: Choice) => (
            <ComboboxItem key={item.id} value={item}>
              {item.name}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

function credits(value: bigint) {
  const digits = value.toString().padStart(13, '0');
  return `${digits.slice(0, -12)}.${digits.slice(-12)}`.replace(/\.?0+$/, '');
}

export function CreditLimits({ workspaceId, members }: { workspaceId: string; members: ReadonlyMap<string, Member> }) {
  const path = `/workspaces/${encodeURIComponent(workspaceId)}/credits/governance`;
  const [data, setData] = useState<z.infer<typeof snapshot>>();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [bindings, setBindings] = useState<Assignment[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [retry, setRetry] = useState(0);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState('');
  const [agent, setAgent] = useState('');
  const [team, setTeam] = useState('');
  const [sponsor, setSponsor] = useState('');
  const [target, setTarget] = useState('');
  function load(raw: unknown) {
    const state = snapshot.parse(raw);
    setData(state);
    setEnabled(state.policy.enabled);
    setDraft(Object.fromEntries(levels.options.map(key => [key, String(state.policy[key] ?? '')])));
    setBindings(state.policy.bindings);
  }
  useEffect(() => {
    const controller = new AbortController();
    settingsRequest(path, controller.signal)
      .then(raw => {
        if (!controller.signal.aborted) load(raw);
      })
      .catch(() => {
        if (!controller.signal.aborted) setMessage('Could not load agent credit limits.');
      });
    return () => controller.abort();
  }, [path, retry]);
  if (!data)
    return message ? (
      <div role="alert">
        {message}{' '}
        <Button
          variant="outline"
          onClick={() => {
            setMessage('');
            setRetry(n => n + 1);
          }}
        >
          Retry
        </Button>
      </div>
    ) : (
      <p role="status">Loading agent credit limits...</p>
    );
  const names = new Map(data.directory.map(item => [item.id, item.name]));
  const assigned = bindings.map(b => {
    const resource = names.get(b.projectId ?? b.workflowId ?? '');
    const name = names.get(b.agentId);
    return {
      binding: b,
      label:
        resource && name
          ? `${name} / ${members.get(b.sponsorId)?.name ?? 'Member'} / ${names.get(b.teamId) ?? 'Team'} / ${resource}`
          : null,
    };
  });
  const restricted = assigned.some(item => !item.label);
  const required = levels.options.filter(key =>
    key === 'project' ? bindings.some(b => b.projectId) : key === 'workflow' ? bindings.some(b => b.workflowId) : true,
  );
  const valid =
    bindings.length > 0 &&
    required.every(key => /^\d+$/.test(draft[key] ?? '') && Number.isSafeInteger(Number(draft[key])));
  const matches = (name: string) => name.toLowerCase().includes(search.trim().toLowerCase());
  const choices = (kind: string) => data.directory.filter(item => item.kind === kind);
  const record = target.startsWith('workflow:') ? { workflowId: target.slice(9) } : { projectId: target.slice(8) };
  const duplicate = bindings.some(
    b =>
      b.agentId === agent &&
      b.sponsorId === sponsor &&
      b.teamId === team &&
      b.workflowId === record.workflowId &&
      b.projectId === record.projectId,
  );
  async function save() {
    setSaving(true);
    setMessage('');
    try {
      const body = enabled
        ? { enabled, bindings, ...Object.fromEntries(required.map(key => [key, Number(draft[key])])) }
        : { enabled };
      load(await settingsRequest(path, new AbortController().signal, 'PUT', body));
      setMessage('Credit limits saved.');
    } catch {
      setMessage('Could not save credit limits. Check the sponsor, team and assignment, then try again.');
    } finally {
      setSaving(false);
    }
  }
  return (
    <section aria-label="Agent credit limits" className="space-y-3 rounded-lg border p-4 text-sm">
      <h3 className="font-medium">Agent credit limits</h3>
      <p className="text-muted-foreground">
        Daily limits reset at midnight UTC. Outstanding reservations carry over. Tasks without an approved assignment
        cannot spend credits.
      </p>
      <Label>
        <Checkbox
          checked={enabled}
          disabled={saving || restricted}
          onCheckedChange={checked => setEnabled(checked === true)}
        />
        Enable credit limits
      </Label>
      {restricted && (
        <p>
          Restricted assignments stay in place. Only an administrator with access to all assignments can turn limits
          off.
        </p>
      )}
      {enabled && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {required.map(key => (
              <div key={key}>
                <Label htmlFor={`credit-limit-${key}`}>{labels[key]} credits</Label>
                <Input
                  id={`credit-limit-${key}`}
                  inputMode="numeric"
                  disabled={saving}
                  value={draft[key] ?? ''}
                  onChange={event => setDraft({ ...draft, [key]: event.target.value })}
                />
              </div>
            ))}
          </div>
          <h4 className="font-medium">Approved assignments</h4>
          <div className="grid gap-2 sm:grid-cols-2">
            <Picker label="Agent" items={choices('agent')} value={agent} choose={setAgent} />
            <Picker label="Sponsor" items={[...members.values()]} value={sponsor} choose={setSponsor} />
            <Picker label="Team" items={choices('team')} value={team} choose={setTeam} />
            <Picker
              label="Workflow or project"
              items={data.directory
                .filter(d => d.kind === 'workflow' || d.kind === 'project')
                .map(d => ({ id: `${d.kind}:${d.id}`, name: `${d.name} (${d.kind})` }))}
              value={target}
              choose={setTarget}
            />
          </div>
          <Button
            variant="outline"
            disabled={saving || !agent || !team || !target || !sponsor || duplicate}
            onClick={() => setBindings([...bindings, { agentId: agent, teamId: team, sponsorId: sponsor, ...record }])}
          >
            Add assignment
          </Button>
          {!bindings.length && <p>Add an assignment before enabling limits.</p>}
        </>
      )}
      <Input
        aria-label="Search assignments and balances"
        placeholder="Search assignments and balances"
        value={search}
        onChange={event => setSearch(event.target.value)}
      />
      {enabled && (
        <div className="max-h-48 overflow-auto">
          {assigned
            .filter(item => matches(item.label ?? 'Restricted assignment'))
            .map(({ binding: b, label }) => (
              <div key={JSON.stringify(b)} className="flex items-center justify-between gap-3 py-1">
                <span>{label ?? 'Restricted assignment'}</span>
                {label && (
                  <Button
                    variant="ghost"
                    disabled={saving}
                    onClick={() => setBindings(bindings.filter(entry => entry !== b))}
                  >
                    Remove
                  </Button>
                )}
              </div>
            ))}
        </div>
      )}
      <Button disabled={saving || (enabled && !valid) || (!enabled && !data.policy.enabled)} onClick={save}>
        Save credit limits
      </Button>
      {message && <p role="status">{message}</p>}
      <h4 className="font-medium">Current credit usage</h4>
      {!data.balances.length && <p>No outstanding or settled credits today.</p>}
      <div className="max-h-56 overflow-auto">
        {data.balances.map(row => {
          const [kind, id] = row.scope.split(':');
          const level = levels.parse(kind);
          const title = id
            ? `${labels[level]}: ${names.get(id) ?? members.get(id)?.name ?? (level === 'run' ? id : 'Restricted')}`
            : labels[level];
          const cap = data.policy[level];
          const remaining =
            typeof cap === 'number' ? BigInt(cap) * 1000000000000n - BigInt(row.held) - BigInt(row.settled) : null;
          return matches(title) ? (
            <p key={row.scope}>
              {title}: {credits(BigInt(row.settled))} settled, {credits(BigInt(row.held))} outstanding
              {remaining === null ? '' : `, ${credits(remaining > 0n ? remaining : 0n)} remaining`}
            </p>
          ) : null;
        })}
      </div>
      <div className="max-h-48 overflow-auto">
        {data.queue.map(entry => (
          <p key={entry.run_id}>
            Queued since {new Date(entry.queued_at).toLocaleString()}: waiting for {entry.scope.split(':')[0]} credits.
          </p>
        ))}
        {data.refusals
          .filter(entry => !entry.queued)
          .map(entry => (
            <p key={entry.sequence}>
              Refused: {entry.reason.split(':')[0]} at {new Date(entry.decided_at).toLocaleString()}
            </p>
          ))}
        {data.changes.map(entry => (
          <p key={entry.version}>
            {members.get(entry.operator)?.name ?? 'Administrator'} {entry.enabled ? 'saved limits' : 'disabled limits'}{' '}
            at {new Date(entry.created_at).toLocaleString()}
          </p>
        ))}
      </div>
    </section>
  );
}
