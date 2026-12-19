import type { ReactNode } from 'react';

export type SuggestionTone = 'primary' | 'info' | 'success' | 'warning';

const tiles: Record<SuggestionTone, string> = {
  primary: 'bg-primary-subtle text-primary-text',
  info: 'bg-info-subtle text-info',
  success: 'bg-success-subtle text-success',
  warning: 'bg-warning-subtle text-warning',
};

export const sentPromptTransition = 'chat-sent-prompt';

export function SuggestionGrid({ children }: { children: ReactNode }) {
  return (
    <ul className="grid grid-cols-1 gap-2 sm:grid-cols-3 sm:gap-3 sm:[&>li:nth-child(4)]:col-span-3">{children}</ul>
  );
}

export function SuggestionCard({
  icon,
  kind,
  label,
  trailing,
  tone,
  disabled,
  onClick,
}: {
  icon: ReactNode;
  kind: string;
  label: string;
  trailing?: ReactNode;
  tone: SuggestionTone;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <li className="flex">
      <button
        type="button"
        disabled={disabled}
        onClick={event => {
          const card = event.currentTarget;
          card.style.viewTransitionName = sentPromptTransition;
          setTimeout(() => (card.style.viewTransitionName = ''), 1000);
          onClick();
        }}
        className="flex w-full cursor-pointer items-start gap-3 rounded-xl border border-border bg-card p-3 text-left transition-colors hover:border-foreground/20 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60 motion-reduce:transition-none sm:min-h-32 sm:flex-col sm:items-stretch sm:justify-between sm:gap-6 sm:p-4"
      >
        <span className="flex shrink-0 items-start justify-between gap-3 sm:w-full">
          <span aria-hidden="true" className={`flex size-9 items-center justify-center rounded-xl ${tiles[tone]}`}>
            {icon}
          </span>
          {trailing && <span className="hidden sm:inline-flex">{trailing}</span>}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-none sm:gap-1">
          <span className="flex min-h-6 items-center justify-between gap-2">
            <span className="truncate text-xs text-muted-foreground">{kind}</span>
            {trailing && <span className="shrink-0 sm:hidden">{trailing}</span>}
          </span>
          <span className="line-clamp-2 text-sm font-medium text-balance text-foreground sm:line-clamp-none sm:text-base">
            {label}
          </span>
        </span>
      </button>
    </li>
  );
}
