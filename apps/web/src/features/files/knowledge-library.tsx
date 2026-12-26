import { useMemo, useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { knowledgeSaveSchema, type KnowledgeSave } from '@tulipfarm/knowledge/contracts';
import { ChevronDownIcon } from '@tulipfarm/icons';
import { Badge, type BadgeVariant } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { ToggleGroup, ToggleGroupItem } from '@tulipfarm/sprout/toggle-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { Input } from '@tulipfarm/sprout/input';
import { Label } from '@tulipfarm/sprout/label';
import { Textarea } from '@tulipfarm/sprout/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@tulipfarm/sprout/dialog';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { useAssistantName } from '@/features/chat/bud-context';
import { useFeatureChanges, useFeatureRead } from '@/lib/query';
import type { ReadState } from '@/features/tables/request-state';
import { knowledgeRoute } from '@/router';
import { KnowledgeCitation } from '@/features/chat/knowledge-citation';
import { CommandFeedback, ReadResult, useCommand, useExpired } from '@/features/integrations/slack-knowledge-shared';
import { AddToKnowledgeDialog } from './add-to-knowledge';
import { filesApi, type FileSummary } from './api';
import { knowledgeApi, personalKnowledgeKeys, type KnowledgeEntry } from './knowledge-api';
import { useAutoConfirm, useAutoReview } from '@/features/settings/use-auto-review';

type Api = ReturnType<typeof knowledgeApi>;
const labels = {
  queued: 'Queued',
  parsing: 'Parsing',
  ready: 'Ready',
  failed: 'Failed',
  'ocr-unavailable': 'OCR unavailable',
};
const tones: Record<keyof typeof labels, BadgeVariant> = {
  queued: 'secondary',
  parsing: 'info',
  ready: 'success',
  failed: 'destructive',
  'ocr-unavailable': 'warning',
};

const learnedDate = (value: string) => new Date(value).toLocaleDateString(undefined, { dateStyle: 'medium' });

function LearnedFrom({ entry, slug }: { entry: KnowledgeEntry; slug: string }) {
  const { learned } = entry;
  if (!learned) return null;
  const link =
    learned.from === 'chat' ? (
      <Link
        to="/$workspaceSlug/chat/$chatId"
        params={{ workspaceSlug: slug, chatId: learned.sourceId }}
        aria-label={`Open source chat for ${entry.title}`}
      >
        chat
      </Link>
    ) : (
      <Link
        to="/$workspaceSlug/agent-tasks/$taskId"
        params={{ workspaceSlug: slug, taskId: learned.sourceId }}
        aria-label={`Open source task for ${entry.title}`}
      >
        task
      </Link>
    );
  return (
    <p className="text-sm text-muted-foreground">
      Learned from {link} · <time dateTime={learned.learnedAt}>{learnedDate(learned.learnedAt)}</time>
    </p>
  );
}

function EntryEditor({
  api,
  entry,
  onClose,
  onSaved,
}: {
  api: Api;
  entry: KnowledgeEntry | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const original = useFeatureRead({
    key: [...personalKnowledgeKeys, 'entry', entry?.documentId],
    load: signal => api.get(entry!.documentId, signal),
    enabled: entry !== null,
    staleTime: 0,
  });
  if (entry)
    return (
      <ReadResult state={original.state} label="entry" retry={original.refresh}>
        {current => (
          <EntryForm key={current.revisionId} api={api} entry={current} onClose={onClose} onSaved={onSaved} />
        )}
      </ReadResult>
    );
  return <EntryForm api={api} entry={null} onClose={onClose} onSaved={onSaved} />;
}

function EntryForm({
  api,
  entry,
  onClose,
  onSaved,
}: {
  api: Api;
  entry: KnowledgeEntry | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [title, setTitle] = useState(entry?.title ?? '');
  const [text, setText] = useState(entry?.noteText ?? '');
  const [errors, setErrors] = useState<{ title?: string; text?: string }>({});
  const command = useCommand(
    (input: KnowledgeSave, signal) => api.save(input, signal),
    async () => {
      await onSaved();
      onClose();
    },
    [personalKnowledgeKeys],
  );
  const note = !entry || entry.kind === 'note';
  return (
    <form
      aria-label={entry ? 'Edit knowledge entry' : 'Add knowledge note'}
      noValidate
      onSubmit={event => {
        event.preventDefault();
        const input = {
          commandId: crypto.randomUUID(),
          documentId: entry?.documentId ?? crypto.randomUUID(),
          expectedRevisionId: entry?.revisionId ?? null,
          title,
          input: note ? { kind: 'note', text } : { kind: 'file', fileId: entry?.fileId },
        };
        const parsed = knowledgeSaveSchema.safeParse(input);
        if (!parsed.success) {
          setErrors({
            ...(parsed.error.issues.some(issue => issue.path[0] === 'title')
              ? { title: 'Enter a title with 1 to 512 valid characters.' }
              : {}),
            ...(note && parsed.error.issues.some(issue => issue.path[0] === 'input')
              ? { text: 'Enter nonempty note text, up to 10 MiB, with valid characters.' }
              : {}),
          });
          return;
        }
        setErrors({});
        void command.send(parsed.data);
      }}
      className="space-y-4"
    >
      <CommandFeedback state={command.state} retry={command.retry} />
      <div className="space-y-2">
        <Label htmlFor="knowledge-title">Title</Label>
        <Input
          id="knowledge-title"
          value={title}
          maxLength={512}
          disabled={command.locked}
          aria-invalid={!!errors.title}
          aria-describedby={errors.title ? 'knowledge-title-error' : undefined}
          onChange={event => setTitle(event.target.value)}
        />
        {errors.title && (
          <p id="knowledge-title-error" role="alert">
            {errors.title}
          </p>
        )}
      </div>
      {note && (
        <div className="space-y-2">
          <Label htmlFor="knowledge-text">Note text</Label>
          <Textarea
            id="knowledge-text"
            value={text}
            disabled={command.locked}
            aria-invalid={!!errors.text}
            aria-describedby={errors.text ? 'knowledge-text-error' : undefined}
            onChange={event => setText(event.target.value)}
          />
          {errors.text && (
            <p id="knowledge-text-error" role="alert">
              {errors.text}
            </p>
          )}
        </div>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={command.locked} onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={command.locked}>
          {entry ? 'Save changes' : 'Add note'}
        </Button>
      </DialogFooter>
    </form>
  );
}

function RemoveEntry({
  auto,
  api,
  entry,
  onClose,
  onRemoved,
}: {
  auto: boolean;
  api: Api;
  entry: KnowledgeEntry;
  onClose: () => void;
  onRemoved: () => Promise<void>;
}) {
  const assistantName = useAssistantName();
  const command = useCommand(
    (commandId: string, signal) => api.remove(entry, commandId, signal),
    async () => {
      await onRemoved();
      onClose();
    },
    [personalKnowledgeKeys],
  );
  const remove = () => void command.send(crypto.randomUUID());
  const open = useAutoConfirm(auto, remove, ['rejected', 'uncertain', 'denied'].includes(command.state.kind));
  return (
    <Dialog
      open={open}
      onOpenChange={open => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Remove {entry.title}?</DialogTitle>
          <DialogDescription>
            {entry.learned
              ? `This removes the entry from your knowledge. ${assistantName} may learn it again if you share it in a later chat or task.`
              : 'This removes the knowledge entry. The original in Files is not deleted.'}
          </DialogDescription>
        </DialogHeader>
        <CommandFeedback state={command.state} retry={command.retry} />
        <DialogFooter>
          <Button variant="outline" disabled={command.locked} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={command.locked} onClick={remove}>
            Remove entry
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function FilePicker({ workspaceId, onSelect }: { workspaceId: string; onSelect: (file: FileSummary) => void }) {
  const api = useMemo(() => filesApi(workspaceId), [workspaceId]);
  const [query, setQuery] = useState('');
  const [after, setAfter] = useState<string>();
  const search = query.trim();
  const read = useFeatureRead({
    key: ['files', 'knowledge-picker', search, after],
    load: signal => (search ? api.suggestions(search, signal, after) : api.recent(signal, after)),
  });
  return (
    <div className="space-y-4">
      <Label htmlFor="knowledge-file-query">Find a file</Label>
      <Input
        id="knowledge-file-query"
        maxLength={255}
        aria-describedby="knowledge-file-query-help"
        value={query}
        onChange={event => {
          setQuery(event.target.value);
          setAfter(undefined);
        }}
      />
      <p id="knowledge-file-query-help" className="text-sm text-muted-foreground">
        {search
          ? 'Files whose names contain your search.'
          : 'Your most recently changed files. Search to find others by name.'}
      </p>
      <ReadResult state={read.state} label="files" retry={read.refresh}>
        {data => (
          <>
            {data.items.length ? (
              <ul aria-label="Files to add" className="space-y-2">
                {data.items
                  .filter(file => file.kind === 'file')
                  .map(file => (
                    <li key={file.id}>
                      <Button variant="outline" onClick={() => onSelect(file)}>
                        {file.name}
                      </Button>
                    </li>
                  ))}
              </ul>
            ) : (
              <p>{search ? 'No matching files.' : 'No files yet. Upload a file in Files first.'}</p>
            )}
            {data.next && (
              <Button variant="outline" onClick={() => setAfter(data.next!)}>
                More files
              </Button>
            )}
          </>
        )}
      </ReadResult>
    </div>
  );
}

function SearchResults({ api, query }: { api: Api; query: string }) {
  const read = useFeatureRead({
    key: [...personalKnowledgeKeys, 'search', query],
    load: signal => api.search(query, signal),
    staleTime: 0,
  });
  const result = read.state.kind === 'ready' ? read.state.data : null;
  const expired = useExpired(result?.validUntil);
  if (expired)
    return (
      <Button variant="outline" onClick={() => void read.refresh()}>
        Refresh search results
      </Button>
    );
  return (
    <ReadResult state={read.state} label="search results" retry={read.refresh}>
      {data => (
        <div className="space-y-3">
          {!data.hits.length && <p>No matching passages.</p>}
          <ul aria-label="Matching passages" className="space-y-4">
            {data.hits.map(hit => (
              <li key={`${hit.citation.publicationId}:${hit.citation.ordinal}`} className="rounded-lg border p-4">
                <KnowledgeCitation
                  workspaceId={hit.citation.workspaceId}
                  citationId={`${hit.citation.publicationId}:${hit.citation.ordinal}`}
                >
                  {hit.title}
                </KnowledgeCitation>
                <p className="text-sm text-muted-foreground">
                  {[
                    hit.heading,
                    hit.location &&
                      (hit.location.kind === 'sheet'
                        ? `Sheet ${hit.location.sheet}: ${hit.location.name}`
                        : hit.location.kind === 'page'
                          ? `Page ${hit.location.page}`
                          : `Slide ${hit.location.slide}`),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                <p className="whitespace-pre-wrap">{hit.text}</p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </ReadResult>
  );
}

export function KnowledgeLibrary({
  workspaceId,
  slug,
  entriesState,
  refresh,
  delayed,
  restart,
  learnedOnly,
  setLearnedOnly,
}: {
  workspaceId: string;
  slug: string;
  entriesState: ReadState<KnowledgeEntry[]>;
  refresh: () => Promise<void>;
  delayed: boolean;
  restart: () => void;
  learnedOnly: boolean;
  setLearnedOnly: (value: boolean) => void;
}) {
  const assistantName = useAssistantName();
  const api = useMemo(() => knowledgeApi(workspaceId), [workspaceId]);
  const navigate = useNavigate();
  const { change } = useFeatureChanges();
  const [editor, setEditor] = useState<{ entry: KnowledgeEntry | null } | null>(null);
  const { auto } = useAutoReview(workspaceId);
  const [removing, setRemoving] = useState<KnowledgeEntry | null>(null);
  const [picking, setPicking] = useState(false);
  const [selected, setSelected] = useState<FileSummary | null>(null);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const readable = entriesState.kind === 'ready' && !entriesState.error;
  const entries = readable ? entriesState.data : [];
  if (!readable && editor?.entry) setEditor(null);
  if (!readable && removing) setRemoving(null);
  const shown = learnedOnly ? entries.filter(entry => entry.learned) : entries;
  const entryId = knowledgeRoute.useSearch({ select: search => search.entry });
  const reading = useFeatureRead({
    key: [...personalKnowledgeKeys, 'entry', entryId],
    load: signal => api.get(entryId!, signal),
    enabled: !!entryId,
    staleTime: 0,
  });
  const openEntry = (entry?: string) =>
    void navigate({
      to: '/$workspaceSlug/knowledge',
      params: { workspaceSlug: slug },
      search: { entry },
      replace: !entry,
    });
  const changed = () => {
    restart();
    return change({ kind: 'conceal', keys: [personalKnowledgeKeys] });
  };
  const retry = useCommand(
    ({ entry, commandId }: { entry: KnowledgeEntry; commandId: string }, signal) => api.retry(entry, commandId, signal),
    changed,
    [personalKnowledgeKeys],
  );
  return (
    <section aria-label="Your knowledge" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h2 className="text-lg font-medium">Your entries</h2>
          <Button variant="ghost" size="sm" onClick={() => void refresh()}>
            Refresh entries
          </Button>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => setPicking(true)}>
            Add from Files
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" />}>
              More ways to add
              <ChevronDownIcon size="sm" aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" size="menu">
              <DropdownMenuItem
                onClick={() => void navigate({ to: '/$workspaceSlug/files', params: { workspaceSlug: slug } })}
              >
                Upload files
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => void navigate({ to: '/$workspaceSlug/integrations', params: { workspaceSlug: slug } })}
              >
                Connect a source
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button onClick={() => setEditor({ entry: null })}>Add note</Button>
        </div>
      </div>
      {delayed && (
        <p role="status" className="text-sm text-muted-foreground">
          Automatic checks stopped. Refresh entries to check again.
        </p>
      )}
      <form
        role="search"
        aria-label="Search your knowledge"
        onSubmit={event => {
          event.preventDefault();
          setSearch(query.trim());
        }}
        className="flex gap-2"
      >
        <Input
          type="search"
          aria-label="Search knowledge"
          placeholder="Search knowledge by keyword"
          maxLength={512}
          value={query}
          onChange={event => {
            setQuery(event.target.value);
            if (!event.target.value.trim()) setSearch('');
          }}
        />
        <Button type="submit" variant="outline" disabled={!query.trim()}>
          Search
        </Button>
      </form>
      <CommandFeedback state={retry.state} retry={retry.retry} />
      {!search && (
        <ToggleGroup
          aria-label="Show entries"
          variant="outline"
          spacing={0}
          value={[learnedOnly ? 'learned' : 'all']}
          onValueChange={value => {
            const next = value[0];
            if (next === 'all' || next === 'learned') setLearnedOnly(next === 'learned');
          }}
        >
          <ToggleGroupItem value="all">All</ToggleGroupItem>
          <ToggleGroupItem value="learned">Learned</ToggleGroupItem>
        </ToggleGroup>
      )}
      {!search && learnedOnly && shown.length > 0 && (
        <p className="text-sm text-muted-foreground">
          {assistantName} adds business facts from your chats and agent tasks. Only you can see these.
        </p>
      )}
      {search ? (
        <SearchResults api={api} query={search} />
      ) : (
        <ReadResult state={entriesState} label="your knowledge" retry={refresh}>
          {() =>
            shown.length ? (
              <ul aria-label="Knowledge entries" className="divide-y rounded-lg border">
                {shown.map(entry => (
                  <li key={entry.documentId} className="flex flex-wrap items-center justify-between gap-3 p-4">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="break-words font-medium hover:underline">
                          <Link
                            to="/$workspaceSlug/knowledge"
                            params={{ workspaceSlug: slug }}
                            search={{ entry: entry.documentId }}
                          >
                            {entry.title}
                          </Link>
                        </h3>
                        <span role="status">
                          <Badge variant={tones[entry.parsing]}>{labels[entry.parsing]}</Badge>
                        </span>
                      </div>
                      <p className="line-clamp-2 break-words text-sm text-muted-foreground">
                        {entry.kind === 'note' ? entry.notePreview || entry.noteText || 'Note' : 'File'}
                      </p>
                      <LearnedFrom entry={entry} slug={slug} />
                      {entry.failure && <p className="text-sm text-destructive">Reason: {entry.failure}</p>}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {entry.canRetry && entry.parsing === 'failed' && (
                        <Button
                          variant="outline"
                          disabled={retry.locked}
                          onClick={() => void retry.send({ entry, commandId: crypto.randomUUID() })}
                        >
                          Retry
                        </Button>
                      )}
                      <Button variant="outline" aria-label={`Edit ${entry.title}`} onClick={() => setEditor({ entry })}>
                        {entry.kind === 'note' ? 'Edit note' : 'Retitle'}
                      </Button>
                      <Button variant="outline" aria-label={`Remove ${entry.title}`} onClick={() => setRemoving(entry)}>
                        Remove
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : learnedOnly ? (
              <StatePanel
                kind="empty"
                heading="h3"
                title="No learned entries yet"
                description={`${assistantName} adds business facts you share in your chats and agent tasks here, where only you can see them.`}
              />
            ) : (
              <StatePanel
                kind="empty"
                heading="h3"
                title="No personal entries yet"
                description="Add a note, or bring in files and connected sources so agents can use them."
              >
                <div className="flex flex-wrap justify-center gap-2">
                  <Button
                    variant="outline"
                    onClick={() => void navigate({ to: '/$workspaceSlug/files', params: { workspaceSlug: slug } })}
                  >
                    Upload files
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() =>
                      void navigate({ to: '/$workspaceSlug/integrations', params: { workspaceSlug: slug } })
                    }
                  >
                    Connect a source
                  </Button>
                </div>
              </StatePanel>
            )
          }
        </ReadResult>
      )}
      {entryId && (
        <Dialog
          open
          onOpenChange={open => {
            if (!open) openEntry();
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{entries.find(item => item.documentId === entryId)?.title ?? 'Knowledge entry'}</DialogTitle>
              <DialogDescription>Personal knowledge</DialogDescription>
            </DialogHeader>
            <ReadResult state={reading.state} label="entry" retry={reading.refresh}>
              {entry => (
                <>
                  <LearnedFrom entry={entry} slug={slug} />
                  {entry.kind === 'note' ? (
                    <p className="max-h-96 overflow-y-auto whitespace-pre-wrap break-words">{entry.noteText}</p>
                  ) : (
                    entry.fileId && (
                      <Link to="/$workspaceSlug/files/$fileId" params={{ workspaceSlug: slug, fileId: entry.fileId }}>
                        Open source file
                      </Link>
                    )
                  )}
                  <DialogFooter>
                    <Button
                      variant="outline"
                      onClick={() => {
                        openEntry();
                        setEditor({ entry });
                      }}
                    >
                      {entry.kind === 'note' ? 'Edit note' : 'Retitle'}
                    </Button>
                    <Button onClick={() => openEntry()}>Done</Button>
                  </DialogFooter>
                </>
              )}
            </ReadResult>
          </DialogContent>
        </Dialog>
      )}
      {editor && (
        <Dialog
          open
          onOpenChange={open => {
            if (!open) setEditor(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{editor.entry ? 'Edit knowledge entry' : 'Add a note'}</DialogTitle>
              <DialogDescription>Notes belong to you. Changes queue a new revision for parsing.</DialogDescription>
            </DialogHeader>
            <EntryEditor api={api} entry={editor.entry} onClose={() => setEditor(null)} onSaved={changed} />
          </DialogContent>
        </Dialog>
      )}
      {removing && (
        <RemoveEntry
          key={removing.documentId}
          auto={auto}
          api={api}
          entry={removing}
          onClose={() => setRemoving(null)}
          onRemoved={changed}
        />
      )}
      {picking && (
        <Dialog open onOpenChange={setPicking}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Add a file from Files</DialogTitle>
              <DialogDescription>Choose a file you can read to add to your knowledge.</DialogDescription>
            </DialogHeader>
            <FilePicker
              workspaceId={workspaceId}
              onSelect={file => {
                setPicking(false);
                setSelected(file);
              }}
            />
          </DialogContent>
        </Dialog>
      )}
      {selected && (
        <AddToKnowledgeDialog
          workspaceId={workspaceId}
          items={[selected]}
          onClose={() => {
            setSelected(null);
            void changed();
          }}
        />
      )}
    </section>
  );
}
