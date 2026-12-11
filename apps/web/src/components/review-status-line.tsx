import type { ReactNode } from 'react';

export function ReviewStatusLine({
  titleId,
  icon,
  title,
  breakAllTitle,
  status,
}: {
  titleId: string;
  icon: ReactNode;
  title: ReactNode;
  breakAllTitle?: boolean;
  status?: ReactNode;
}) {
  return (
    <section
      aria-labelledby={titleId}
      className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-xl border border-border bg-card px-3 py-2 text-sm text-card-foreground"
    >
      <span className="text-muted-foreground">{icon}</span>
      <h4 id={titleId} className={breakAllTitle ? 'min-w-0 font-medium break-all' : 'font-medium'}>
        {title}
      </h4>
      {status && (
        <p role="status" className="min-w-0 text-muted-foreground">
          {status}
        </p>
      )}
    </section>
  );
}
