import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import { CheckIcon, CopyIcon, MoreIcon, ThumbsDownIcon, ThumbsUpIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { useFeatureChanges, useFeatureRead, useOptimisticUpdate } from '@/lib/query';
import { requestSignal } from '@/lib/http';
import type { ConversationApi, ConversationMessage, ReplyRating, ReplyRatings } from './conversation-api';
import { conversationKeys } from './queries';

const markdownLink = /\[([^\]]*)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g;

const plainText = (markdown: string) =>
  markdown
    .replace(markdownLink, (_, label: string, url: string) => (!label || label === url ? url : `${label} (${url})`))
    .replace(/<(https?:\/\/[^>\s]+)>/g, '$1');

async function copyRich(text: string, html: string) {
  const plain = plainText(text);
  if (html && typeof ClipboardItem !== 'undefined')
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([plain], { type: 'text/plain' }),
      }),
    ]);
  else await navigator.clipboard.writeText(plain);
}

export function OwnBubble({ children }: { children: ReactNode }) {
  return <div className="chat-own-message">{children}</div>;
}

interface RatingTarget {
  api: ConversationApi;
  chatId: string;
  messageId: string;
}

type RatingSave = 'idle' | 'saving' | 'failed' | 'kept' | 'changed';

const saveFailures: Partial<Record<RatingSave, string>> = {
  failed: "Couldn't save your rating. Try again.",
  kept: "Couldn't undo that. Try again.",
  changed: 'That memory has changed since. You can edit it in Settings, under Assistant & memory.',
};

const failureStatus = (error: unknown) =>
  typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;

const ratingChoices = [
  { value: 'up', label: 'Good response', Icon: ThumbsUpIcon },
  { value: 'down', label: 'Bad response', Icon: ThumbsDownIcon },
] as const;

function useRating({ api, chatId, messageId }: RatingTarget, onSave: (save: RatingSave) => void) {
  const key = conversationKeys.ratings(chatId);
  const { state, restart } = useFeatureRead({
    key,
    load: signal => api.ratings(chatId, signal),
    pollWhile: ratings => ratings.some(item => item.lesson?.status === 'pending'),
    maxChecks: 1000,
  });
  const optimistic = useOptimisticUpdate();
  const { change } = useFeatureChanges();
  const current = state.kind === 'ready' ? state.data.find(item => item.messageId === messageId) : undefined;
  const save = async (next: ReplyRatings[number] | null, send: (signal: AbortSignal) => Promise<void>) => {
    onSave('saving');
    const undo = await optimistic([key], data => [
      ...(data as ReplyRatings).filter(item => item.messageId !== messageId),
      ...(next ? [next] : []),
    ]);
    try {
      await send(requestSignal(new AbortController().signal));
      restart();
      onSave('idle');
    } catch (error) {
      undo();
      onSave(next?.lesson?.status === 'undone' ? (failureStatus(error) === 409 ? 'changed' : 'kept') : 'failed');
    } finally {
      void change({ keys: [key] });
    }
  };
  return {
    ready: state.kind === 'ready',
    current,
    rate: (rating: ReplyRating | null) =>
      save(rating && { messageId, rating, lesson: null }, signal => api.rate(chatId, messageId, rating, signal)),
    forget: () =>
      current &&
      save({ ...current, lesson: { status: 'undone', summary: null } }, signal =>
        api.forgetLesson(chatId, messageId, signal),
      ),
  };
}

interface RatingProps {
  target: RatingTarget;
  save: RatingSave;
  onSave: (save: RatingSave) => void;
}

function RatingItems({ target, save, onSave }: RatingProps) {
  const { ready, current, rate } = useRating(target, onSave);
  return ratingChoices.map(({ value, label, Icon }) => (
    <DropdownMenuCheckboxItem
      key={value}
      checked={current?.rating === value}
      closeOnClick
      disabled={!ready || save === 'saving'}
      onCheckedChange={checked => void rate(checked ? value : null)}
    >
      <Icon size="sm" aria-hidden="true" />
      {label}
    </DropdownMenuCheckboxItem>
  ));
}

