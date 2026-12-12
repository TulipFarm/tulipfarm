import { useState } from 'react';
import { Button } from '@tulipfarm/sprout/button';
import { Input } from '@tulipfarm/sprout/input';
import { Label } from '@tulipfarm/sprout/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { useFeatureRead } from '@/lib/query';
import {
  GoogleKnowledgeError,
  googleConcealKeys,
  googleCorpusKindSchema,
  googleCorpusSelectionSchema,
  googleErrorMessages,
  googleSourceKeys,
  type ConfigureGoogle,
  type GoogleKind,
  type GoogleKnowledgeApi,
  type GoogleSource,
} from './google-knowledge-api';
import {
  KNOWLEDGE_DAY_MS,
  KnowledgeChoicePagination,
  KnowledgeSelectionFooter,
  KnowledgeShareSection,
  isoDate,
  useKnowledgeAudience,
} from './knowledge-selection-shared';
import { ReadResult, useCommand } from './slack-knowledge-shared';

const kindLabels: Record<GoogleKind, string> = {
  'drive-folder': 'My Drive or a folder',
  'shared-drive': 'Shared drive',
  'drive-all': 'All Drive files',
  gmail: 'Gmail',
};

export function GoogleSelectionForm({
  api,
  kinds,
  accountId,
  onSaved,
  onClose,
}: {
  api: GoogleKnowledgeApi;
  kinds: readonly GoogleKind[];
  accountId?: string;
  onSaved: (source: GoogleSource) => Promise<void>;
  onClose: () => void;
}) {
  const [kind, setKind] = useState<GoogleKind>(kinds[0] ?? 'drive-folder');
  const [selected, setSelected] = useState<{ id: string; title: string } | null>(null);
  const [after, setAfter] = useState(() => isoDate(Date.now() - 90 * KNOWLEDGE_DAY_MS));
  const [before, setBefore] = useState(() => isoDate(Date.now() + KNOWLEDGE_DAY_MS));
  const [attempted, setAttempted] = useState(false);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors.at(-1) ?? null;
  const discovery = useFeatureRead({
    key: [...googleSourceKeys, 'discover', accountId ?? null, kind, cursor],
    staleTime: 0,
    load: signal =>
      api.discover(kind, cursor, signal).then(
        data => ({
          ...data,
          blocked:
            accountId && data.binding.accountId !== accountId
              ? 'This Google account changed. Reconnect the original account before choosing content.'
              : null,
        }),
        (error: unknown) => {
          const message = error instanceof GoogleKnowledgeError ? googleErrorMessages[error.code] : undefined;
          if (message) return { binding: null, items: [], nextCursor: null, blocked: message };
          throw error;
        },
      ),
  });
  const audience = useKnowledgeAudience({
    sourceKeys: googleSourceKeys,
    loadMembers: api.members,
    allowSharing: kind !== 'gmail',
  });
  const command = useCommand<ConfigureGoogle, GoogleSource>(
    (input, signal) => api.configure(input, signal),
    onSaved,
    googleConcealKeys,
  );
  const selection = googleCorpusSelectionSchema.safeParse(
    kind === 'gmail'
      ? { kind, labelId: selected?.id === 'bounded-mailbox' ? null : selected?.id, after, before }
      : kind === 'drive-folder'
        ? { kind, folderId: selected?.id }
        : { kind, driveId: selected?.id },
  );
  const dateInvalid = kind === 'gmail' && !selection.success && !!selected;
  const discoveryReady = discovery.state.kind === 'ready' && !discovery.state.error && !discovery.state.data.blocked;
  const choiceLabel = kind === 'gmail' ? 'Gmail scope' : kind === 'shared-drive' ? 'Shared drive' : 'Folder';
  return (
    <section aria-label="Select Google source" className="space-y-4 border-t pt-4">
      <h4 className="text-base font-medium">Select Google source</h4>
      <p className="text-sm text-muted-foreground">
        {kind === 'gmail'
          ? 'Choose a label or your whole mailbox within a date range. Gmail stays private to you.'
          : `Choose My Drive, one folder, or a shared drive. ${accountId ? 'Only this selection will be indexed for this account.' : 'This adds a source; it does not narrow Automatic Knowledge.'}`}
      </p>
      <form
        noValidate
        className="space-y-4"
        onSubmit={event => {
          event.preventDefault();
          setAttempted(true);
          if (command.locked || !selection.success || !audience.ready || !discoveryReady) return;
          void command.send({
            commandId: crypto.randomUUID(),
            ...(accountId ? { accountId } : {}),
            selection: selection.data,
            memberIds: kind === 'gmail' || !audience.shared ? [] : audience.memberIds,
          });
        }}
      >
        <fieldset disabled={command.locked} className="min-w-0 space-y-4">
          {kinds.length > 1 && (
            <div className="space-y-2">
              <Label htmlFor="google-source-kind">Source type</Label>
              <Select
                value={kind}
                onValueChange={value => {
                  const result = googleCorpusKindSchema.safeParse(value);
                  if (result.success && kinds.includes(result.data)) {
                    setKind(result.data);
                    setSelected(null);
                    setCursors([null]);
                    setAttempted(false);
                    if (result.data === 'gmail') audience.reset();
                  }
                }}
              >
                <SelectTrigger id="google-source-kind" width="full">
                  <SelectValue>{kindLabels[kind]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {kinds.map(value => (
                    <SelectItem key={value} value={value}>
                      {kindLabels[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <ReadResult state={discovery.state} retry={discovery.refresh} label="Google choices">
            {data =>
              data.blocked ? (
                <StatePanel
                  kind="unavailable"
                  heading="h3"
                  title="Google choices unavailable"
                  description={data.blocked}
                >
                  <Button variant="outline" onClick={() => void discovery.refresh()}>
                    Check Google again
                  </Button>
                </StatePanel>
              ) : (
                <div className="space-y-3">
                  {data.items.length === 0 && kind !== 'gmail' ? (
                    <StatePanel
                      kind="empty"
                      heading="h3"
                      title="No Google choices on this page"
                      description="Choose another source type or check Google access before trying again."
                    >
                      <Button variant="outline" onClick={() => void discovery.refresh()}>
                        Check Google choices again
                      </Button>
                    </StatePanel>
                  ) : (
                    <div className="space-y-2">
                      <Label htmlFor="google-source-choice">{choiceLabel}</Label>
                      <Select
                        value={selected?.id ?? ''}
                        onValueChange={value => {
                          const item = data.items.find(item => item.nativeId === value);
                          setSelected(
                            item
                              ? { id: item.nativeId, title: item.title }
                              : value === 'bounded-mailbox' && kind === 'gmail'
                                ? { id: 'bounded-mailbox', title: 'All labels within these dates' }
                                : null,
                          );
                        }}
                      >
                        <SelectTrigger
                          id="google-source-choice"
                          width="full"
                          aria-invalid={attempted && !selected}
                          aria-describedby={attempted && !selected ? 'google-choice-error' : undefined}
                        >
                          <SelectValue placeholder="Choose a source">{selected?.title}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="">Choose a source</SelectItem>
                          {kind === 'gmail' && (
                            <SelectItem value="bounded-mailbox">All labels within these dates</SelectItem>
                          )}
                          {selected &&
                            selected.id !== 'bounded-mailbox' &&
                            !data.items.some(item => item.nativeId === selected.id) && (
                              <SelectItem value={selected.id}>{selected.title}</SelectItem>
                            )}
                          {data.items.map(item => (
                            <SelectItem key={item.nativeId} value={item.nativeId}>
                              {item.title}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                  <KnowledgeChoicePagination
                    cursors={cursors}
                    nextCursor={data.nextCursor}
                    ariaLabel="Google choice pages"
                    previousLabel="Previous choices"
                    nextLabel="Next choices"
                    onPrevious={() => setCursors(cursors.slice(0, -1))}
                    onNext={next => setCursors([...cursors, next])}
                  />
                </div>
              )
            }
          </ReadResult>
          {attempted && !selected && (
            <p id="google-choice-error" role="alert" className="text-sm text-destructive">
              Choose a Google source before saving.
            </p>
          )}
          {kind === 'gmail' ? (
            <div className="space-y-3">
              <p id="google-date-help" className="text-sm text-muted-foreground">
                UTC dates, at most 366 days apart. After is inclusive; before is exclusive. Attachments are not
                searchable.
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="google-after">After date</Label>
                  <Input
                    id="google-after"
                    type="date"
                    value={after}
                    onChange={event => setAfter(event.target.value)}
                    aria-invalid={attempted && dateInvalid}
                    aria-describedby="google-date-help"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="google-before">Before date</Label>
                  <Input
                    id="google-before"
                    type="date"
                    value={before}
                    onChange={event => setBefore(event.target.value)}
                    aria-invalid={attempted && dateInvalid}
                    aria-describedby="google-date-help"
                  />
                </div>
              </div>
              {attempted && dateInvalid && (
                <p role="alert" className="text-sm text-destructive">
                  Enter valid dates with before later than after, no more than 366 days apart.
                </p>
              )}
            </div>
          ) : (
            <KnowledgeShareSection
              checkboxId="google-share"
              description="You are always included. Each selected reader needs their own Google integration and Google access to the original files. Selection does not grant Google permission."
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
          saveLabel="Save Google source"
          savingLabel="Saving Google source…"
          onClose={onClose}
        />
      </form>
    </section>
  );
}
