import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { useFeatureChanges, useFeatureRead } from '@/lib/query';
import type { KnowledgeDocumentBase } from './knowledge-provider-api';
import { KnowledgeSourceFailures } from './knowledge-source-failures';
import { CommandFeedback, ReadResult, useExpired } from './slack-knowledge-shared';

export const knowledgeSyncLabels = {
  queued: 'Queued',
  syncing: 'Syncing',
  ready: 'Sync complete',
  failed: 'Sync failed',
} as const;

export function knowledgeStateLabel(state: 'active' | 'paused' | 'disconnected' | 'removed') {
  return state === 'paused' ? 'Paused' : state === 'disconnected' ? 'Disconnected' : 'Removed';
}

export function stripProviderErrorPrefix(messages: Record<string, string>, prefix: RegExp): Record<string, string> {
  return Object.fromEntries(Object.entries(messages).map(([code, message]) => [code.replace(prefix, ''), message]));
}

export type AccessRefreshState =
  | { kind: 'idle' | 'loading' }
  | { kind: 'done'; refreshed: number; unavailable: number }
  | { kind: 'error' };

export function useAccessRefresh({
  sourceId,
  refreshSource,
  isAuthError,
  concealKeys,
  changed,
}: {
  sourceId: string;
  refreshSource: (sourceId: string, signal: AbortSignal) => Promise<{ refreshed: number; unavailable: number }>;
  isAuthError: (error: unknown) => boolean;
  concealKeys: readonly (readonly unknown[])[];
  changed: () => Promise<void>;
}) {
  const { change } = useFeatureChanges();
  const [state, setState] = useState<AccessRefreshState>({ kind: 'idle' });
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  async function run(locked: boolean) {
    if (controller.current || locked) return;
    const current = new AbortController();
    controller.current = current;
    setState({ kind: 'loading' });
    try {
      const result = await refreshSource(sourceId, current.signal);
      if (current.signal.aborted) return;
      setState({ kind: 'done', refreshed: result.refreshed, unavailable: result.unavailable });
      await changed();
    } catch (error) {
      if (!current.signal.aborted) {
        setState({ kind: 'error' });
        if (isAuthError(error)) await change({ kind: 'conceal', keys: concealKeys });
        else await changed();
      }
    } finally {
      if (controller.current === current) controller.current = null;
    }
  }

  return { state, run };
}

type DownloadableDocument = KnowledgeDocumentBase & { historical?: boolean };

export function OriginalDownload({
  downloadOriginal,
  document,
  itemNoun,
  accessProvider,
}: {
  downloadOriginal: (
    documentId: string,
    revisionId: string,
    signal: AbortSignal,
  ) => Promise<{ blob: Blob; filename: string }>;
  document: DownloadableDocument;
  itemNoun: string;
  accessProvider: string;
}) {
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');
  const controller = useRef<AbortController | null>(null);
  const noun = document.historical ? 'earlier version' : itemNoun;
  useEffect(() => () => controller.current?.abort(), []);
  async function download() {
    if (controller.current || Date.parse(document.validUntil) <= Date.now()) return;
    const current = new AbortController();
    controller.current = current;
    setState('loading');
    try {
      const result = await downloadOriginal(document.documentId, document.revisionId, current.signal);
      if (current.signal.aborted || Date.parse(document.validUntil) <= Date.now()) return;
      const url = URL.createObjectURL(result.blob);
      const link = window.document.createElement('a');
      link.href = url;
      link.download = result.filename;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setState('idle');
    } catch {
      if (!current.signal.aborted) setState('error');
    } finally {
      if (controller.current === current) controller.current = null;
    }
  }
  return (
    <div className="space-y-2">
      {state === 'error' && (
        <Alert variant="destructive">
          <AlertDescription>
            Could not download the {noun}. Refresh your {accessProvider} access and try again.
          </AlertDescription>
        </Alert>
      )}
      <Button
        variant="outline"
        disabled={state === 'loading'}
        aria-busy={state === 'loading'}
        onClick={() => void download()}
      >
        {state === 'loading'
          ? `Downloading ${noun}…`
          : state === 'error'
            ? `Retry ${noun} download`
            : `Download ${noun}`}
      </Button>
    </div>
  );
}

