import { useId, useRef, useState, type FocusEvent, type KeyboardEvent, type SyntheticEvent } from 'react';
import { flushSync } from 'react-dom';
import { EntityAvatar } from '@tulipfarm/sprout/avatar';
import { MentionList, MentionOption, MentionStatus } from '@tulipfarm/sprout/mention-list';
import { CloseIcon } from '@tulipfarm/icons';
import { Chip } from '@/components/ui/chip';
import { mentionAt } from '@/features/chat/file-mentions';
import { useFeatureRead, useFeatureScope } from '@/lib/query';
import { actorImage, actorLabel, useActorDirectory, type ActorDirectory } from './actors';
import type { RowThreadApi } from './row-thread';

const resultLimit = 8;
const mentionLimit = 50;

export function useRowMentions({
  workspaceId,
  tableId,
  rowId,
  api,
  text,
  setText,
  initial = [],
}: {
  workspaceId: string;
  tableId: string;
  rowId: string;
  api: RowThreadApi;
  text: string;
  setText: (text: string) => void;
  initial?: readonly string[];
}) {
  const scope = useFeatureScope();
  const self = scope.kind === 'workspace' ? scope.membershipId : null;
  const listId = useId();
  const field = useRef<HTMLTextAreaElement | null>(null);
  const [ids, setIds] = useState(initial);
  const [caret, setCaret] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const directory = useActorDirectory(workspaceId);
  const people = directory.state.kind === 'ready' ? directory.state.data : undefined;
  const name = (id: string) => actorLabel(people, { type: 'member', id });

  const mention = caret === null ? null : mentionAt(text, caret);
  const mentioned = mention
    ? ids.map(name).filter(label => mention.query === label || mention.query.startsWith(`${label} `))
    : [];
  const wanted =
    mention !== null &&
    mention.start !== dismissed &&
    !/^\s/u.test(mention.query) &&
    !mentioned.some(label => mention.query.trimEnd() === label);
  const readers = useFeatureRead({
    key: ['tables', 'row-mentionable', workspaceId, tableId, rowId] as const,
    enabled: wanted,
    load: api.mentionable,
  });
  const readable = readers.state.kind === 'ready' ? new Set(readers.state.data.membershipIds) : null;
  const query = mention?.query.trim().toLowerCase() ?? '';
  const matches =
    wanted && people && readable
      ? people.members
          .filter(
            member =>
              member.current &&
              member.membershipId !== self &&
              readable.has(member.membershipId) &&
              !ids.includes(member.membershipId) &&
              (member.name.toLowerCase().includes(query) || member.email?.toLowerCase().includes(query)),
          )
          .sort((left, right) => left.name.localeCompare(right.name))
      : [];
  const full = ids.length >= mentionLimit;
  const options = full ? [] : matches.slice(0, resultLimit);
  const loaded = Boolean(people && readable);
  const open = wanted && (options.length > 0 || (!mentioned.length && !(loaded && query.includes(' '))));
  const current = Math.min(active, Math.max(0, options.length - 1));
  const optionId = (index: number) => `${listId}-option-${index}`;

  function track(event: SyntheticEvent<HTMLTextAreaElement>) {
    field.current = event.currentTarget;
    const { selectionStart, selectionEnd, value } = event.currentTarget;
    const next = selectionStart === selectionEnd ? selectionStart : null;
    if (next !== caret) setActive(0);
    setCaret(next);
    if (next === null || !mentionAt(value, next)) setDismissed(null);
  }

  function select(member: ActorDirectory['members'][number]) {
    if (!mention) return;
    const inserted = `@${member.name} `;
    const position = mention.start + inserted.length;
    flushSync(() => {
      setIds([...ids, member.membershipId]);
      setText(`${text.slice(0, mention.start)}${inserted}${text.slice(mention.end).replace(/^ /u, '')}`);
      setCaret(position);
    });
    field.current?.focus();
    field.current?.setSelectionRange(position, position);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!open || event.nativeEvent.isComposing || event.metaKey || event.ctrlKey) return false;
    if (event.key === 'Escape') {
      setDismissed(mention.start);
      event.stopPropagation();
    } else if (!options.length) return false;
    else if (event.key === 'ArrowDown') setActive((current + 1) % options.length);
    else if (event.key === 'ArrowUp') setActive((current + options.length - 1) % options.length);
    else if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) select(options[current]!);
    else return false;
    event.preventDefault();
    return true;
  }

  function onBlur(event: FocusEvent<HTMLElement>) {
    if (!event.currentTarget.contains(event.relatedTarget)) setCaret(null);
  }

  function retry() {
    field.current?.focus();
    failed.forEach(read => void read.refresh());
  }

  const failed = [readers, directory].filter(({ state }) => state.kind !== 'ready' && state.kind !== 'loading');
  const status = failed.length ? (
    <MentionStatus tone="error" action={{ label: 'Try again', onAction: retry }}>
      Couldn’t load people. Check your connection, then try again.
    </MentionStatus>
  ) : !loaded ? (
    <MentionStatus tone="loading">Loading people…</MentionStatus>
  ) : full ? (
    <MentionStatus tone="empty">{`You can mention up to ${mentionLimit} people in a comment.`}</MentionStatus>
  ) : !options.length ? (
    <MentionStatus tone="empty">
      {query ? `No one else who can see this matches “${query}”.` : 'No one else can see this.'}
    </MentionStatus>
  ) : matches.length > options.length ? (
    <MentionStatus tone="empty">Keep typing to find more people.</MentionStatus>
  ) : undefined;

  return {
    ids: [...ids],
    clear: () => setIds([]),
    onKeyDown,
    open,
    listId: open ? listId : undefined,
    activeId: open && options.length ? optionId(current) : undefined,
    track,
    onBlur,
    panel: open ? (
      <div className="absolute inset-x-0 bottom-full z-50 mb-2">
        <MentionList
          id={listId}
          label="People you can mention"
          status={status}
          announcement={
            options.length
              ? `${options.length} ${options.length === 1 ? 'person' : 'people'} you can mention. Use Up and Down to choose, Enter to add, Escape to close.`
              : undefined
          }
        >
          {options.map((member, index) => (
            <MentionOption
              key={member.membershipId}
              id={optionId(index)}
              active={index === current}
              onSelect={() => select(member)}
              title={member.name}
              description={member.email ?? undefined}
              media={
                <EntityAvatar
                  seed={member.membershipId}
                  name={member.name}
                  image={actorImage(workspaceId, people, { type: 'member', id: member.membershipId })}
                  size="sm"
                />
              }
            />
          ))}
        </MentionList>
      </div>
    ) : null,
    chips: ids.length ? (
      <ul aria-label="Mentioned people" className="flex flex-wrap gap-1.5">
        {ids.map(id => (
          <li key={id}>
            <Chip
              aria-label={`Remove mention of ${name(id)}`}
              title={`Remove mention of ${name(id)}`}
              icon={<CloseIcon />}
              onClick={() => setIds(ids.filter(item => item !== id))}
            >
              @{name(id)}
            </Chip>
          </li>
        ))}
      </ul>
    ) : null,
  };
}
