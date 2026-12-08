import { CheckCircleIcon, CloseIcon, RefreshIcon } from '@tulipfarm/icons';
import { EntityAvatar } from '@tulipfarm/sprout/avatar';
import { Button } from '@tulipfarm/sprout/button';
import { Spinner } from '@tulipfarm/sprout/spinner';

export type HelloLearningStatus =
  | {
      kind: 'running';
      companyName: string;
      website: string;
      domain: string;
      favicon?: string | undefined;
    }
  | {
      kind: 'ready';
      companyName: string;
      website: string;
      domain: string;
      favicon?: string | undefined;
      pageCount: number;
    }
  | {
      kind: 'error';
      companyName: string;
      website: string;
      domain: string;
      favicon?: string | undefined;
    };

export function HelloLearningCard({
  status,
  onViewBrief,
  onRetry,
  onDismiss,
}: {
  status: HelloLearningStatus;
  onViewBrief: () => void;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const title =
    status.kind === 'running'
      ? `Learning about ${status.companyName}`
      : status.kind === 'ready'
        ? `Learned about ${status.companyName}`
        : `Couldn’t read ${status.companyName}`;

  const pageCountLabel =
    status.kind === 'ready' ? `${status.pageCount} ${status.pageCount === 1 ? 'page' : 'pages'} read` : null;

  return (
    <aside
      aria-label="Website learning status"
      aria-live="polite"
      className="pointer-events-auto absolute top-3 inset-x-3 z-20 rounded-xl border border-border bg-card/95 px-3 py-2.5 text-card-foreground shadow-sm backdrop-blur-sm sm:left-auto sm:w-60"
    >
      <div className="flex items-start gap-2.5">
        <EntityAvatar
          seed={status.domain}
          name={status.companyName}
          image={status.favicon ?? null}
          size="sm"
          shape="square"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium text-foreground">{title}</p>
          <p className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
            {status.kind === 'running' && (
              <>
                <Spinner aria-hidden="true" />
                <span className="truncate">Reading {status.domain}…</span>
              </>
            )}
            {status.kind === 'ready' && (
              <>
                <CheckCircleIcon size="xs" className="shrink-0 text-primary" aria-hidden="true" />
                <span className="truncate">{pageCountLabel}</span>
              </>
            )}
            {status.kind === 'error' && <span className="truncate text-destructive">{status.domain}</span>}
          </p>
        </div>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="Dismiss status" onClick={onDismiss}>
          <CloseIcon size="xs" aria-hidden="true" />
        </Button>
      </div>
      {status.kind === 'ready' && (
        <div className="mt-2 flex justify-end">
          <Button type="button" size="sm" variant="outline" onClick={onViewBrief}>
            View brief
          </Button>
        </div>
      )}
      {status.kind === 'error' && (
        <div className="mt-2 flex justify-end">
          <Button type="button" size="sm" variant="outline" onClick={onRetry}>
            <RefreshIcon size="xs" aria-hidden="true" />
            Try again
          </Button>
        </div>
      )}
    </aside>
  );
}
