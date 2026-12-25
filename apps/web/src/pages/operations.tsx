import { useRef, useState } from 'react';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Field } from '@tulipfarm/sprout/field';
import { Input } from '@tulipfarm/sprout/input';
import {
  operationResponseSchema,
  freeSampleRuns,
  maximumThreshold,
  needsQuotePercentage,
  quoteRule,
  suggestedRule,
  type OperationDefinition,
  type OperationDraft,
} from '@tulipfarm/workspaces/operation-contracts';
import { OperationPrompt, QuotePercentage } from '@/features/operations/operation-prompt';
import { OperationControls, OperationInbox } from '@/features/operations/operation-controls';
import { apiOrigin } from '@/lib/auth';
import { requestJson, responseError } from '@/lib/http';
import { useFeatureRead } from '@/lib/query';
import { WorkspaceRequestError } from '@/lib/workspaces';
import { workspaceRoute } from '@/router';

function credits(units: string) {
  const amount = units.padStart(13, '0');
  const value = `${amount.slice(0, -12)}.${amount.slice(-12)}`.replace(/\.?0+$/, '');
  return `${value} ${value === '1' ? 'credit' : 'credits'}`;
}

function pending({ sample }: OperationDraft) {
  return Boolean(sample && sample.status !== 'failed' && sample.status !== 'quoted');
}