export type KnowledgeDocumentsLabels = {
  sectionAriaLabel: string;
  readLabel: string;
  emptyTitle: string;
  emptyDescription: string;
  pagesAriaLabel: string;
  previousLabel: string;
  nextLabel: string;
  recheckLabel: string;
  expiredTitle: string;
  expiredDescription: string;
  expiredAction: string;
  itemNoun?: string;
  accessProvider?: string;
  historicalProvider?: string;
};

function KnowledgeDocumentRow({
  document,
  refresh,
  statusLabels,
  documentFailures,
  downloadOriginal,
  labels,
}: {
  document: DownloadableDocument;
  refresh: () => Promise<void>;
  statusLabels: Record<KnowledgeDocumentBase['parsing'], string>;
  documentFailures: Record<string, string>;
  downloadOriginal?:
    | ((documentId: string, revisionId: string, signal: AbortSignal) => Promise<{ blob: Blob; filename: string }>)
    | undefined;
  labels: KnowledgeDocumentsLabels;
}) {
  const expired = useExpired(document.validUntil);
  if (expired)
    return (
      <li className="py-3">
        <StatePanel kind="unavailable" heading="h3" title={labels.expiredTitle} description={labels.expiredDescription}>
          <Button variant="outline" onClick={() => void refresh()}>
            {labels.expiredAction}
          </Button>
        </StatePanel>
      </li>
    );
  return (
    <li aria-label={document.title} className={downloadOriginal ? 'space-y-3 py-3' : 'space-y-2 py-3'}>
      <h6 className="break-words text-sm font-medium">{document.title}</h6>
      <Badge variant={document.parsing === 'failed' ? 'warning' : 'secondary'}>{statusLabels[document.parsing]}</Badge>
      {document.failure && (
        <Alert variant="destructive">
          <AlertDescription>
            {documentFailures[document.failure] ?? `Import failed: ${document.failure}. Retry the source.`}
          </AlertDescription>
        </Alert>
      )}
      {document.historical && labels.itemNoun && labels.historicalProvider && (
        <p className="text-sm text-muted-foreground">
          This {labels.itemNoun} changed in {labels.historicalProvider}. Knowledge has not imported the current version,
          so this download is the earlier version.
        </p>
      )}
      {downloadOriginal && labels.itemNoun && labels.accessProvider && (
        <OriginalDownload
          downloadOriginal={downloadOriginal}
          document={document}
          itemNoun={labels.itemNoun}
          accessProvider={labels.accessProvider}
        />
      )}
    </li>
  );
}

export function KnowledgeSourceDocuments<Doc extends DownloadableDocument>({
  sourceKeys,
  sourceId,
  load,
  downloadOriginal,
  statusLabels,
  documentFailures,
  labels,
}: {
  sourceKeys: readonly string[];
  sourceId: string;
  load: (
    sourceId: string,
    cursor: string | null,
    signal: AbortSignal,
  ) => Promise<{ items: Doc[]; nextCursor: string | null }>;
  downloadOriginal?: (
    documentId: string,
    revisionId: string,
    signal: AbortSignal,
  ) => Promise<{ blob: Blob; filename: string }>;
  statusLabels: Record<KnowledgeDocumentBase['parsing'], string>;
  documentFailures: Record<string, string>;
  labels: KnowledgeDocumentsLabels;
}) {
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors.at(-1) ?? null;
  const read = useFeatureRead({
    key: [...sourceKeys, 'documents', sourceId, cursor],
    load: signal => load(sourceId, cursor, signal),
    staleTime: 0,
    pollWhile: data => data.items.some(document => document.parsing === 'queued' || document.parsing === 'parsing'),
    maxChecks: 15,
  });
  return (
    <section aria-label={labels.sectionAriaLabel} className="space-y-3 border-t pt-3">
      <h5 className="text-sm font-medium">Import details</h5>
      <ReadResult state={read.state} retry={read.refresh} label={labels.readLabel}>
        {data => (
          <>
            {!data.items.length ? (
              <StatePanel kind="empty" heading="h3" title={labels.emptyTitle} description={labels.emptyDescription} />
            ) : (
              <ul className="divide-y">
                {data.items.map(document => (
                  <KnowledgeDocumentRow
                    key={document.documentId}
                    document={document}
                    refresh={read.refresh}
                    statusLabels={statusLabels}
                    documentFailures={documentFailures}
                    downloadOriginal={downloadOriginal}
                    labels={labels}
                  />
                ))}
              </ul>
            )}
            {(cursors.length > 1 || data.nextCursor) && (
              <nav aria-label={labels.pagesAriaLabel} className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  disabled={cursors.length === 1}
                  onClick={() => setCursors(cursors.slice(0, -1))}
                >
                  {labels.previousLabel}
                </Button>
                <Button
                  variant="outline"
                  disabled={!data.nextCursor}
                  onClick={() => {
                    if (data.nextCursor) setCursors([...cursors, data.nextCursor]);
                  }}
                >
                  {labels.nextLabel}
                </Button>
              </nav>
            )}
          </>
        )}
      </ReadResult>
      <Button
        variant="outline"
        disabled={read.state.kind === 'loading' || (read.state.kind === 'ready' && read.state.refreshing)}
        onClick={() => void read.refresh()}
      >
        {labels.recheckLabel}
      </Button>
    </section>
  );
}

