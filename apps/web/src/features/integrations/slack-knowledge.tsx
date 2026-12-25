import { useMemo, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandIcon } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { SlackChannelName, slackChannelMatches, slackListSearchFrom } from '@/components/slack-channel-name';
import { useFeatureChanges, useFeatureRead } from '@/lib/query';
import { SlackSelectionForm } from './slack-knowledge-selection';
import {
  SlackKnowledgeError,
  slackConcealKeys,
  slackErrorMessages,
  slackKnowledgeApi,
  slackSourceKeys,
  type ManageSlack,
  type SlackKnowledgeApi,
  type SlackSource,
} from './slack-knowledge-api';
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
  parsing: 'Reading thread',
  ready: 'Searchable',
  failed: 'Import failed',
  'ocr-unavailable': 'Not searchable',
} as const;

const conversationFailures: Record<string, string> = {
  archived: 'Archived in Slack. Its messages stay hidden until it is unarchived; other conversations keep syncing.',
  'not-member': 'The source owner is no longer a member. Messages stay hidden until membership is restored.',
  forbidden: 'Slack no longer shows this conversation to the source owner. It may have moved or been deleted.',
  'wrong-kind': 'This conversation changed type in Slack and no longer matches the selection.',
};
const sourceFailures: Record<string, string> = {
  ...stripProviderErrorPrefix(slackErrorMessages, /^slack-/),
  'not-linked': 'The source owner must link Slack again, then retry this source.',
  'invalid-cursor': 'Slack reset its listing. The next sync starts a full reconciliation without deleting anything.',
  transient: 'Slack was temporarily unavailable. The next sync retries automatically.',
};
const documentFailures: Record<string, string> = {
  'thread-too-large': 'This thread exceeds the 1,000-message or 1 MB limit and is not searchable.',
  'source-changed': 'The thread changed during import. The next sync imports the latest version.',
  'resource-limited': 'This thread exceeds the Knowledge limit.',
};
const slackDocumentLabels = {
  sectionAriaLabel: 'Slack import details',
  readLabel: 'Slack threads',
  emptyTitle: 'No authorized threads on this page',
  emptyDescription: 'Import may still be running. Refresh your Slack access to check which threads you can read.',
  pagesAriaLabel: 'Slack thread pages',
  previousLabel: 'Previous Slack threads',
  nextLabel: 'Next Slack threads',
  recheckLabel: 'Check Slack threads again',
  expiredTitle: 'Thread access check expired',
  expiredDescription: 'Content is hidden. Refresh your Slack access, then check threads again.',
  expiredAction: 'Check threads again',
  itemNoun: 'thread',
  accessProvider: 'Slack',
  historicalProvider: 'Slack',
};