type LessonStatus = NonNullable<ReplyRatings[number]['lesson']>['status'];

function LessonLine({ target, save, onSave }: RatingProps) {
  const { current, rate, forget } = useRating(target, onSave);
  const lesson = current?.lesson;
  const lines: Partial<Record<LessonStatus, { text: string; action?: { label: string; run: () => unknown } }>> = {
    pending: { text: 'Learning…' },
    learned: { text: `Learned: ${lesson?.summary}`, action: { label: 'Undo', run: forget } },
    failed: {
      text: "Couldn't learn from this rating.",
      action: { label: 'Try again', run: () => current && rate(current.rating) },
    },
  };
  const { text = '', action } = (lesson && lines[lesson.status]) ?? {};
  return (
    <div role="status" className={text ? 'flex items-center gap-x-1 text-sm text-muted-foreground' : 'sr-only'}>
      {text && <span className="min-w-0 break-words">{text}</span>}
      {action && (
        <Button size="sm" variant="ghost" disabled={save === 'saving'} onClick={() => void action.run()}>
          {action.label}
        </Button>
      )}
    </div>
  );
}

export interface MessageMenuProps {
  text: string;
  author: ConversationMessage['author'];
  createdAt: string;
  entry: RefObject<HTMLDivElement | null>;
  rating: RatingTarget | null;
}

export function MessageRow({ menu, children }: { menu: MessageMenuProps | null; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ratingSave, setRatingSave] = useState<RatingSave>('idle');
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  if (!menu) return children;
  const { text, author, createdAt, entry, rating } = menu;
  const own = author === 'human';
  const noun = own ? 'Message' : 'Response';
  const copyMessage = () => {
    setFailed(false);
    const parts = entry.current?.querySelectorAll('[data-slot=message-bubble]:not(:has([data-layout]))') ?? [];
    copyRich(text, [...parts].map(part => part.innerHTML).join('')).then(
      () => setCopied(true),
      () => setFailed(true),
    );
  };
  return (
    <div className="flex w-full min-w-0 flex-col gap-1">
      <div className={`chat-message-row flex w-full min-w-0 items-end gap-1 ${own ? 'flex-row-reverse' : ''}`}>
        {children}
        <div className="chat-message-menu mb-2 shrink-0" data-copied={copied ? '' : undefined}>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button size="icon-sm" variant="ghost" aria-label={`${noun} options`} title={`${noun} options`} />
              }
            >
              {copied ? <CheckIcon size="md" aria-hidden="true" /> : <MoreIcon size="md" aria-hidden="true" />}
            </DropdownMenuTrigger>
            <DropdownMenuContent size="menu" align={own ? 'end' : 'start'}>
              <DropdownMenuGroup>
                <DropdownMenuLabel>
                  <time dateTime={createdAt}>
                    {new Date(createdAt).toLocaleString([], { dateStyle: 'full', timeStyle: 'short' })}
                  </time>
                </DropdownMenuLabel>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={copyMessage}>
                <CopyIcon size="sm" aria-hidden="true" />
                Copy
              </DropdownMenuItem>
              {rating && <RatingItems target={rating} save={ratingSave} onSave={setRatingSave} />}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {failed && (
        <p role="alert" className={`text-sm text-destructive ${own ? 'text-right' : ''}`}>
          Couldn't copy. Select the text or try again.
        </p>
      )}
      {rating && <LessonLine target={rating} save={ratingSave} onSave={setRatingSave} />}
      {saveFailures[ratingSave] && (
        <p role="alert" className="text-sm text-destructive">
          {saveFailures[ratingSave]}
        </p>
      )}
      <span role="status" className="sr-only">
        {copied ? `${noun} copied.` : ''}
      </span>
    </div>
  );
}
