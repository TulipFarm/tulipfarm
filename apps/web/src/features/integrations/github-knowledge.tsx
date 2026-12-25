import { useMemo, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandIcon } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import { Card, CardContent } from '@tulipfarm/sprout/card';
import { useFeatureChanges, useFeatureRead } from '@/lib/query';
import { useGitHubAccounts } from './queries';
import { GitHubSelectionForm } from './github-knowledge-selection';
import { describeGitHubContent, githubKindLabels } from './github-knowledge-content';
import { GitHubSourceSettings } from './github-knowledge-source-settings';
import {
  GitHubKnowledgeError,
  githubConcealKeys,
  githubKnowledgeErrorMessages,
  githubKnowledgeApi,
  githubSourceKeys,
  type ManageGitHub,
  type GitHubKind,
  type GitHubKnowledgeApi,
  type GitHubSource,
} from './github-knowledge-api';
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
import { PrivateMark } from '@/components/private-mark';
import { useAutoReview } from '@/features/settings/use-auto-review';

const statusLabels = {
  queued: 'Queued for import',
  parsing: 'Reading item',
  ready: 'Searchable',
  failed: 'Import failed',
  'ocr-unavailable': 'Not searchable',
} as const;

const repositoryFailures: Record<string, string> = {
  forbidden:
    'The source owner can no longer read this repository in GitHub. It may have been made private, transferred or deleted, or the TulipFarm GitHub App may not be installed on it. Ask an organization owner to install the App on it. Its content stays hidden until access returns; other repositories keep syncing.',
  'insufficient-scope':
    'The connected GitHub account cannot read this repository. Ask an organization owner to install the TulipFarm GitHub App on it, then retry.',
  transient: 'GitHub kept failing for this repository. Other repositories kept syncing; the next sync retries it.',
};
const missingContent = (kinds: GitHubKind[]) => kinds.map(kind => githubKindLabels[kind].short).join(', ');
const sourceFailures: Record<string, string> = {
  ...stripProviderErrorPrefix(githubKnowledgeErrorMessages, /^github-/),
  'not-linked': 'The source owner must reconnect the same GitHub account, then retry this source.',
  'invalid-cursor': 'GitHub changed the listing. The next sync starts a full reconciliation without deleting anything.',
  transient: 'GitHub was temporarily unavailable for some repositories or items. The next sync retries them.',
  'rate-limited': 'GitHub rate limit reached. Sync is paused and resumes where it stopped when the limit resets.',
};
const documentFailures: Record<string, string> = {
  'too-large': 'This part is larger than the 1 MB Knowledge limit and is not searchable.',
  unsupported: 'This part of the file is binary. Its path and details are indexed in its first part.',
  'source-changed': 'The item changed during import. The next sync imports the latest version.',
  'resource-limited': 'This item exceeds the Knowledge limit.',
  transient: 'GitHub failed to return this item. The next sync retries it.',
};
const githubDocumentLabels = {
  sectionAriaLabel: 'GitHub import details',
  readLabel: 'GitHub items',
  emptyTitle: 'No authorized items on this page',
  emptyDescription: 'Import may still be running. Refresh your GitHub access to check which items you can read.',
  pagesAriaLabel: 'GitHub item pages',
  previousLabel: 'Previous GitHub items',
  nextLabel: 'Next GitHub items',
  recheckLabel: 'Check GitHub items again',
  expiredTitle: 'Item access check expired',
  expiredDescription: 'Content is hidden. Refresh your GitHub access, then check items again.',
  expiredAction: 'Check items again',
  itemNoun: 'item',
  accessProvider: 'GitHub',
  historicalProvider: 'GitHub',
};

