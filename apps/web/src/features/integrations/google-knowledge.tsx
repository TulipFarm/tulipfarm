import { useMemo, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandIcon } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { useFeatureChanges, useFeatureRead } from '@/lib/query';
import { GoogleSelectionForm } from './google-knowledge-selection';
import {
  GoogleKnowledgeError,
  googleConcealKeys,
  googleErrorMessages,
  googleKnowledgeApi,
  googleSourceKeys,
  type GoogleKind,
  type GoogleKnowledgeApi,
  type GoogleSource,
  type ManageGoogle,
} from './google-knowledge-api';
import {
  KnowledgeSourceDelayedBanner,
  KnowledgeSourceDocuments,
  KnowledgeSourceListError,
  KnowledgeSourceRowFooter,
  knowledgeStateLabel,
  knowledgeSyncLabels,
  stripProviderErrorPrefix,
  useAccessRefresh,
} from './knowledge-provider-ui';
import { ReadResult, useCommand } from './slack-knowledge-shared';
import { useAutoReview } from '@/features/settings/use-auto-review';

const statusLabels = {
  queued: 'Queued for import',
  parsing: 'Reading file',
  ready: 'Searchable',
  failed: 'Import failed',
  'ocr-unavailable': 'Scanned file, not searchable',
} as const;
const sourceFailures: Record<string, string> = {
  ...stripProviderErrorPrefix(googleErrorMessages, /^google-/),
  'not-linked': 'The source owner must reconnect their Google account, then retry this source.',
  'incomplete-search': 'Google returned incomplete coverage. The next sync retries without deleting anything.',
  'invalid-cursor': 'Google reset its listing. The next sync starts a full reconciliation without deleting anything.',
  transient: 'Google was temporarily unavailable. The next sync retries automatically.',
  quota: 'This source exceeds the Knowledge limit. Choose a smaller folder.',
};
const documentFailures: Record<string, string> = {
  unsupported: 'This file type is not supported.',
  'resource-key-required': 'Google requires a resource key for this file, so it cannot be imported.',
  restricted: 'The file owner restricts downloads, so it cannot be imported.',
  'source-changed': 'The file changed during import. The next sync imports the latest version.',
  'ocr-unavailable': 'This looks like a scanned file. Text recognition is not available yet.',
};
const googleDocumentLabels = {
  sectionAriaLabel: 'Google import details',
  readLabel: 'Google files',
  emptyTitle: 'No authorized files on this page',
  emptyDescription: 'Import may still be running. Refresh your Google access to check which files you can read.',
  pagesAriaLabel: 'Google file pages',
  previousLabel: 'Previous files',
  nextLabel: 'Next files',
  recheckLabel: 'Check Google files again',
  expiredTitle: 'File access check expired',
  expiredDescription: 'Content is hidden. Refresh your Google access, then check files again.',
  expiredAction: 'Check files again',
};

function GoogleSourceRow({
  workspaceId,
  api,
  source,
  disabled,
  changed,
  checkStatus,
}: {
  workspaceId: string;
  api: GoogleKnowledgeApi;
  source: GoogleSource;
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
    isAuthError: error => error instanceof GoogleKnowledgeError && [401, 403, 404].includes(error.status),
    concealKeys: googleConcealKeys,
    changed,
  });
  const command = useCommand<ManageGoogle, GoogleSource>(
    (input, signal) => api.manage(source.sourceId, input, signal),
    async () => {
      setConfirmRemove(false);
      await changed();
    },
    googleConcealKeys,
  );
  const busy = command.state.kind === 'sending';
  const locked = disabled || command.locked || refresh.state.kind === 'loading';
  const manage = (action: ManageGoogle['action']) => {
    if (!locked) void command.send({ commandId: crypto.randomUUID(), action });
  };
  const scope = source.selection
    ? source.selection.kind === 'gmail'
      ? `Gmail · ${source.selection.after} to ${source.selection.before} UTC`
      : source.selection.kind === 'shared-drive'
        ? 'Shared drive'
        : source.selection.kind === 'drive-all'
          ? 'All Drive files'
          : 'Drive folder'
    : null;
  return (
    <li aria-label={source.title} className="space-y-3 p-4">
      <div className="flex flex-wrap items-start gap-3">
        <BrandIcon brand={source.selection?.kind === 'gmail' ? 'gmail' : 'google-drive'} size="sm" />
        <div className="min-w-0 flex-1 basis-48">
          <h4 className="break-words text-base font-medium">{source.title}</h4>
          {scope && (
            <p className="text-sm text-muted-foreground">
              {scope} ·{' '}
              {source.selection?.kind === 'gmail'
                ? 'Private to you'
                : `${source.memberIds.length} ${source.memberIds.length === 1 ? 'reader' : 'readers'}, including the owner`}
            </p>
          )}
        </div>
        <Badge variant={source.syncState === 'failed' || (source.counts?.failed ?? 0) > 0 ? 'warning' : 'secondary'}>
          {knowledgeSyncLabels[source.syncState]}
        </Badge>
        {source.state !== 'active' && <Badge variant="outline">{knowledgeStateLabel(source.state)}</Badge>}
      </div>
      {source.counts && (
        <p className="text-sm tabular-nums">
          {source.counts.ready} searchable · {source.counts.failed} failed · {source.counts.total} discovered
        </p>
      )}
      {(source.failure || (source.counts?.failed ?? 0) > 0) && (
        <Alert variant="destructive">
          <AlertDescription>
            {source.failure
              ? (sourceFailures[source.failure] ??
                'Source processing failed. Coverage may be incomplete. Check the Google integration, then retry the source.')
              : 'Some files could not be imported. Coverage is incomplete.'}
          </AlertDescription>
        </Alert>
      )}
      <p className="text-sm text-muted-foreground">
        Search and chat only use files your own Google account confirmed in the last five minutes. Sync refreshes this
        automatically for the owner.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          disabled={disabled || source.state !== 'active'}
          onClick={() => setShowDocuments(value => !value)}
        >
          {showDocuments ? 'Hide import details' : 'View import details'}
        </Button>
        <Button
          variant="outline"
          disabled={locked || source.state !== 'active'}
          aria-busy={refresh.state.kind === 'loading'}
          onClick={() => void refresh.run(locked)}
        >
          {refresh.state.kind === 'loading'
            ? 'Refreshing my access…'
            : refresh.state.kind === 'error'
              ? 'Retry access refresh'
              : 'Refresh my access'}
        </Button>
        {source.canManage && (
          <>
            {source.state === 'active' && (
              <Button variant="outline" disabled={locked} onClick={() => manage('pause')}>
                Pause source
              </Button>
            )}
            {source.state === 'paused' && (
              <Button variant="outline" disabled={locked} onClick={() => manage('resume')}>
                Resume source
              </Button>
            )}
            {(source.syncState === 'failed' || (source.counts?.failed ?? 0) > 0) && (
              <Button variant="outline" disabled={locked} onClick={() => manage('retry')}>
                Retry source
              </Button>
            )}
            <Button
              variant="ghost"
              disabled={locked}
              onClick={() => (auto ? manage('remove') : setConfirmRemove(true))}
            >
              Remove source
            </Button>
          </>
        )}
      </div>
      {!source.canManage && (
        <p className="text-sm text-muted-foreground">Only the source owner can pause, resume, retry, or remove it.</p>
      )}
      <KnowledgeSourceRowFooter
        workspaceId={workspaceId}
        sourceId={source.sourceId}
        active={source.state === 'active'}
        canManage={source.canManage}
        showDocuments={showDocuments}
        documents={
          <KnowledgeSourceDocuments
            sourceKeys={googleSourceKeys}
            sourceId={source.sourceId}
            load={api.documents}
            statusLabels={statusLabels}
            documentFailures={documentFailures}
            labels={googleDocumentLabels}
          />
        }
        busy={busy}
        disabled={disabled}
        locked={locked}
        refresh={refresh.state}
        refreshUnit="files"
        refreshErrorMessage="Could not refresh your access. No current authorization is confirmed. Check your Google integration, then retry."
        commandState={command.state}
        commandRetry={command.retry}
        checkStatus={checkStatus}
        confirmRemove={confirmRemove}
        setConfirmRemove={setConfirmRemove}
        removeMessage="Remove this selection from Knowledge? Readers lose access to its Knowledge content. The files stay in Google."
        onConfirmRemove={() => manage('remove')}
      />
    </li>
  );
}