export function KnowledgeSourceRowFooter({
  workspaceId,
  sourceId,
  active,
  canManage,
  showDocuments,
  documents,
  busy,
  disabled,
  locked,
  refresh,
  refreshUnit,
  refreshErrorMessage,
  commandState,
  commandRetry,
  checkStatus,
  confirmRemove,
  setConfirmRemove,
  removeMessage,
  onConfirmRemove,
}: {
  workspaceId: string;
  sourceId: string;
  active: boolean;
  canManage: boolean;
  showDocuments: boolean;
  documents: ReactNode;
  busy: boolean;
  disabled: boolean;
  locked: boolean;
  refresh: AccessRefreshState;
  refreshUnit: string;
  refreshErrorMessage: string;
  commandState: { kind: string; message?: string };
  commandRetry: () => Promise<void>;
  checkStatus: () => Promise<void>;
  confirmRemove: boolean;
  setConfirmRemove: (value: boolean) => void;
  removeMessage: string;
  onConfirmRemove: () => void;
}) {
  return (
    <>
      {showDocuments && active && documents}
      {showDocuments && active && canManage && (
        <KnowledgeSourceFailures workspaceId={workspaceId} sourceId={sourceId} />
      )}
      {busy && <p role="status">Updating source…</p>}
      {refresh.kind === 'done' && (
        <p role="status" className="text-sm">
          Checked {refresh.refreshed + refresh.unavailable} {refreshUnit}: {refresh.refreshed} confirmed,{' '}
          {refresh.unavailable} unavailable to you. Access stays valid for at most five minutes.
        </p>
      )}
      {refresh.kind === 'error' && (
        <Alert variant="destructive">
          <AlertDescription>{refreshErrorMessage}</AlertDescription>
        </Alert>
      )}
      <CommandFeedback state={commandState} retry={commandRetry} />
      {(commandState.kind === 'uncertain' || commandState.kind === 'rejected') && (
        <Button variant="outline" disabled={disabled} onClick={() => void checkStatus()}>
          Check source status
        </Button>
      )}
      {confirmRemove && (
        <div className="space-y-2">
          <p>{removeMessage}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="destructive" disabled={locked} onClick={onConfirmRemove}>
              Confirm remove source
            </Button>
            <Button variant="ghost" disabled={locked} onClick={() => setConfirmRemove(false)}>
              Keep source
            </Button>
          </div>
        </div>
      )}
    </>
  );
}

export function KnowledgeSourceListError({
  refreshing,
  refresh,
  retryLabel,
}: {
  refreshing: boolean;
  refresh: () => Promise<void>;
  retryLabel: string;
}) {
  return (
    <div className="space-y-2">
      <Alert variant="destructive">
        <AlertDescription>
          Could not update source status. The last confirmed list is shown; management is paused until status is
          checked.
        </AlertDescription>
      </Alert>
      <Button variant="outline" disabled={refreshing} onClick={() => void refresh()}>
        {retryLabel}
      </Button>
    </div>
  );
}

export function KnowledgeSourceDelayedBanner({
  refreshing,
  refresh,
  provider,
}: {
  refreshing: boolean;
  refresh: () => Promise<void>;
  provider: string;
}) {
  return (
    <div className="space-y-2">
      <p role="status" className="text-sm text-muted-foreground">
        {provider} import is taking longer. Automatic checks have paused; processing continues in the background.
      </p>
      <Button variant="outline" disabled={refreshing} onClick={() => void refresh()}>
        Check {provider} imports again
      </Button>
    </div>
  );
}