function GitHubSourceRow({
  workspaceId,
  api,
  source,
  disabled,
  changed,
  checkStatus,
  onReconnect,
  accountBusy,
}: {
  workspaceId: string;
  api: GitHubKnowledgeApi;
  source: GitHubSource;
  disabled: boolean;
  changed: () => Promise<void>;
  checkStatus: () => Promise<void>;
  onReconnect?: ((id: string) => void) | undefined;
  accountBusy: boolean;
}) {
  const { auto } = useAutoReview(workspaceId);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [showDocuments, setShowDocuments] = useState(false);
  const [editing, setEditing] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const refresh = useAccessRefresh({
    sourceId: source.sourceId,
    refreshSource: api.refresh,
    isAuthError: error => error instanceof GitHubKnowledgeError && [401, 403, 404].includes(error.status),
    concealKeys: githubConcealKeys,
    changed,
  });
  const command = useCommand<ManageGitHub, GitHubSource>(
    (input, signal) => api.manage(source.sourceId, input, signal),
    async () => {
      setConfirmRemove(false);
      await changed();
    },
    githubConcealKeys,
  );
  const busy = command.state.kind === 'sending';
  const locked = disabled || command.locked || refresh.state.kind === 'loading';
  const blocked =
    source.repositories?.filter(
      repository => repository.status === 'needs-permission' || repository.status === 'access-lost',
    ) ?? [];
  const reconnect = source.connection === 'reconnect-required' && source.state !== 'removed';
  const repositoryCounts = source.repositoryCounts;
  const excludedCount = source.repositories?.filter(repository => repository.excluded && !repository.fork).length ?? 0;
  const listed = showAll ? source.repositories : source.repositories?.slice(0, 20);
  const manage = (action: ManageGitHub['action']) => {
    if (!locked) void command.send({ commandId: crypto.randomUUID(), action });
  };
  return (
    <li aria-label={source.title} className="space-y-3 p-4">
      <div className="flex flex-wrap items-start gap-3">
        <BrandIcon brand="github" size="sm" />
        <div className="min-w-0 flex-1 basis-48">
          <h4 className="break-words text-base font-medium">{source.title}</h4>
          {source.selection && (
            <>
              <p className="text-sm text-muted-foreground">
                {source.selection.scope === 'all'
                  ? 'All repositories except forks, including new ones'
                  : `${source.selection.repositories.length} chosen ${source.selection.repositories.length === 1 ? 'repository' : 'repositories'}`}
                {excludedCount > 0 && ` · ${excludedCount} excluded`} · {describeGitHubContent(source.selection)}
              </p>
              <p className="text-sm text-muted-foreground">
                {source.memberIds.length} selected {source.memberIds.length === 1 ? 'member' : 'members'}, including the
                owner
              </p>
            </>
          )}
        </div>
        <Badge
          variant={
            reconnect || source.syncState === 'failed' || blocked.length > 0 || (source.counts?.failed ?? 0) > 0
              ? 'warning'
              : 'secondary'
          }
        >
          {knowledgeSyncLabels[source.syncState]}
        </Badge>
        {source.state !== 'active' && <Badge variant="outline">{knowledgeStateLabel(source.state)}</Badge>}
      </div>
      {reconnect && (
        <Alert variant="destructive">
          <AlertDescription>
            <span className="block">
              GitHub access for this source needs to be reconnected. Knowledge from it may be out of date until{' '}
              {source.canManage ? 'you reconnect' : 'the source owner reconnects'} the GitHub account.
            </span>
            {source.canManage && source.accountId && onReconnect && (
              <span className="mt-2 block">
                <Button
                  variant="outline"
                  disabled={accountBusy}
                  onClick={() => source.accountId && onReconnect(source.accountId)}
                >
                  Reconnect GitHub
                </Button>
              </span>
            )}
          </AlertDescription>
        </Alert>
      )}
      {repositoryCounts && (repositoryCounts.needsPermission > 0 || repositoryCounts.accessLost > 0) && (
        <p className="text-sm tabular-nums" aria-label="Repository access summary">
          {repositoryCounts.active} active
          {repositoryCounts.needsPermission > 0 && ` · ${repositoryCounts.needsPermission} need permission`}
          {repositoryCounts.accessLost > 0 && ` · ${repositoryCounts.accessLost} access lost`}
          {repositoryCounts.excluded > 0 && ` · ${repositoryCounts.excluded} excluded`}
          {repositoryCounts.indexedElsewhere > 0 && ` · ${repositoryCounts.indexedElsewhere} indexed by another source`}
        </p>
      )}
      {source.counts && (
        <p className="text-sm tabular-nums">
          {source.counts.ready} ready · {source.counts.failed} failed · {source.counts.total} items discovered
        </p>
      )}
      {source.repositories && (
        <ul aria-label="Selected repositories" className="space-y-1 text-sm">
          {listed?.map(repository => (
            <li key={repository.repositoryId} className="flex flex-wrap items-center gap-2">
              <span className="break-all">{repository.fullName}</span>
              {repository.visibility !== 'public' && (
                <PrivateMark label={repository.visibility === 'private' ? 'Private' : 'Internal'} />
              )}
              {repository.status === 'excluded' ? (
                <Badge variant="outline">Excluded</Badge>
              ) : repository.status === 'needs-permission' ? (
                <Badge variant="warning">Needs permission</Badge>
              ) : repository.status === 'access-lost' ? (
                <Badge variant="warning">Access lost</Badge>
              ) : repository.status === 'indexed-elsewhere' ? (
                <Badge variant="outline">Indexed by {repository.indexedBy?.title ?? 'another source'}</Badge>
              ) : (
                <Badge variant="secondary">Active</Badge>
              )}
              {repository.status === 'needs-permission' && (
                <span className="w-full text-muted-foreground">
                  {repository.failure
                    ? (repositoryFailures[repository.failure] ??
                      'The connected GitHub account cannot read this repository. Grant access in GitHub, then retry.')
                    : `The connected GitHub account cannot read ${missingContent(repository.missingKinds)} in this repository. Grant access in GitHub, then retry. Other content keeps syncing.`}
                </span>
              )}
              {repository.status === 'access-lost' && (
                <span className="w-full text-muted-foreground">
                  {(repository.failure && repositoryFailures[repository.failure]) ??
                    'Permissions for this repository cannot be verified. Its content stays hidden until access returns.'}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {source.repositories && source.repositories.length > 20 && (
        <Button variant="ghost" size="sm" onClick={() => setShowAll(value => !value)}>
          {showAll ? 'Show fewer repositories' : `Show all ${source.repositories.length} repositories`}
        </Button>
      )}
      {(source.failure || (source.counts?.failed ?? 0) > 0) && (
        <Alert variant="destructive">
          <AlertDescription>
            {source.failure
              ? (sourceFailures[source.failure] ??
                'Source processing failed. Coverage may be incomplete. Check the GitHub account, then retry the source.')
              : 'Some items could not be imported. Coverage is incomplete.'}
          </AlertDescription>
        </Alert>
      )}
      <p className="text-sm text-muted-foreground">
        Sync readiness does not confirm your own GitHub access. Search and evidence require a repository access check
        through your own connected GitHub account within the last five minutes.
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
            {source.selection && source.state !== 'removed' && (
              <Button variant="outline" disabled={locked} onClick={() => setEditing(value => !value)}>
                {editing ? 'Close settings' : 'Edit settings'}
              </Button>
            )}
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
            {(source.syncState === 'failed' || blocked.length > 0 || (source.counts?.failed ?? 0) > 0) && (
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
        <p className="text-sm text-muted-foreground">
          Only the source owner can change settings, pause, resume, retry, or remove it.
        </p>
      )}
      {editing && source.selection && (
        <GitHubSourceSettings
          api={api}
          source={{ ...source, selection: source.selection }}
          onClose={() => setEditing(false)}
          onSaved={async () => {
            setEditing(false);
            await changed();
          }}
        />
      )}
      <KnowledgeSourceRowFooter
        workspaceId={workspaceId}
        sourceId={source.sourceId}
        active={source.state === 'active'}
        canManage={source.canManage}
        showDocuments={showDocuments}
        documents={
          <KnowledgeSourceDocuments
            sourceKeys={githubSourceKeys}
            sourceId={source.sourceId}
            load={api.documents}
            downloadOriginal={api.original}
            statusLabels={statusLabels}
            documentFailures={documentFailures}
            labels={githubDocumentLabels}
          />
        }
        busy={busy}
        disabled={disabled}
        locked={locked}
        refresh={refresh.state}
        refreshUnit="repositories"
        refreshErrorMessage="Could not refresh your access. No current authorization is confirmed. Check your GitHub account and repository access, then retry."
        commandState={command.state}
        commandRetry={command.retry}
        checkStatus={checkStatus}
        confirmRemove={confirmRemove}
        setConfirmRemove={setConfirmRemove}
        removeMessage="Remove this selection from Knowledge? Selected readers will lose access to its Knowledge content. The content stays in GitHub."
        onConfirmRemove={() => manage('remove')}
      />
    </li>
  );
}

export function GitHubKnowledgeSources({
  workspaceId,
  onReconnect,
  accountBusy = false,
  footerTarget,
}: {
  workspaceId: string;
  onReconnect?: (id: string) => void;
  accountBusy?: boolean;
  footerTarget: HTMLElement | null;
}) {
  const api = useMemo(() => githubKnowledgeApi(workspaceId), [workspaceId]);
  const { change } = useFeatureChanges();
  const accounts = useGitHubAccounts(workspaceId);
  const [selecting, setSelecting] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const sources = useFeatureRead({
    key: [...githubSourceKeys, 'list'],
    load: api.list,
    staleTime: 0,
    pollWhile: data =>
      data.items.some(source => source.state === 'active' && ['queued', 'syncing'].includes(source.syncState)),
    maxChecks: 15,
  });
  const changed = async () => {
    await Promise.all([
      change({ keys: [[...githubSourceKeys, 'list']] }),
      change({ kind: 'conceal', keys: [[...githubSourceKeys, 'documents']] }),
    ]);
  };
  const visibleSources =
    sources.state.kind === 'ready' ? sources.state.data.items.filter(source => source.state !== 'removed') : [];
  const active =
    accounts.state.kind === 'ready' && !accounts.state.error
      ? accounts.state.data.accounts.filter(account => account.state === 'active' && account.identity)
      : [];
  const accountsChecked = accounts.state.kind === 'ready' && !accounts.state.error;
  const close = () => {
    setSelecting(false);
    heading.current?.focus();
  };
  return (
    <section aria-label="GitHub knowledge sources">
      <Card surface="raised">
        <CardContent>
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 ref={heading} tabIndex={-1} className="text-lg font-medium text-foreground">
                {selecting ? 'Add repositories' : 'Repositories in Knowledge'}
              </h3>
              {!selecting && visibleSources.length > 0 && (
                <Button
                  disabled={!active.length}
                  onClick={() => {
                    setSelecting(true);
                    setSaved(null);
                  }}
                >
                  Add repositories
                </Button>
              )}
            </div>
            {!selecting && (
              <p className="max-w-prose text-sm text-muted-foreground">
                Connecting a GitHub account indexes every repository it can read except forks, with all content and full
                history. New repositories are added automatically. To index a fork, use Add repositories and choose it.
                Use Edit settings on a source to leave out repositories, content types or file paths.
              </p>
            )}
            {accountsChecked && !active.length && (
              <p className="text-sm text-muted-foreground">Connect a GitHub account above to select repositories.</p>
            )}
            {saved && (
              <p role="status" className="text-sm">
                {saved} was saved. Import continues in the background when you leave this page.
              </p>
            )}
            {selecting && active.length > 0 && (
              <GitHubSelectionForm
                api={api}
                accounts={active}
                onReconnect={onReconnect}
                accountBusy={accountBusy}
                installUrl={accounts.state.kind === 'ready' ? accounts.state.data.installUrl : null}
                footerTarget={footerTarget}
                onClose={close}
                onSaved={async source => {
                  await changed();
                  setSaved(source.title);
                  close();
                }}
              />
            )}
            {sources.state.kind === 'ready' ? (
              <>
                {sources.state.error && (
                  <KnowledgeSourceListError
                    refreshing={sources.state.refreshing}
                    refresh={sources.refresh}
                    retryLabel="Retry loading GitHub sources"
                  />
                )}
                {!visibleSources.length ? (
                  !selecting &&
                  !sources.state.error && (
                    <div className="space-y-3 border-t border-foreground/10 pt-4">
                      <p className="text-sm font-medium text-foreground">No repositories imported yet</p>
                      <p className="text-sm text-muted-foreground">
                        {active.length
                          ? 'Indexing starts automatically for connected accounts. You can also add a source now and choose who can see the content.'
                          : 'Connect a GitHub account to index its repositories.'}
                      </p>
                      <Button
                        disabled={!active.length}
                        onClick={() => {
                          setSelecting(true);
                          setSaved(null);
                        }}
                      >
                        Add repositories
                      </Button>
                    </div>
                  )
                ) : (
                  <section aria-label="Existing imports" className="space-y-3">
                    {selecting && <h4 className="text-sm font-medium">Existing imports</h4>}
                    <ul className="divide-y rounded-lg border">
                      {visibleSources.map(source => (
                        <GitHubSourceRow
                          key={source.sourceId}
                          workspaceId={workspaceId}
                          api={api}
                          source={source}
                          disabled={sources.state.kind !== 'ready' || !!sources.state.error || sources.state.refreshing}
                          changed={changed}
                          checkStatus={sources.refresh}
                          onReconnect={onReconnect}
                          accountBusy={accountBusy}
                        />
                      ))}
                    </ul>
                  </section>
                )}
              </>
            ) : (
              <ReadResult state={sources.state} retry={sources.refresh} label="GitHub sources">
                {() => null}
              </ReadResult>
            )}
            {sources.delayed && (
              <KnowledgeSourceDelayedBanner
                refreshing={sources.state.kind === 'ready' && sources.state.refreshing}
                refresh={sources.refresh}
                provider="GitHub"
              />
            )}
          </div>
        </CardContent>
      </Card>
    </section>
  );
}