export function GoogleKnowledgeSources({ workspaceId, kinds }: { workspaceId: string; kinds: readonly GoogleKind[] }) {
  const api = useMemo(() => googleKnowledgeApi(workspaceId), [workspaceId]);
  const { change } = useFeatureChanges();
  const [selecting, setSelecting] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const gmail = kinds.includes('gmail');
  const sources = useFeatureRead({
    key: [...googleSourceKeys, 'list'],
    load: api.list,
    staleTime: 0,
    pollWhile: data =>
      data.items.some(source => source.state === 'active' && ['queued', 'syncing'].includes(source.syncState)),
    maxChecks: 15,
  });
  const changed = async () => {
    await Promise.all([
      change({ keys: [[...googleSourceKeys, 'list']] }),
      change({ kind: 'conceal', keys: [[...googleSourceKeys, 'documents']] }),
    ]);
  };
  const visibleSources =
    sources.state.kind === 'ready'
      ? sources.state.data.items.filter(
          source => source.state !== 'removed' && (source.selection === null || kinds.includes(source.selection.kind)),
        )
      : [];
  const close = () => {
    setSelecting(false);
    heading.current?.focus();
  };
  const noun = gmail ? 'Gmail' : 'Google Drive';
  return (
    <section aria-label={`${noun} knowledge sources`} className="space-y-4 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 ref={heading} tabIndex={-1} className="text-base font-medium">
          {noun} knowledge
        </h3>
        <Button
          variant="outline"
          disabled={selecting}
          onClick={() => {
            setSelecting(true);
            setSaved(null);
          }}
        >
          {gmail ? 'Index Gmail' : 'Index Google Drive'}
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        {gmail
          ? 'Make selected mail searchable in chat. Gmail knowledge stays private to you.'
          : 'Make your Drive files searchable in chat. Import uses your own Google account, and each reader must still have Google access to a file to see it.'}
      </p>
      {saved && (
        <p role="status" className="text-sm">
          {saved} was saved. Import continues in the background, then you can ask about it in chat.
        </p>
      )}
      {selecting && (
        <GoogleSelectionForm
          api={api}
          kinds={kinds}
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
              retryLabel="Retry loading Google sources"
            />
          )}
          {!visibleSources.length ? (
            <StatePanel
              kind="empty"
              heading="h3"
              title={`No ${noun} sources yet`}
              description={
                gmail
                  ? 'Choose a label or date range to make your mail searchable.'
                  : 'Choose My Drive, a folder, or a shared drive to make its files searchable.'
              }
            />
          ) : (
            <ul className="divide-y rounded-lg border">
              {visibleSources.map(source => (
                <GoogleSourceRow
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
        <ReadResult state={sources.state} retry={sources.refresh} label="Google sources">
          {() => null}
        </ReadResult>
      )}
      {sources.delayed && (
        <KnowledgeSourceDelayedBanner
          refreshing={sources.state.kind === 'ready' && sources.state.refreshing}
          refresh={sources.refresh}
          provider="Google"
        />
      )}
    </section>
  );
}
