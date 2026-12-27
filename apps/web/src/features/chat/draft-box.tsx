import { useEffect, useRef, useState } from 'react';
import { CheckIcon, CopyIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';

export type ReplyPart = { kind: 'markdown'; text: string } | { kind: 'draft'; title: string; text: string };

const draftFence = /^```draft[ \t]*([^\n]*)\n([\s\S]*?)(?:^```[ \t]*$\n?|(?![\s\S]))/gmu;

export function replyParts(text: string): ReplyPart[] {
  const parts: ReplyPart[] = [];
  let end = 0;
  for (const match of text.matchAll(draftFence)) {
    const before = text.slice(end, match.index);
    if (before.trim()) parts.push({ kind: 'markdown', text: before });
    parts.push({ kind: 'draft', title: match[1]!.trim() || 'Draft', text: match[2]!.trim() });
    end = match.index + match[0].length;
  }
  const rest = text.slice(end);
  if (rest.trim() || !parts.length) parts.push({ kind: 'markdown', text: rest });
  return parts;
}

function CopyDraft({ label, text }: { label: string; text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'error'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(text);
      setState('copied');
    } catch {
      setState('error');
    }
    timer.current = setTimeout(() => setState('idle'), 2000);
  };
  return (
    <Button variant="ghost" size="sm" aria-label={label} onClick={() => void copy()}>
      {state === 'copied' ? <CheckIcon size="sm" aria-hidden="true" /> : <CopyIcon size="sm" aria-hidden="true" />}
      <span role="status">
        {state === 'copied' ? 'Copied' : state === 'error' ? 'Select the text to copy it' : 'Copy'}
      </span>
    </Button>
  );
}

export function DraftBox({ title, text }: { title: string; text: string }) {
  const subject = /^Subject:[ \t]*([^\n]+)(?:\n+|$)/u.exec(text);
  const body = subject ? text.slice(subject[0].length) : text;
  return (
    <section
      aria-label={title}
      className="my-3 overflow-hidden rounded-lg border border-border bg-card text-card-foreground"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/50 py-1 pr-1 pl-3">
        <span className="min-w-0 truncate text-xs font-medium text-muted-foreground">{title}</span>
        <CopyDraft label="Copy message" text={body} />
      </div>
      {subject && (
        <div className="flex items-center justify-between gap-2 border-b border-border py-1 pr-1 pl-3">
          <p className="min-w-0 text-sm wrap-break-word">
            <span className="text-muted-foreground">Subject: </span>
            <span className="font-medium">{subject[1]}</span>
          </p>
          <CopyDraft label="Copy subject" text={subject[1]!} />
        </div>
      )}
      <p className="px-3 py-2.5 text-sm leading-relaxed wrap-break-word whitespace-pre-wrap">{body}</p>
    </section>
  );
}
