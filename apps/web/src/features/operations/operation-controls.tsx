import { useId, useState } from 'react';
import { Button } from '@tulipfarm/sprout/button';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@tulipfarm/sprout/accordion';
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
import { billWords } from '@tulipfarm/config/legacy-terms';
import type { OperationDraft } from '@tulipfarm/workspaces/operation-contracts';
import {
  controlStateSchema,
  mappingSchema,
  operationInboxSchema,
  reviewSchema,
  type ControlCommand,
  type OperationControlState,
  type OperationReview,
} from '@tulipfarm/workspaces/operation-controls';
import { useAutoReview } from '@/features/settings/use-auto-review';
import { apiOrigin } from '@/lib/auth';
import { requestJson, responseError } from '@/lib/http';
import { useFeatureRead } from '@/lib/query';
import { WorkspaceRequestError } from '@/lib/workspaces';

const sourceName = new RegExp(`lead|${billWords}|ticket`, 'i');
const labelName = new RegExp(`^(name|title|company|(${billWords})( number)?|subject|supplier|quote number)$`, 'i');

type Choice = { id: string; name: string };
function Choose({
  label,
  items,
  value,
  select,
}: {
  label: string;
  items: Choice[];
  value: string;
  select: (id: string) => void;
}) {
  const id = useId();
  return (
    <div className="grid gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Combobox<Choice>
        items={items}
        value={items.find(i => i.id === value) ?? null}
        itemToStringLabel={i => i.name}
        isItemEqualToValue={(a, b) => a.id === b.id}
        onValueChange={item => select(item?.id ?? '')}
      >
        <ComboboxInput id={id} placeholder="Search or choose" />
        <ComboboxContent>
          <ComboboxEmpty>No matches.</ComboboxEmpty>
          <ComboboxList>
            {(item: Choice) => (
              <ComboboxItem value={item} key={item.id}>
                {item.name}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    </div>
  );
}

const endpoint = (slug: string) => `${apiOrigin}/v1/workspaces/${encodeURIComponent(slug)}/operation-controls`;
const onError = (response: Response, data: unknown) =>
  new WorkspaceRequestError(response.status, responseError(data, 'Could not load operation settings.'));

function useCommands(slug: string, refresh: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function act(body: ControlCommand) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await requestJson(endpoint(slug), { method: 'POST', body, onError });
      if (body.action === 'inspect') return reviewSchema.parse(result);
      await refresh();
    } catch (e) {
      setError(
        e instanceof WorkspaceRequestError
          ? e.message
          : 'Could not confirm this action. Refresh to check the latest state.',
      );
    } finally {
      setBusy(false);
    }
  }
  return { act, busy, error };
}

export function OperationControls({
  workspaceId,
  slug,
  draft,
}: {
  workspaceId: string;
  slug: string;
  draft: OperationDraft;
}) {
  const { auto } = useAutoReview(workspaceId);
  const { state, refresh } = useFeatureRead({
    key: ['operation-controls', slug, draft.id, draft.revision],
    load: async signal =>
      controlStateSchema.parse(await requestJson(`${endpoint(slug)}?id=${draft.id}`, { signal, onError })),
  });
  if (state.kind === 'loading') return <p role="status">Loading operation settings…</p>;
  if (state.kind !== 'ready')
    return (
      <Button variant="outline" onClick={() => void refresh()}>
        Retry operation settings
      </Button>
    );
  return (
    <Settings
      key={`${draft.revision}-${state.data.generation}`}
      auto={auto}
      slug={slug}
      draft={draft}
      settings={state.data}
      refresh={refresh}
    />
  );
}

