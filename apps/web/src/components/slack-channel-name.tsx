import { HashIcon, LockIcon } from '@tulipfarm/icons';

export function slackChannelLabel(title: string) {
  return title.replace(/^#/, '');
}

export const slackListSearchFrom = 8;

export function slackChannelMatches(title: string, query: string) {
  const needle = slackChannelLabel(query.trim()).toLowerCase();
  return !needle || slackChannelLabel(title).toLowerCase().includes(needle);
}

export function SlackChannelName({ title, private: isPrivate }: { title: string; private: boolean }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <span className="inline-flex shrink-0 text-muted-foreground">
        {isPrivate ? (
          <LockIcon aria-hidden="true" className="size-4" />
        ) : (
          <HashIcon aria-hidden="true" className="size-4" />
        )}
      </span>
      <span className="min-w-0 break-words">{slackChannelLabel(title)}</span>
      {isPrivate && <span className="sr-only">(private channel)</span>}
    </span>
  );
}