function Draft({
  draft,
  busy,
  save,
}: {
  draft: OperationDraft;
  busy: boolean;
  save: (definition: OperationDefinition, preview: boolean, decision?: 'confirm' | 'cancel') => void;
}) {
  const { definition, preview, previousPreview, sample } = draft;
  const missingPercentage = needsQuotePercentage(definition);
  const [value, setValue] = useState(missingPercentage ? '' : String(definition.threshold));
  const threshold = Number(value);
  const edited = { ...definition, ...(missingPercentage && quoteRule), threshold };
  const valid = value !== '' && threshold >= 0 && threshold <= maximumThreshold;
  const needsRule =
    !preview && definition.kind === 'custom' && definition.metric === suggestedRule.metric && !missingPercentage;
  const quote = sample?.status === 'quoted' ? sample.quote : null;
  return (
    <>
      <header className="space-y-2">
        <Badge variant="outline">Private draft</Badge>
        <h1 className="break-words text-2xl font-semibold">{definition.title}</h1>
        <p className="text-sm text-muted-foreground">
          Owner: You · Sample data only. No messages sent or records changed.
        </p>
      </header>
      {pending(draft) && (
        <p role="status">{sample?.status === 'pricing' ? 'Calculating the charge…' : 'Running both sample cases…'}</p>
      )}
      {sample?.status === 'failed' && (
        <p role="alert">
          {sample.failure === 'credits'
            ? 'There aren’t enough workspace credits for the maximum charge.'
            : sample.failure === 'expired'
              ? 'The price changed or expired. Run again for a new estimate.'
              : 'The sample run couldn’t finish. Try again.'}{' '}
          No credits were used.
        </p>
      )}
      {quote && (
        <section className="space-y-3 rounded-xl border p-5" aria-label="Paid sample run">
          {missingPercentage ? (
            <p>Cancel this estimate to enter the percentage and get a new estimate.</p>
          ) : (
            <>
              <h2 className="font-semibold">Run both cases with AI drafts?</h2>
              <p>Estimated charge: {credits(quote.estimate)}</p>
              <p>Maximum charge: {credits(quote.maximum)}</p>
              <p>We’ll reserve the maximum from this workspace and charge only for actual AI usage.</p>
            </>
          )}
          <div className="flex gap-2">
            {!missingPercentage && (
              <Button disabled={busy} onClick={() => save(definition, true, 'confirm')}>
                Confirm paid run
              </Button>
            )}
            <Button disabled={busy} variant="outline" onClick={() => save(definition, true, 'cancel')}>
              Cancel
            </Button>
          </div>
        </section>
      )}
      {!pending(draft) && !quote && (
        <form
          className="space-y-3"
          onSubmit={event => {
            event.preventDefault();
            if (valid && !busy) save(edited, true);
          }}
        >
          {missingPercentage && <QuotePercentage value={value} busy={busy} onChange={setValue} />}
          {!missingPercentage && !needsRule && (
            <Field required label={definition.metric} id="operation-threshold">
              <Input
                type="number"
                id="operation-threshold"
                min={0}
                max={maximumThreshold}
                step="any"
                value={value}
                disabled={busy}
                onChange={event => setValue(event.target.value)}
              />
            </Field>
          )}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy || !valid}>
              {preview ? 'Rerun both cases' : 'Run with sample data'}
            </Button>
            {!needsRule && (
              <Button
                type="button"
                variant="outline"
                disabled={busy || !valid || (!missingPercentage && threshold === definition.threshold)}
                onClick={() => save(edited, false)}
              >
                Save rule
              </Button>
            )}
          </div>
        </form>
      )}
      {preview && (
        <section className="space-y-3" aria-live="polite">
          <h2 className="font-medium">Sample results</h2>
          {preview.usageUnavailable ? (
            <p>Usage unavailable — no charge.</p>
          ) : (
            preview.charged && <p>Actual charge: {credits(preview.charged)}</p>
          )}
          {threshold !== preview.definition.threshold && (
            <p>These results use the previous threshold of {preview.definition.threshold}. Rerun to see changes.</p>
          )}
          <ol aria-label="Sample cases" className="grid gap-3 sm:grid-cols-2">
            {preview.cases.map((item, index) => {
              const before = previousPreview?.cases[index];
              return (
                <li className="space-y-2 break-words rounded-xl border bg-card p-5" key={item.record}>
                  <p className="text-sm text-muted-foreground">{item.record}</p>
                  <h3 className="font-semibold">{item.outcome}</h3>
                  <p className="text-sm">{item.explanation}</p>
                  {item.draft && <p className="text-sm">AI draft: {item.draft}</p>}
                  {before && (
                    <p className="text-sm text-muted-foreground">
                      Previous result: {before.outcome} · Previous threshold: {previousPreview?.definition.threshold}
                      {before.outcome === item.outcome && ' · Outcome unchanged'}
                    </p>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      )}
    </>
  );
}

export default function OperationsPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  const { operationId } = useParams({ strict: false });
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-6 px-5 py-8">
        <Operations
          key={`${workspace.id}:${operationId ?? ''}`}
          workspaceId={workspace.id}
          slug={workspace.slug}
          id={operationId}
        />
      </div>
    </div>
  );
}

function Operations({ workspaceId, slug, id }: { workspaceId: string; slug: string; id: string | undefined }) {
  const navigate = useNavigate();
  const createId = useRef<string | null>(null);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const url = `${apiOrigin}/v1/workspaces/${encodeURIComponent(slug)}/operation-drafts`;
  const onError = (response: Response, data: unknown) =>
    new WorkspaceRequestError(response.status, responseError(data, 'Could not load your operations. Try again.'));
  const { state, check, delayed } = useFeatureRead({
    key: ['operation-drafts', slug],
    load: async signal => operationResponseSchema.parse(await requestJson(url, { signal, onError })),
    pollWhile: data => data.drafts.some(item => item.id === id && pending(item)),
    maxChecks: 120,
  });
  if (state.kind === 'loading') return <p role="status">Loading operations…</p>;
  if (state.kind !== 'ready')
    return (
      <>
        <p role="alert">Your operations are unavailable.</p>
        <Button onClick={() => void check()}>Try again</Button>
      </>
    );
  const { drafts, remaining } = state.data;
  const draft = drafts.find(item => item.id === id);
  const params = { workspaceSlug: slug };
  async function save(definition: OperationDefinition, preview = true, decision?: 'confirm' | 'cancel') {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const operationId = draft?.id ?? (createId.current ??= crypto.randomUUID());
      const body = {
        id: operationId,
        revision: draft?.revision ?? 0,
        definition,
        preview,
        ...(decision && { decision, quoteId: draft?.sample?.id }),
      };
      operationResponseSchema.parse(await requestJson(url, { method: 'POST', body, onError }));
      if (!(await check())) throw new Error('Refresh failed');
      if (!draft) await navigate({ to: '/$workspaceSlug/operations/$operationId', params: { ...params, operationId } });
    } catch (cause) {
      setError(
        cause instanceof WorkspaceRequestError
          ? cause.message
          : 'Could not confirm your changes. Reload to check the saved draft.',
      );
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }
  return (
    <>
      {id && (
        <Link to="/$workspaceSlug/operations" params={params}>
          All operations
        </Link>
      )}
      {error && <p role="alert">{error}</p>}
      {delayed && draft && pending(draft) && (
        <Button variant="outline" onClick={() => void check()}>
          Check progress
        </Button>
      )}
      {id ? (
        draft ? (
          <>
            <Draft key={draft.revision} draft={draft} busy={busy} save={save} />
            {draft.preview && <OperationControls workspaceId={workspaceId} slug={slug} draft={draft} />}
          </>
        ) : (
          <p role="alert">This operation is unavailable.</p>
        )
      ) : (
        <>
          <OperationPrompt busy={busy} onPreview={save} />
          <OperationInbox slug={slug} />
          {drafts.length > 0 && (
            <section className="space-y-3">
              <h2 className="font-medium">Your private drafts</h2>
              <ul className="divide-y">
                {drafts.map(item => (
                  <li className="py-3" key={item.id}>
                    <Link to="/$workspaceSlug/operations/$operationId" params={{ ...params, operationId: item.id }}>
                      {item.definition.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      <p role="status" className="text-sm text-muted-foreground">
        {remaining} of {freeSampleRuns} free sample runs remaining
      </p>
      {!remaining && (
        <p>
          Additional runs need your confirmation before using workspace credits. Reopening results and editing a rule
          are free.
        </p>
      )}
    </>
  );
}
