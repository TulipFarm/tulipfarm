import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Input } from '@tulipfarm/sprout/input';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@tulipfarm/sprout/tabs';
import { workspaceRoute } from '@/router';
import { auditApi, AuditDenied, type AuditPage } from '@/features/settings/audit-api';
import { AuditManagement } from '@/features/settings/audit-management';

export function AuditHistoryPage() {
  const { workspace, user, membershipId } = workspaceRoute.useRouteContext();
  return <AuditHistory key={`${workspace.id}:${user.id}:${membershipId}`} workspaceId={workspace.id} />;
}

const empty = { q: '', action: '', actorId: '', outcome: '' };
function filterQuery(input: typeof empty) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) if (value.trim()) query.set(key, value.trim());
  return query.toString();
}

function AuditHistory({ workspaceId }: { workspaceId: string }) {
  const api = useMemo(() => auditApi(workspaceId), [workspaceId]);
  const [draft, setDraft] = useState(empty);
  const [filters, setFilters] = useState('');
  const [cursors, setCursors] = useState<string[]>([]);
  const [data, setData] = useState<AuditPage>();
  const [error, setError] = useState<'denied' | 'load'>();
  const [tab, setTab] = useState('events');
  const [version, setVersion] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const transfer = useRef<AbortController | null>(null);
  const current = useRef<AbortController | null>(null);
  const before = cursors.at(-1);
  const unapplied = filterQuery(draft) !== filters;
  const deny = useCallback(() => {
    current.current?.abort();
    transfer.current?.abort();
    setData(undefined);
    setError('denied');
    setTab('events');
  }, []);
  const refresh = () => {
    setError(undefined);
    setData(undefined);
    setVersion(v => v + 1);
  };
  useEffect(() => {
    let active = true;
    function load() {
      current.current?.abort();
      const controller = new AbortController();
      current.current = controller;
      void api
        .events(filters, before, controller.signal)
        .then(result => {
          if (!active || controller.signal.aborted) return;
          setData(result);
          if (!result.admin) setTab('events');
          setError(undefined);
        })
        .catch(cause => {
          if (!active || controller.signal.aborted) return;
          if (cause instanceof AuditDenied) return deny();
          transfer.current?.abort();
          setData(undefined);
          setError('load');
        });
    }
    load();
    const check = () => {
      if (!document.hidden) load();
    };
    const timer = setInterval(check, 30000);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
      current.current?.abort();
      transfer.current?.abort();
    };
  }, [api, filters, before, version, deny]);
  function apply(input: typeof empty) {
    setFilters(filterQuery(input));
    setCursors([]);
    setDownloadError(false);
    refresh();
  }
  async function download() {
    const controller = new AbortController();
    transfer.current = controller;
    setDownloading(true);
    setDownloadError(false);
    try {
      await api.download(filters, controller.signal);
    } catch (cause) {
      if (cause instanceof AuditDenied) deny();
      else if (!controller.signal.aborted) setDownloadError(true);
    } finally {
      setDownloading(false);
    }
  }
  return (
    <PageContent>
      <PageHeader
        title="Audit History"
        description={
          data
            ? `Coverage began ${new Date(data.activatedAt).toLocaleString()}. Only retained events are shown.`
            : 'Review recorded workspace activity.'
        }
      />
      {!data ? (
        error ? (
          <div className="flex flex-col items-start gap-3">
            <Alert>
              <AlertDescription>
                {error === 'denied' ? 'You don’t have access to audit history.' : 'Could not load audit history.'}
              </AlertDescription>
            </Alert>
            <Button variant="outline" onClick={refresh}>
              Try again
            </Button>
          </div>
        ) : (
          <p role="status">Loading audit history…</p>
        )
      ) : (
        <Tabs
          value={tab}
          onValueChange={value => {
            setTab(String(value));
            if (value === 'events') refresh();
          }}
        >
          <TabsList variant="line">
            <TabsTrigger value="events">Events</TabsTrigger>
            {data.admin && <TabsTrigger value="manage">Manage</TabsTrigger>}
          </TabsList>
          <TabsContent value="events">
            <div className="flex flex-col gap-4 pt-4">
              <form
                className="flex flex-col gap-3"
                onSubmit={event => {
                  event.preventDefault();
                  apply(draft);
                }}
              >
                <SearchField
                  label="Search events"
                  placeholder="Search actions, outcomes and IDs"
                  value={draft.q}
                  maxLength={128}
                  onChange={q => setDraft({ ...draft, q })}
                />
                <div className="grid gap-3 sm:grid-cols-3">
                  {(
                    [
                      ['action', 'Action'],
                      ['actorId', 'Actor ID'],
                      ['outcome', 'Outcome'],
                    ] as const
                  ).map(([key, label]) => (
                    <Input
                      key={key}
                      aria-label={label}
                      placeholder={`${label} (exact)`}
                      maxLength={128}
                      value={draft[key]}
                      onChange={event => setDraft({ ...draft, [key]: event.target.value })}
                    />
                  ))}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" disabled={downloading}>
                    Apply filters
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={downloading}
                    onClick={() => {
                      setDraft(empty);
                      apply(empty);
                    }}
                  >
                    Clear filters
                  </Button>
                  <Button type="button" variant="outline" disabled={downloading} onClick={refresh}>
                    Refresh events
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={downloading || unapplied || (!before && !data.events.length)}
                    onClick={download}
                  >
                    {downloading ? 'Downloading…' : 'Download JSONL'}
                  </Button>
                </div>
              </form>
              {unapplied && (
                <p className="text-sm text-muted-foreground">Apply filters to update the list and download.</p>
              )}
              {downloadError && <p role="alert">Could not download all matching events. Try again.</p>}
              {!data.events.length ? (
                <p role="status">{filters ? 'No matching events' : 'No events to show yet.'}</p>
              ) : (
                <ul className="divide-y rounded-lg border">
                  {data.events.map(event => (
                    <li key={event.id} className="flex flex-col gap-2 p-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <strong className="wrap-anywhere">{event.action}</strong>
                        <Badge variant="secondary">{event.outcome}</Badge>
                        <time className="text-sm text-muted-foreground" dateTime={event.timestamp}>
                          {new Date(event.timestamp).toLocaleString()}
                        </time>
                      </div>
                      <dl className="grid gap-2 text-sm wrap-anywhere md:grid-cols-2">
                        {(
                          [
                            ['Actor', event.actorId],
                            ['Target', event.targetId],
                            ['Event', event.id],
                            ['Correlation', event.correlationId],
                          ] as const
                        ).map(([name, id]) => (
                          <div key={name}>
                            <dt className="text-muted-foreground">{name}</dt>
                            <dd>{id}</dd>
                          </div>
                        ))}
                      </dl>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                  variant="outline"
                  disabled={downloading || !before}
                  onClick={() => {
                    setCursors(cursors.slice(0, -1));
                    refresh();
                  }}
                >
                  Previous page
                </Button>
                <span>Page {cursors.length + 1}</span>
                <Button
                  variant="outline"
                  disabled={downloading || !data.next}
                  onClick={() => {
                    if (data.next) {
                      setCursors([...cursors, data.next]);
                      refresh();
                    }
                  }}
                >
                  Next page
                </Button>
              </div>
            </div>
          </TabsContent>
          {data.admin && tab === 'manage' && (
            <TabsContent value="manage">
              <AuditManagement api={api} deny={deny} />
            </TabsContent>
          )}
        </Tabs>
      )}
    </PageContent>
  );
}
