import { useMemo, useRef, useState } from 'react';
import { MoreIcon } from '@tulipfarm/icons';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandIcon } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { Progress, ProgressLabel } from '@tulipfarm/sprout/progress';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { useFeatureChanges, useFeatureRead } from '@/lib/query';
import { AtlassianSelectionForm } from './atlassian-knowledge-selection';
import {
  AtlassianKnowledgeError,
  atlassianConcealKeys,
  atlassianErrorMessages,
  atlassianKnowledgeApi,
  atlassianSourceKeys,
  type AtlassianKnowledgeApi,
  type AtlassianProduct,
  type AtlassianSource,
  type ManageAtlassian,
} from './atlassian-knowledge-api';
import {
  KnowledgeSourceDelayedBanner,
  KnowledgeSourceDocuments,
  KnowledgeSourceListError,
  KnowledgeSourceRowFooter,
  knowledgeStateLabel,
  knowledgeSyncLabels,
  stripProviderErrorPrefix,
  useAccessRefresh,
  type KnowledgeDocumentsLabels,
} from './knowledge-provider-ui';
import { ReadResult, useCommand } from './slack-knowledge-shared';
import { useAutoReview } from '@/features/settings/use-auto-review';

const productNames = { confluence: 'Confluence', jira: 'Jira' } as const;
const itemNames = { confluence: ['page', 'pages'], jira: ['issue', 'issues'] } as const;
const statusLabels = {
  queued: 'Queued for import',
  parsing: 'Reading content',
  ready: 'Searchable',
  failed: 'Import failed',
  'ocr-unavailable': 'Not searchable',
} as const;
const targetKinds = { space: 'Space', page: 'Page', project: 'Project' } as const;
const targetFailures: Record<string, string> = {
  forbidden:
    'The source owner can no longer view this in Atlassian. Its content stays hidden; other selections keep syncing.',
  'not-found':
    'Atlassian no longer shows this to the source owner. It may have moved or been deleted. Other selections keep syncing.',
};
const sourceFailures: Record<string, string> = {
  ...stripProviderErrorPrefix(atlassianErrorMessages, /^atlassian-/),
  'not-linked': 'The source owner must reconnect their Atlassian account, then retry this source.',
  'invalid-cursor':
    'Atlassian reset its listing. The next sync starts a full reconciliation without deleting anything.',
  transient: 'Atlassian was temporarily unavailable. The next sync retries automatically.',
};
const documentFailures: Record<string, string> = {
  'item-too-large': 'This item exceeds the 1 MB or 1,000-comment limit and is not searchable.',
  'source-changed': 'This item changed during import. The next sync imports the latest version.',
  'resource-limited': 'This item exceeds the Knowledge limit.',
  transient: 'Atlassian was temporarily unavailable for this item. The next sync retries it.',
};

function atlassianDocumentLabels(product: AtlassianProduct): KnowledgeDocumentsLabels {
  const [item, items] = itemNames[product];
  const name = productNames[product];
  return {
    sectionAriaLabel: `${name} import details`,
    readLabel: `${name} ${items}`,
    emptyTitle: `No authorized ${items} on this page`,
    emptyDescription: `Import may still be running. Refresh your Atlassian access to check which ${items} you can read.`,
    pagesAriaLabel: `${name} ${items} pages`,
    previousLabel: `Previous ${items}`,
    nextLabel: `Next ${items}`,
    recheckLabel: `Check ${items} again`,
    expiredTitle: `${item[0]?.toUpperCase()}${item.slice(1)} access check expired`,
    expiredDescription: `Content is hidden. Refresh your Atlassian access, then check ${items} again.`,
    expiredAction: `Check ${items} again`,
    itemNoun: item,
    accessProvider: 'Atlassian',
    historicalProvider: name,
  };
}