function Settings({
  auto,
  slug,
  draft,
  settings,
  refresh,
}: {
  auto: boolean;
  slug: string;
  draft: OperationDraft;
  settings: OperationControlState;
  refresh: () => Promise<void>;
}) {
  const { act, busy, error } = useCommands(slug, refresh);
  const { policy, projects, sources, destinations, generation, shared, projectId, state, published } = settings;
  const { kind } = draft.definition;
  const target = { id: draft.id, generation };
  const installed = {
    leads: 'lead-qualification',
    bills: 'bill-collections',
    support: 'support-desk',
    custom: '',
  }[kind];
  const bill = kind === 'bills';
  const metricName = draft.definition.metric
    .toLowerCase()
    .replace(/\s*\([^)]*\)$/, '')
    .trim();
  const matchesMetric = (field: { name: string; kind: string }) => {
    if (bill) return field.kind === 'date' && /^(due date|due)$/i.test(field.name);
    if (field.kind !== 'numeric') return false;
    if (kind === 'custom')
      return (
        field.name
          .toLowerCase()
          .replace(/\s*\([^)]*\)$/, '')
          .trim() === metricName
      );
    return kind === 'leads' ? /team size/i.test(field.name) : /customers affected|affected customers/i.test(field.name);
  };
  const candidates = sources.filter(s => s.fields.some(matchesMetric));
  const suggested =
    sources.find(s => s.packageName === installed && sourceName.test(s.name)) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  const [table, setTable] = useState(policy?.mapping.tableId ?? suggested?.id ?? '');
  const [project, setProject] = useState(projectId ?? '');
  const [destination, setDestination] = useState(policy?.mapping.destination.id ?? '');
  const [review, setReview] = useState<OperationReview>();
  const source = sources.find(s => s.id === table);
  const [fields, setFields] = useState(() => fieldsFor(table));
  function fieldsFor(id: string) {
    const initial = policy?.mapping.tableId === id ? policy.mapping : null;
    const choices = sources.find(s => s.id === id)?.fields ?? [];
    const match = (test: RegExp) => choices.find(f => test.test(f.name))?.id ?? '';
    return {
      label: initial?.label ?? match(labelName),
      metric: initial?.metric ?? choices.find(matchesMetric)?.id ?? '',
      status: initial?.status ?? match(/^status$/i),
      filter: initial?.filter?.field ?? '',
      value: initial?.filter?.value ?? '',
    };
  }
  const dest = destinations.find(d => d.id === destination);
  const mapping = mappingSchema.safeParse({
    tableId: table,
    label: fields.label,
    metric: fields.metric,
    status: fields.status || null,
    filter: fields.filter ? { field: fields.filter, value: fields.value } : null,
    destination: dest ? { kind: dest.kind, id: dest.id } : null,
  });
  const canInspect = source && mapping.success && (!bill || fields.status) && !busy;
  async function handle(action: 'inspect' | 'publish' | 'request') {
    if (!mapping.success) return;
    const input = { ...target, draftRevision: draft.revision, mapping: mapping.data };
    if (action === 'inspect') {
      const checked = await act({ ...input, action });
      if (auto && checked && !checked.external.length && !checked.conflicts.length && !checked.needsPermission)
        await act({ ...input, review: checked.review, action: 'publish', replace: false });
      else setReview(checked);
    } else if (review) {
      const token = review.review;
      setReview(undefined);
      await act(
        action === 'publish'
          ? { ...input, review: token, action, replace: review.conflicts.length > 0 }
          : { ...input, review: token, action },
      );
    }
  }
  const change = (key: keyof typeof fields) => (value: string) => {
    setFields({ ...fields, [key]: value });
    setReview(undefined);
  };
  const publishLabel = published ? 'Publish changes' : 'Activate operation';
  const projectName = projects.find(p => p.id === projectId)?.name;
  return (
    <section className="space-y-5 border-t pt-5">
      <h2 className="text-lg font-medium">
        {state === 'draft' ? 'Connect real data' : `Revision ${published} · ${state}`}
      </h2>
      {published > 0 && state !== 'replaced' && (
        <div className="space-y-2">
          <p>
            {policy?.definition.metric}: {policy?.definition.threshold}. Saved edits don’t change this revision until
            you publish them.
          </p>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void act({ ...target, action: state === 'paused' ? 'resume' : 'pause' })}
          >
            {state === 'paused' ? 'Resume operation' : 'Pause operation'}
          </Button>
          {state === 'paused' && (
            <p>
              {auto ? 'Assigned work is on hold.' : 'Pending approvals are on hold.'} When you resume, we’ll recheck the
              records against their original rules. Review missed work separately in Operations.
            </p>
          )}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      <Accordion>
        <AccordionItem value="sharing">
          <AccordionTrigger>Project and access · {shared ? 'Shared with project' : 'Only you'}</AccordionTrigger>
          <AccordionContent>
            <div className="space-y-3">
              <p>
                Grouping an operation doesn’t share it. Sharing gives project members read access to its rules and
                sample results, not to records.
              </p>
              <Choose items={projects} label="Project (optional)" value={project} select={setProject} />
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={busy || project === (projectId ?? '')}
                  onClick={() => void act({ ...target, action: 'group', projectId: project || null })}
                >
                  {project ? 'Save project privately' : 'Remove project'}
                </Button>
                {projectId && (
                  <Button
                    variant="outline"
                    disabled={busy || project !== projectId}
                    onClick={() => void act({ ...target, action: 'share', shared: !shared })}
                  >
                    {shared ? 'Stop sharing' : `Share draft with ${projectName}`}
                  </Button>
                )}
              </div>
            </div>
          </AccordionContent>
        </AccordionItem>
        {state !== 'replaced' && (
          <AccordionItem value="connect">
            <AccordionTrigger>{published ? 'Edit live rules' : 'Choose a table and destination'}</AccordionTrigger>
            <AccordionContent>
              <div className="space-y-4">
                {!sources.length ? (
                  <p>No readable business tables yet. Install a package or ask for access to a table, then refresh.</p>
                ) : (
                  <>
                    <p>
                      Reuse a table you can read. We won’t change the table, install another package or send anything.
                    </p>
                    <Choose
                      label="Source table"
                      items={sources.map(s => ({
                        id: s.id,
                        name: s.packageName ? `${s.name} · ${s.packageName}` : s.name,
                      }))}
                      value={table}
                      select={id => {
                        setTable(id);
                        setFields(fieldsFor(id));
                        setReview(undefined);
                      }}
                    />
                    {source && (
                      <>
                        {source.packageName && <p>Using the existing {source.packageName} installation.</p>}
                        <Choose
                          label="Record name"
                          items={source.fields}
                          value={fields.label}
                          select={change('label')}
                        />
                        <Choose
                          label={bill ? 'Bill due date' : draft.definition.metric}
                          items={source.fields.filter(f => (bill ? /date/i.test(f.kind) : f.kind === 'numeric'))}
                          value={fields.metric}
                          select={change('metric')}
                        />
                        <Choose
                          label={bill ? 'Payment and dispute status' : 'Status (optional)'}
                          items={source.fields}
                          value={fields.status}
                          select={change('status')}
                        />
                        <Choose
                          label="Limit to records where (optional)"
                          items={source.fields}
                          value={fields.filter}
                          select={change('filter')}
                        />
                        {fields.filter && (
                          <Input
                            aria-label="Field equals"
                            placeholder="Field equals"
                            value={fields.value}
                            onChange={event => change('value')(event.target.value)}
                          />
                        )}
                        <Choose
                          label="Route work to"
                          items={destinations.map(d => ({ id: d.id, name: `${d.name} · ${d.kind}` }))}
                          value={destination}
                          select={id => {
                            setDestination(id);
                            setReview(undefined);
                          }}
                        />
                        <p>
                          Recipients need their own record access. Work appears in Operations.{' '}
                          {auto
                            ? 'A person handles all sending and financial changes.'
                            : 'A person must review drafts and handle all sending and financial changes.'}
                        </p>
                        <Button variant="outline" disabled={!canInspect} onClick={() => void handle('inspect')}>
                          {auto ? publishLabel : 'Try with real data'}
                        </Button>
                      </>
                    )}
                    {review && (
                      <div className="space-y-3" aria-live="polite">
                        <h3 className="font-medium">{review.proposals.length} proposed actions · Read only</h3>
                        <ul className="max-h-72 divide-y overflow-y-auto">
                          {review.proposals.map((item, i) => (
                            <li className="py-2" key={i}>
                              <strong>
                                {item.record} · {item.outcome}
                              </strong>
                              <p>{item.reason}</p>
                            </li>
                          ))}
                        </ul>
                        {review.external.length > 0 ? (
                          <p role="alert">
                            Resolve overlapping workflows before activation: {review.external.join(', ')}
                          </p>
                        ) : (
                          <>
                            {review.conflicts.length > 0 && (
                              <p role="alert">
                                Overlapping rules: {review.conflicts.join(', ')}. Narrow the filter or replace these
                                rules. They stay active until the switch.
                              </p>
                            )}
                            <p>
                              New events use this rule. Existing work keeps its original revision. Review the backlog
                              separately.
                            </p>
                            {review.needsPermission ? (
                              <Button disabled={busy || review.requested} onClick={() => void handle('request')}>
                                {review.requested ? 'Replacement requested' : 'Request replacement'}
                              </Button>
                            ) : (
                              <Button disabled={busy} onClick={() => void handle('publish')}>
                                {review.conflicts.length ? 'Replace rules and publish' : publishLabel}
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            </AccordionContent>
          </AccordionItem>
        )}
      </Accordion>
    </section>
  );
}

export function OperationInbox({ slug }: { slug: string }) {
  const { state, refresh } = useFeatureRead({
    key: ['operation-inbox', slug],
    load: async signal => operationInboxSchema.parse(await requestJson(endpoint(slug), { signal, onError })),
  });
  const { act, busy, error } = useCommands(slug, refresh);
  if (state.kind === 'loading') return <p role="status">Loading operation work…</p>;
  if (state.kind !== 'ready')
    return (
      <Button variant="outline" onClick={() => void refresh()}>
        Retry loading work
      </Button>
    );
  const { requests, work, shared } = state.data;
  const sections = {
    backlog: 'Review backlog',
    missed: 'Missed while paused',
    held: 'Approvals on hold',
    review: 'Drafts to review',
    routed: 'Assigned work',
  } as const;
  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-medium">Operation work</h2>
        <Button variant="ghost" disabled={busy} onClick={() => void refresh()}>
          Refresh
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
      {!work.length && !requests.length && <p>No work waiting for you.</p>}
      {requests.map(r => (
        <div key={r.id} className="space-y-2 rounded-xl border p-4">
          <p>
            Allow {r.proposed} to replace {r.title} revision {r.revision}? The current operation stays active until the
            switch.
          </p>
          <div className="flex gap-2">
            {[true, false].map(approve => (
              <Button
                variant="outline"
                key={String(approve)}
                disabled={busy}
                onClick={() => void act({ action: 'respond', requestId: r.id, approve })}
              >
                {approve ? 'Allow replacement' : 'Decline'}
              </Button>
            ))}
          </div>
        </div>
      ))}
      {Object.entries(sections).map(([key, label]) => {
        const items = work.filter(item => item.state === key);
        if (!items.length) return null;
        return (
          <section key={key} className="space-y-3">
            <h3 className="font-medium">{label}</h3>
            {items.map(item => {
              const { id, generation, workId, workGeneration } = item;
              const decide = (action: 'include' | 'dismiss' | 'approve' | 'complete') =>
                void act({ id, generation, workId, workGeneration, action });
              return (
                <article className="space-y-2 rounded-xl border p-4" key={workId}>
                  <p>
                    {item.title} · Revision {item.revision}
                  </p>
                  <strong>
                    {item.record} · {item.outcome}
                  </strong>
                  <p>{item.reason}</p>
                  {item.paused ? (
                    <p>Paused</p>
                  ) : item.state === 'backlog' || item.state === 'missed' ? (
                    <div className="flex gap-2">
                      <Button variant="outline" disabled={busy} onClick={() => decide('include')}>
                        Include this record
                      </Button>
                      <Button variant="ghost" disabled={busy} onClick={() => decide('dismiss')}>
                        Dismiss
                      </Button>
                    </div>
                  ) : item.state === 'review' ? (
                    <>
                      <p>Approval won’t send a message or change a financial record.</p>
                      <Button variant="outline" disabled={busy} onClick={() => decide('approve')}>
                        Approve draft for revision {item.revision}
                      </Button>
                    </>
                  ) : item.state === 'routed' ? (
                    <Button variant="outline" disabled={busy} onClick={() => decide('complete')}>
                      Mark handled
                    </Button>
                  ) : null}
                </article>
              );
            })}
          </section>
        );
      })}
      {shared.length > 0 && <h3 className="font-medium">Shared with you</h3>}
      {shared.map(item => (
        <Accordion key={item.id}>
          <AccordionItem value={item.id}>
            <AccordionTrigger>
              {item.definition.title} · {item.project} · {item.owner}
            </AccordionTrigger>
            <AccordionContent>
              <p>
                {item.definition.metric}: {item.definition.threshold} · {item.definition.action}
              </p>
              {item.sample?.cases.map((c, i) => (
                <p key={i}>
                  {c.record} · {c.outcome} · {c.explanation}
                </p>
              ))}
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      ))}
    </section>
  );
}
