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
  return <ul className="grid grid-cols-1 gap-3 sm:grid-cols-3 sm:[&>li:nth-child(4)]:col-span-3">{children}</ul>;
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
        className="flex min-h-32 w-full cursor-pointer flex-col justify-between gap-6 rounded-xl border border-border bg-card p-4 text-left transition-colors hover:border-foreground/20 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60 motion-reduce:transition-none"
      >
        <span className="flex items-start justify-between gap-3">
          <span aria-hidden="true" className={`flex size-9 items-center justify-center rounded-xl ${tiles[tone]}`}>
            {icon}
          </span>
          {trailing}
        </span>
        <span className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">{kind}</span>
          <span className="text-base font-medium text-balance text-foreground">{label}</span>
        </span>
      </button>
    </li>
  );
}
