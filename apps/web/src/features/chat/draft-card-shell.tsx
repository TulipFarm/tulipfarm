import type { ReactNode, RefObject } from 'react';
import { ReviewCard } from '@tulipfarm/sprout/review-card';
import { Button } from '@tulipfarm/sprout/button';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { Disclosure } from '@/components/disclosure';
import { UnsavedChanges } from '@/features/tables/feedback';
import type { DraftView } from '@tulipfarm/agents/draft-contracts';

export type DraftCardShellContext = {
  draft: DraftView;
  locked: boolean;
  sending?: boolean;
  dirty: boolean;
  decide?: (decision: 'save' | 'dismiss') => void;
  result: RefObject<HTMLDivElement | null>;
  feedback: ReactNode;
  checkStatus: ReactNode;
};

export type DraftCardSharedProps = DraftCardShellContext & {
  id: string;
  sending: boolean;
  decide: (decision: 'save' | 'dismiss') => void;
};

type BadgeSpec = {
  label: string;
  variant: 'warning' | 'secondary' | 'info' | 'destructive' | 'success';
};

export function draftStatusBadges(options: {
  doing: string;
  done: string;
  pending?: BadgeSpec;
  stale?: string;
  dismissed?: string;
  failed?: string;
}): Record<DraftView['status'], BadgeSpec> {
  const doneLabel = options.done[0]!.toUpperCase() + options.done.slice(1);
  return {
    pending: options.pending ?? { label: 'Needs approval', variant: 'warning' },
    preparing: { label: options.doing.replace('…', ''), variant: 'secondary' },
    saved: { label: doneLabel, variant: 'info' },
    active: { label: 'Active', variant: 'success' },
    dismissed: { label: options.dismissed ?? 'Dismissed', variant: 'secondary' },
    stale: { label: options.stale ?? 'Out of date', variant: 'warning' },
    failed: { label: options.failed ?? `Not ${options.done}`, variant: 'destructive' },
    continued: { label: 'Continued in builder', variant: 'secondary' },
  };
}

export function TechnicalDetail({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5">
      <dt className="font-medium text-foreground">{term}</dt>
      <dd className="break-all font-mono">{children}</dd>
    </div>
  );
}

export function DraftTechnicalDetails({ id, digest, children }: { id: string; digest: string; children?: ReactNode }) {
  return (
    <Disclosure title="Technical details">
      <dl aria-label="Technical details" className="grid gap-2 text-xs text-muted-foreground">
        {children}
        <TechnicalDetail term="Draft ID">{id}</TechnicalDetail>
        <TechnicalDetail term="SHA-256">{digest}</TechnicalDetail>
      </dl>
    </Disclosure>
  );
}

export type DraftStatusMessages = {
  stale: ReactNode;
  failed: ReactNode;
  preparing: ReactNode;
  saved: ReactNode;
  dismissed: ReactNode;
  savedExtra?: ReactNode;
};

export function DraftCardShell({
  id,
  tabIndex,
  label,
  icon,
  title,
  badge,
  settled,
  shared,
  showCheckStatus = false,
  actions,
  saveLabel,
  saveVariant = 'default',
  dismissLabel = 'Not now',
  staleDismissLabel = 'Dismiss draft',
  statusMessages,
  statusBody,
  statusFooter,
  children,
}: {
  id?: string;
  tabIndex?: number;
  label: string;
  icon: ReactNode;
  title: string;
  badge: BadgeSpec;
  settled?: boolean;
  shared: DraftCardShellContext;
  showCheckStatus?: boolean;
  actions?: ReactNode;
  saveLabel?: string;
  saveVariant?: 'default' | 'destructive' | 'outline';
  dismissLabel?: string;
  staleDismissLabel?: string | null;
  statusMessages?: DraftStatusMessages;
  statusBody?: ReactNode;
  statusFooter?: ReactNode;
  children: ReactNode;
}) {
  const { draft, locked, sending, dirty, decide, result, feedback, checkStatus } = shared;
  const isSettled = settled ?? (draft.status === 'saved' || draft.status === 'dismissed' || draft.status === 'failed');
  const resolvedActions =
    actions !== undefined ? (
      actions
    ) : draft.status === 'pending' && decide && saveLabel ? (
      <>
        <Button variant={saveVariant} disabled={locked} aria-busy={sending} onClick={() => decide('save')}>
          {saveLabel}
        </Button>
        <Button variant="ghost" disabled={locked} onClick={() => decide('dismiss')}>
          {dismissLabel}
        </Button>
      </>
    ) : undefined;
  return (
    <ReviewCard
      id={id}
      tabIndex={tabIndex}
      label={label}
      icon={draft.status === 'preparing' || sending ? <Spinner aria-hidden="true" /> : icon}
      title={title}
      badge={badge}
      settled={isSettled}
      actions={resolvedActions}
      status={
        <>
          <UnsavedChanges dirty={dirty} />
          <div ref={result} tabIndex={-1} className="text-sm">
            {statusBody ??
              (statusMessages && (
                <>
                  {draft.status === 'stale' &&
                    (staleDismissLabel && decide ? (
                      <div className="space-y-2">
                        <p role="status">{statusMessages.stale}</p>
                        {!draft.outcome && (
                          <Button variant="ghost" disabled={locked} onClick={() => decide('dismiss')}>
                            {staleDismissLabel}
                          </Button>
                        )}
                      </div>
                    ) : (
                      <p role="status">{statusMessages.stale}</p>
                    ))}
                  {draft.status === 'failed' && <p role="status">{statusMessages.failed}</p>}
                  {draft.status === 'preparing' && <p role="status">{statusMessages.preparing}</p>}
                  {draft.status === 'saved' && (
                    <>
                      <p role="status">{statusMessages.saved}</p>
                      {statusMessages.savedExtra}
                    </>
                  )}
                  {draft.status === 'dismissed' && <p role="status">{statusMessages.dismissed}</p>}
                </>
              ))}
          </div>
          {statusFooter}
          {feedback}
        </>
      }
    >
      {children}
      {showCheckStatus && checkStatus}
    </ReviewCard>
  );
}
