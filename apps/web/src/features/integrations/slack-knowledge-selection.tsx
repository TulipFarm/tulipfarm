import { useState } from 'react';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import { Input } from '@tulipfarm/sprout/input';
import { Label } from '@tulipfarm/sprout/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { useFeatureRead } from '@/lib/query';
import {
  SlackKnowledgeError,
  slackConcealKeys,
  slackCorpusKindSchema,
  slackCorpusSelectionSchema,
  slackErrorMessages,
  slackSourceKeys,
  type ConfigureSlack,
  type SlackConversationChoice,
  type SlackKind,
  type SlackKnowledgeApi,
  type SlackSource,
} from './slack-knowledge-api';
import {
  KNOWLEDGE_DAY_MS,
  KnowledgeChoicePagination,
  KnowledgeSelectionFooter,
  KnowledgeShareSection,
  isoDate,
  useKnowledgeAudience,
} from './knowledge-selection-shared';
import { ReadResult, useCommand } from './slack-knowledge-shared';
import { SlackChannelName, slackChannelMatches } from '@/components/slack-channel-name';

export function SlackSelectionForm({
  api,
  accountId,
  onSaved,
  onClose,
}: {
  api: SlackKnowledgeApi;
  accountId?: string;
  onSaved: (source: SlackSource) => Promise<void>;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<SlackKind>('channels');
  const [selected, setSelected] = useState<SlackConversationChoice[]>([]);
  const [after, setAfter] = useState(() => isoDate(Date.now() - 90 * KNOWLEDGE_DAY_MS));
  const [query, setQuery] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors.at(-1) ?? null;
  const discovery = useFeatureRead({
    key: [...slackSourceKeys, 'discover', accountId ?? null, kind, cursor],
    staleTime: 0,
    load: signal =>
      api.discover(kind, cursor, signal).then(
        data => ({
          ...data,
          blocked:
            accountId && `${data.binding.teamId}:${data.binding.slackUserId}` !== accountId
              ? 'This Slack account changed. Link the original account before choosing content.'
              : null,
        }),
        (error: unknown) => {
          const message = error instanceof SlackKnowledgeError ? slackErrorMessages[error.code] : undefined;
          if (message) return { binding: null, items: [], nextCursor: null, blocked: message };
          throw error;
        },
      ),
  });
  const audience = useKnowledgeAudience({
    sourceKeys: slackSourceKeys,
    loadMembers: api.members,
    allowSharing: kind === 'channels',
  });
  const command = useCommand<ConfigureSlack, SlackSource>(
    (input, signal) => api.configure(input, signal),
    onSaved,
    slackConcealKeys,
  );
  const selection = slackCorpusSelectionSchema.safeParse({
    kind,
    conversationIds: selected.map(item => item.conversationId).sort(),
    after,
  });
  const start = Date.parse(after);
  const dateInvalid = !Number.isFinite(start) || start > Date.now() || Date.now() - start > 366 * KNOWLEDGE_DAY_MS;
  const discoveryReady = discovery.state.kind === 'ready' && !discovery.state.error && !discovery.state.data.blocked;
  const toggle = (item: SlackConversationChoice, checked: boolean) =>
    setSelected(current =>
      checked
        ? [...current.filter(value => value.conversationId !== item.conversationId), item]
        : current.filter(value => value.conversationId !== item.conversationId),
    );
  const matching = (items: readonly SlackConversationChoice[]) =>
    items.filter(item => slackChannelMatches(item.title, query));
  return (
    <section aria-label="Select Slack conversations" className="space-y-4 border-t pt-4">
      <h4 className="text-base font-medium">Select Slack conversations</h4>
      <p className="text-sm text-muted-foreground">
        Choose up to 50 conversations you belong to.{' '}
        {accountId
          ? 'Only your selected conversations will be indexed for this account.'
          : 'Automatic Knowledge covers channels you’ve joined; add direct or group messages here.'}{' '}
        Only messages after the chosen date are imported, one thread per document.
      </p>
      <form
        noValidate
        className="space-y-4"
        onSubmit={event => {
          event.preventDefault();
          setAttempted(true);
          if (command.locked || !selection.success || dateInvalid || !audience.ready || !discoveryReady) return;
          void command.send({
            commandId: crypto.randomUUID(),
            ...(accountId ? { accountId } : {}),
            selection: selection.data,
            memberIds: kind === 'personal' || !audience.shared ? [] : audience.memberIds,
          });
        }}
      >
        <fieldset disabled={command.locked} className="min-w-0 space-y-4">
          <div className="space-y-2">
            <Label htmlFor="slack-source-kind">Conversation type</Label>
            <Select
              value={kind}
              onValueChange={value => {
                const result = slackCorpusKindSchema.safeParse(value);
                if (result.success) {
                  setKind(result.data);
                  setSelected([]);
                  setQuery('');
                  setCursors([null]);
                  setAttempted(false);
                  if (result.data === 'personal') audience.reset();
                }
              }}
            >
              <SelectTrigger id="slack-source-kind" width="full">
                <SelectValue>
                  {kind === 'channels' ? 'Public and private channels' : 'Direct and group messages'}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="channels">Public and private channels</SelectItem>
                <SelectItem value="personal">Direct and group messages</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <ReadResult state={discovery.state} retry={discovery.refresh} label="Slack conversations">
            {data =>
              data.blocked ? (
                <StatePanel
                  kind="unavailable"
                  heading="h3"
                  title="Slack conversations unavailable"
                  description={data.blocked}
                >
                  <Button variant="outline" onClick={() => void discovery.refresh()}>
                    Check Slack again
                  </Button>
                </StatePanel>
              ) : (
                <div className="space-y-3">
                  {data.items.length === 0 ? (
                    <StatePanel
                      kind="empty"
                      heading="h3"
                      title="No Slack conversations on this page"
                      description={
                        kind === 'personal'
                          ? 'No direct or group messages were returned for your Slack link.'
                          : 'Join a channel in Slack, or check that your Slack link allows reading channels.'
                      }
                    >
                      <Button variant="outline" onClick={() => void discovery.refresh()}>
                        Check Slack conversations again
                      </Button>
                    </StatePanel>
                  ) : (
                    <fieldset
                      className="space-y-2"
                      aria-describedby={attempted && !selected.length ? 'slack-choice-error' : undefined}
                    >
                      <legend className="text-sm font-medium">Conversations</legend>
                      <SearchField
                        label={kind === 'personal' ? 'Search conversations' : 'Search channels'}
                        value={query}
                        onChange={setQuery}
                      />
                      {matching(data.items).length === 0 ? (
                        <p role="status" className="p-3 text-sm text-muted-foreground">
                          No conversations on this page match “{query.trim()}”.
                        </p>
                      ) : (
                        <ul className="max-h-64 space-y-3 overflow-y-auto p-3">
                          {matching(data.items).map(item => (
                            <li key={item.conversationId} className="flex items-center gap-3">
                              <Checkbox
                                id={`slack-conversation-${item.conversationId}`}
                                checked={selected.some(value => value.conversationId === item.conversationId)}
                                disabled={
                                  !selected.some(value => value.conversationId === item.conversationId) &&
                                  selected.length >= 50
                                }
                                onCheckedChange={checked => toggle(item, checked)}
                              />
                              <Label htmlFor={`slack-conversation-${item.conversationId}`}>
                                {item.kind === 'public' || item.kind === 'private' ? (
                                  <SlackChannelName title={item.title} private={item.kind === 'private'} />
                                ) : (
                                  item.title
                                )}
                              </Label>
                            </li>
                          ))}
                        </ul>
                      )}
                    </fieldset>
                  )}
                  <KnowledgeChoicePagination
                    cursors={cursors}
                    nextCursor={data.nextCursor}
                    ariaLabel="Slack conversation pages"
                    previousLabel="Previous conversations"
                    nextLabel="Next conversations"
                    onPrevious={() => setCursors(cursors.slice(0, -1))}
                    onNext={next => setCursors([...cursors, next])}
                  />
                  <p role="status" className="text-sm text-muted-foreground">
                    {selected.length} {selected.length === 1 ? 'conversation' : 'conversations'} selected.
                  </p>
                </div>
              )
            }
          </ReadResult>
          {attempted && !selected.length && (
            <p id="slack-choice-error" role="alert" className="text-sm text-destructive">
              Choose at least one Slack conversation before saving.
            </p>
          )}
          <div className="space-y-2">
            <Label htmlFor="slack-after">Import messages after</Label>
            <Input
              id="slack-after"
              type="date"
              value={after}
              onChange={event => setAfter(event.target.value)}
              aria-invalid={attempted && dateInvalid}
              aria-describedby={`slack-date-help${attempted && dateInvalid ? ' slack-date-error' : ''}`}
            />
            <p id="slack-date-help" className="text-sm text-muted-foreground">
              UTC date within the last 366 days. Edits and deletions in Slack are reconciled on later syncs.
            </p>
            {attempted && dateInvalid && (
              <p id="slack-date-error" role="alert" className="text-sm text-destructive">
                Enter a date that is not in the future and no more than 366 days ago.
              </p>
            )}
          </div>
          {kind === 'personal' ? (
            <p className="text-sm text-muted-foreground">
              Direct and group messages stay private to you. They cannot be shared with other members.
            </p>
          ) : (
            <KnowledgeShareSection
              checkboxId="slack-share"
              description="You are always included. Each selected reader sees a conversation only after their own linked Slack account confirms they are still a member. Workspace admins get no automatic access."
              audience={audience}
              attempted={attempted}
            />
          )}
        </fieldset>
        <KnowledgeSelectionFooter
          commandState={command.state}
          retry={command.retry}
          locked={command.locked}
          submitDisabled={!discoveryReady}
          saveLabel="Save Slack source"
          savingLabel="Saving Slack source…"
          onClose={onClose}
        />
      </form>
    </section>
  );
}