function SourceRow({
  workspaceId,
  api,
  source,
  disabled,
  changed,
  checkStatus,
}: {
  workspaceId: string;
  api: AtlassianKnowledgeApi;
  source: AtlassianSource;
  disabled: boolean;
  changed: () => Promise<void>;
  checkStatus: () => Promise<void>;
}) {
  const { auto } = useAutoReview(workspaceId);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [showDocuments, setShowDocuments] = useState(false);
  const refresh = useAccessRefresh({
    sourceId: source.sourceId,
    refreshSource: api.refresh,
    isAuthError: error => error instanceof AtlassianKnowledgeError && [401, 403, 404].includes(error.status),
    concealKeys: atlassianConcealKeys,
    changed,
  });
  const command = useCommand<ManageAtlassian, AtlassianSource>(
    (input, signal) => api.manage(source.sourceId, input, signal),
    async () => {
      setConfirmRemove(false);
      await changed();
    },
    atlassianConcealKeys,
  );
  const busy = command.state.kind === 'sending';
  const locked = disabled || command.locked || refresh.state.kind === 'loading';
  const blocked = source.targets?.filter(target => target.state === 'unavailable') ?? [];
  const items = itemNames[source.product][1];
  const attention = blocked.length > 0 || (source.counts?.failed ?? 0) > 0;
  const manage = (action: ManageAtlassian['action']) => {
    if (!locked) void command.send({ commandId: crypto.randomUUID(), action });
  };
  return (
    <li aria-label={source.title} className="space-y-3 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="flex min-w-0 flex-1 basis-56 items-center gap-3">
          <BrandIcon brand={source.product} size="sm" />
          <div className="min-w-0">
            <h4 className="break-words text-sm font-medium">{source.title}</h4>
            <p className="text-xs text-muted-foreground">
              {[
                source.targets
                  ?.map(
                    target =>
                      `${target.key ?? targetKinds[target.kind]}${target.descendants ? ' and child pages' : ''}`,
                  )
                  .join(', '),
                source.selection &&
                  (source.memberIds.length === 1
                    ? 'Only the owner can search'
                    : `${source.memberIds.length} people can search, including the owner`),
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          </div>
        </div>
        <div className="w-full sm:w-48">
          {source.counts && source.counts.total > 0 ? (
            <div>
              <Progress
                value={Math.floor((source.counts.ready / source.counts.total) * 100)}
                aria-label={`${source.title} ${items} ready`}
                getAriaValueText={() => `${source.counts?.ready} of ${source.counts?.total} ${items} ready`}
              >
                <ProgressLabel>
                  <span className="text-xs font-normal tabular-nums text-muted-foreground">
                    {source.counts.ready.toLocaleString()} of {source.counts.total.toLocaleString()} {items}
                    {source.counts.failed > 0 && (
                      <span className="text-destructive"> · {source.counts.failed.toLocaleString()} failed</span>
                    )}
                  </span>
                </ProgressLabel>
              </Progress>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">No {items} counted yet</p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <div className="flex sm:w-32 sm:justify-end">
            {source.state !== 'active' ? (
              <Badge variant="outline">{knowledgeStateLabel(source.state)}</Badge>
            ) : (
              <Badge variant={source.syncState === 'failed' || attention ? 'warning' : 'secondary'}>
                {source.syncState === 'ready' && attention ? 'Needs attention' : knowledgeSyncLabels[source.syncState]}
              </Badge>
            )}
          </div>
          <Button
            variant="outline"
            size="sm"
            aria-expanded={showDocuments}
            disabled={disabled || source.state !== 'active'}
            onClick={() => setShowDocuments(value => !value)}
          >
            {showDocuments ? `Hide ${items}` : `View ${items}`}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="outline"
                  size="icon-sm"
                  aria-label={`More actions for ${source.title}`}
                  disabled={locked && refresh.state.kind !== 'loading'}
                />
              }
            >
              <MoreIcon aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuGroup>
                <DropdownMenuItem
                  disabled={locked || source.state !== 'active'}
                  onClick={() => void refresh.run(locked)}
                >
                  {refresh.state.kind === 'error' ? 'Retry access refresh' : 'Refresh my access'}
                </DropdownMenuItem>
                {source.canManage && source.state === 'active' && (
                  <DropdownMenuItem disabled={locked} onClick={() => manage('pause')}>
                    Pause source
                  </DropdownMenuItem>
                )}
                {source.canManage && source.state === 'paused' && (
                  <DropdownMenuItem disabled={locked} onClick={() => manage('resume')}>
                    Resume source
                  </DropdownMenuItem>
                )}
                {source.canManage && (source.syncState === 'failed' || attention) && (
                  <DropdownMenuItem disabled={locked} onClick={() => manage('retry')}>
                    Retry source
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
              {source.canManage && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    disabled={locked}
                    onClick={() => (auto ? manage('remove') : setConfirmRemove(true))}
                  >
                    Remove source
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {blocked.map(target => (
        <p key={`${target.kind}:${target.id}`} className="text-sm text-warning">
          {targetKinds[target.kind]} {target.key ?? target.title} is blocked.{' '}
          {target.failure
            ? (targetFailures[target.failure] ??
              'Permissions for this selection cannot be verified. Its content stays hidden.')
            : ''}
        </p>
      ))}
      {(source.failure || (source.counts?.failed ?? 0) > 0) && (
        <Alert variant="destructive">
          <AlertDescription>
            {source.failure
              ? (sourceFailures[source.failure] ??
                'Source processing failed. Coverage may be incomplete. Check the Atlassian account, then retry the source.')
              : `Some ${items} could not be imported. Coverage is incomplete.`}
          </AlertDescription>
        </Alert>
      )}
      {!source.canManage && (
        <p className="text-sm text-muted-foreground">Only the source owner can pause, resume, retry, or remove it.</p>
      )}
      {refresh.state.kind === 'loading' && (
        <p role="status" className="text-sm text-muted-foreground">
          Refreshing your access…
        </p>
      )}
      <KnowledgeSourceRowFooter
        workspaceId={workspaceId}
        sourceId={source.sourceId}
        active={source.state === 'active'}
        canManage={source.canManage}
        showDocuments={showDocuments}
        documents={
          <KnowledgeSourceDocuments
            sourceKeys={atlassianSourceKeys}
            sourceId={source.sourceId}
            load={api.documents}
            downloadOriginal={api.original}
            statusLabels={statusLabels}
            documentFailures={documentFailures}
            labels={atlassianDocumentLabels(source.product)}
          />
        }
        busy={busy}
        disabled={disabled}
        locked={locked}
        refresh={refresh.state}
        refreshUnit={items}
        refreshErrorMessage="Could not refresh your access. No current authorization is confirmed. Check your Atlassian account, then retry."
        commandState={command.state}
        commandRetry={command.retry}
        checkStatus={checkStatus}
        confirmRemove={confirmRemove}
        setConfirmRemove={setConfirmRemove}
        removeMessage={`Remove this selection from Knowledge? Selected readers will lose access to its Knowledge content. The content stays in ${productNames[source.product]}.`}
        onConfirmRemove={() => manage('remove')}
      />
    </li>
  );
}

export function AtlassianKnowledgeSources({
  workspaceId,
  product,
}: {
  workspaceId: string;
  product: AtlassianProduct;
}) {
  const api = useMemo(() => atlassianKnowledgeApi(workspaceId), [workspaceId]);
  const { change } = useFeatureChanges();
  const [selecting, setSelecting] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const name = productNames[product];
  const sources = useFeatureRead({
    key: [...atlassianSourceKeys, 'list'],
    load: api.list,
    staleTime: 0,
    pollWhile: data =>
      data.items.some(source => source.state === 'active' && ['queued', 'syncing'].includes(source.syncState)),
    maxChecks: 15,
  });
  const changed = async () => {
    await Promise.all([
      change({ keys: [[...atlassianSourceKeys, 'list']] }),
      change({ kind: 'conceal', keys: [[...atlassianSourceKeys, 'documents']] }),
    ]);
  };
  const visibleSources =
    sources.state.kind === 'ready'
      ? sources.state.data.items.filter(source => source.state !== 'removed' && source.product === product)
      : [];
  const close = () => {
    setSelecting(false);
    heading.current?.focus();
  };
  return (
    <section aria-label={`${name} knowledge sources`} className="space-y-4 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 ref={heading} tabIndex={-1} className="text-base font-medium">
          {name} knowledge sources
        </h3>
        <Button
          variant="outline"
          disabled={selecting}
          onClick={() => {
            setSelecting(true);
            setSaved(null);
          }}
        >
          Select {name} content
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        Make selected {product === 'jira' ? 'Jira projects' : 'Confluence spaces and pages'} searchable as workspace
        knowledge. Import uses your own Atlassian account, and each reader must still be able to view an{' '}
        {itemNames[product][0]} in {name} to see it. Search checks each {itemNames[product][0]} against your own
        Atlassian access, at most five minutes old, before showing it.
      </p>
      {saved && (
        <p role="status" className="text-sm">
          {saved} was saved. Import continues in the background when you leave this page.
        </p>
      )}
      {selecting && (
        <AtlassianSelectionForm
          api={api}
          product={product}
          onClose={close}
          onSaved={async source => {
            setSaved(source.title);
            close();
            await changed();
          }}
        />
      )}
      {sources.state.kind === 'ready' ? (
        <>
          {sources.state.error && (
            <KnowledgeSourceListError
              refreshing={sources.state.refreshing}
              refresh={sources.refresh}
              retryLabel={`Retry loading ${name} sources`}
            />
          )}
          {!visibleSources.length ? (
            <StatePanel
              kind="empty"
              heading="h3"
              title={`No ${name} sources selected`}
              description={
                product === 'jira'
                  ? 'Choose projects to make their issues searchable.'
                  : 'Choose spaces or pages to make them searchable.'
              }
            />
          ) : (
            <ul aria-label={`${name} sources`} className="divide-y rounded-lg border">
              {visibleSources.map(source => (
                <SourceRow
                  key={source.sourceId}
                  workspaceId={workspaceId}
                  api={api}
                  source={source}
                  disabled={sources.state.kind !== 'ready' || !!sources.state.error || sources.state.refreshing}
                  changed={changed}
                  checkStatus={sources.refresh}
                />
              ))}
            </ul>
          )}
        </>
      ) : (
        <ReadResult state={sources.state} retry={sources.refresh} label={`${name} sources`}>
          {() => null}
        </ReadResult>
      )}
      {sources.delayed && (
        <KnowledgeSourceDelayedBanner
          refreshing={sources.state.kind === 'ready' && sources.state.refreshing}
          refresh={sources.refresh}
          provider={name}
        />
      )}
    </section>
  );
}