function SlackSourceRow({
  workspaceId,
  api,
  source,
  disabled,
  changed,
  checkStatus,
}: {
  workspaceId: string;
  api: SlackKnowledgeApi;
  source: SlackSource;
  disabled: boolean;
  changed: () => Promise<void>;
  checkStatus: () => Promise<void>;
}) {
  const { auto } = useAutoReview(workspaceId);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [showDocuments, setShowDocuments] = useState(false);
  const [query, setQuery] = useState('');
  const refresh = useAccessRefresh({
    sourceId: source.sourceId,
    refreshSource: api.refresh,
    isAuthError: error => error instanceof SlackKnowledgeError && [401, 403, 404].includes(error.status),
    concealKeys: slackConcealKeys,
    changed,
  });
  const command = useCommand<ManageSlack, SlackSource>(
    (input, signal) => api.manage(source.sourceId, input, signal),
    async () => {
      setConfirmRemove(false);
      await changed();
    },
    slackConcealKeys,
  );
  const busy = command.state.kind === 'sending';
  const locked = disabled || command.locked || refresh.state.kind === 'loading';
  const blocked = source.conversations?.filter(conversation => conversation.state === 'unavailable') ?? [];
  const manage = (action: ManageSlack['action']) => {
    if (!locked) void command.send({ commandId: crypto.randomUUID(), action });
  };
  return (
    <li aria-label={source.title} className="space-y-3 p-4">
      <div className="flex flex-wrap items-start gap-3">
        <BrandIcon brand="slack" size="sm" />
        <div className="min-w-0 flex-1 basis-48">
          <h4 className="break-words text-base font-medium">{source.title}</h4>
          {source.selection && (
            <>
              <p className="text-sm text-muted-foreground">
                {source.selection.kind === 'personal' ? 'Direct and group messages' : 'Channels'} · messages after{' '}
                {source.selection.after} UTC
              </p>
              <p className="text-sm text-muted-foreground">
                {source.selection.kind === 'personal'
                  ? 'Private to the source owner'
                  : `${source.memberIds.length} selected ${source.memberIds.length === 1 ? 'member' : 'members'}, including the owner`}
              </p>
            </>
          )}
        </div>
        <Badge
          variant={
            source.syncState === 'failed' || blocked.length > 0 || (source.counts?.failed ?? 0) > 0
              ? 'warning'
              : 'secondary'
          }
        >
          {knowledgeSyncLabels[source.syncState]}
        </Badge>
        {source.state !== 'active' && <Badge variant="outline">{knowledgeStateLabel(source.state)}</Badge>}
      </div>
      {source.counts && (
        <p className="text-sm tabular-nums">
          {source.counts.ready} ready · {source.counts.failed} failed · {source.counts.total} threads discovered
        </p>
      )}
      {source.conversations && (
        <div className="space-y-2">
          {source.conversations.length > slackListSearchFrom && (
            <SearchField label="Search selected conversations" value={query} onChange={setQuery} />
          )}
          <ul aria-label="Selected conversations" className="space-y-1 text-sm">
            {source.conversations
              .filter(conversation => slackChannelMatches(conversation.title, query))
              .map(conversation => (
                <li key={conversation.conversationId} className="flex flex-wrap items-center gap-2">
                  {conversation.kind === 'public' || conversation.kind === 'private' ? (
                    <SlackChannelName title={conversation.title} private={conversation.kind === 'private'} />
                  ) : (
                    <span className="break-words">{conversation.title}</span>
                  )}
                  {conversation.state === 'unavailable' ? (
                    <Badge variant="warning">Blocked</Badge>
                  ) : (
                    <Badge variant="secondary">Active</Badge>
                  )}
                  {conversation.failure && (
                    <span className="w-full text-muted-foreground">
                      {conversationFailures[conversation.failure] ??
                        'Permissions for this conversation cannot be verified. Its messages stay hidden.'}
                    </span>
                  )}
                </li>
              ))}
          </ul>
          {!source.conversations.some(conversation => slackChannelMatches(conversation.title, query)) && (
            <p role="status" className="text-sm text-muted-foreground">
              No selected conversations match “{query.trim()}”.
            </p>
          )}
        </div>
      )}
      {(source.failure || (source.counts?.failed ?? 0) > 0) && (
        <Alert variant="destructive">
          <AlertDescription>
            {source.failure
              ? (sourceFailures[source.failure] ??
                'Source processing failed. Coverage may be incomplete. Check the Slack link, then retry the source.')
              : 'Some threads could not be imported. Coverage is incomplete.'}
          </AlertDescription>
        </Alert>
      )}
      <p className="text-sm text-muted-foreground">
        Sync readiness does not confirm your own Slack access. Search and evidence require a membership check through
        your own Slack link within the last five minutes.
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
            sourceKeys={slackSourceKeys}
            sourceId={source.sourceId}
            load={api.documents}
            downloadOriginal={api.original}
            statusLabels={statusLabels}
            documentFailures={documentFailures}
            labels={slackDocumentLabels}
          />
        }
        busy={busy}
        disabled={disabled}
        locked={locked}
        refresh={refresh.state}
        refreshUnit="conversations"
        refreshErrorMessage="Could not refresh your access. No current authorization is confirmed. Check your Slack link and conversation membership, then retry."
        commandState={command.state}
        commandRetry={command.retry}
        checkStatus={checkStatus}
        confirmRemove={confirmRemove}
        setConfirmRemove={setConfirmRemove}
        removeMessage="Remove this selection from Knowledge? Selected readers will lose access to its Knowledge content. The messages stay in Slack."
        onConfirmRemove={() => manage('remove')}
      />
    </li>
  );
}

export function SlackKnowledgeSources({ workspaceId }: { workspaceId: string }) {
  const api = useMemo(() => slackKnowledgeApi(workspaceId), [workspaceId]);
  const { change } = useFeatureChanges();
  const [selecting, setSelecting] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const sources = useFeatureRead({
    key: [...slackSourceKeys, 'list'],
    load: api.list,
    staleTime: 0,
    pollWhile: data =>
      data.items.some(source => source.state === 'active' && ['queued', 'syncing'].includes(source.syncState)),
    maxChecks: 15,
  });
  const changed = async () => {
    await Promise.all([
      change({ keys: [[...slackSourceKeys, 'list']] }),
      change({ kind: 'conceal', keys: [[...slackSourceKeys, 'documents']] }),
    ]);
  };
  const visibleSources =
    sources.state.kind === 'ready' ? sources.state.data.items.filter(source => source.state !== 'removed') : [];
  const close = () => {
    setSelecting(false);
    heading.current?.focus();
  };
  return (
    <section aria-label="Slack knowledge sources" className="space-y-4 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 ref={heading} tabIndex={-1} className="text-base font-medium">
          Slack knowledge sources
        </h3>
        <Button
          variant="outline"
          disabled={selecting}
          onClick={() => {
            setSelecting(true);
            setSaved(null);
          }}
        >
          Select Slack conversations
        </Button>
      </div>
      <p className="text-sm text-muted-foreground">
        Make selected Slack conversations searchable as workspace knowledge. Import uses your own linked Slack account,
        and each reader must still be a member of a conversation in Slack to see it.
      </p>
      {saved && (
        <p role="status" className="text-sm">
          {saved} was saved. Import continues in the background when you leave this page.
        </p>
      )}
      {selecting && (
        <SlackSelectionForm
          api={api}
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
              retryLabel="Retry loading Slack sources"
            />
          )}
          {!visibleSources.length ? (
            <StatePanel
              kind="empty"
              heading="h3"
              title="No Slack sources selected"
              description="Choose channels or your own direct messages to make their threads searchable."
            />
          ) : (
            <ul className="divide-y rounded-lg border">
              {visibleSources.map(source => (
                <SlackSourceRow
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
        <ReadResult state={sources.state} retry={sources.refresh} label="Slack sources">
          {() => null}
        </ReadResult>
      )}
      {sources.delayed && (
        <KnowledgeSourceDelayedBanner
          refreshing={sources.state.kind === 'ready' && sources.state.refreshing}
          refresh={sources.refresh}
          provider="Slack"
        />
      )}
    </section>
  );
}
