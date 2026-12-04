import { useNavigate } from '@tanstack/react-router';
import { WindowIcon } from '@tulipfarm/icons';
import { ResultCard } from '@tulipfarm/sprout/result-card';
import { appResults, type AppResultReference } from './app-result-helpers';

export { appResults, type AppResultReference };

function appStatus(reference: AppResultReference): string {
  const kindLabel = reference.kind === 'private' ? 'Private app' : 'Public app';
  if (reference.published && reference.liveUrl) return `${kindLabel} · Live`;
  if (reference.published) return `${kindLabel} · Live`;
  if (reference.buildStatus === 'failed') return `${kindLabel} · Build failed`;
  if (reference.buildStatus === 'queued' || reference.buildStatus === 'running') return `${kindLabel} · Building`;
  if (reference.buildStatus === 'succeeded') return `${kindLabel} · Built`;
  return kindLabel;
}

export function AppResultCard({ workspaceSlug, reference }: { workspaceSlug: string; reference: AppResultReference }) {
  const navigate = useNavigate();
  const isPrivate = reference.kind === 'private';
  const privatePath = `/${workspaceSlug}/apps/${reference.slug}`;
  const liveHref = isPrivate ? (reference.published ? privatePath : null) : (reference.liveUrl ?? null);
  const state =
    reference.published || reference.buildStatus === 'succeeded'
      ? 'success'
      : reference.buildStatus === 'failed'
        ? 'error'
        : reference.buildStatus === 'queued' || reference.buildStatus === 'running'
          ? 'running'
          : 'default';

  const action = liveHref
    ? {
        label: 'Open',
        onClick: () => {
          if (isPrivate)
            void navigate({
              to: '/$workspaceSlug/apps/$appSlug',
              params: { workspaceSlug, appSlug: reference.slug },
            });
          else window.open(liveHref, '_blank', 'noopener,noreferrer');
        },
      }
    : undefined;

  return (
    <div className="flex w-full flex-col gap-2">
      <ResultCard
        title={reference.title}
        kind="Activity"
        apps={[]}
        icon={<WindowIcon size="lg" />}
        state={state}
        status={appStatus(reference)}
        action={action}
      />
      {liveHref && (
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-center justify-between border-b border-border bg-muted/40 px-3 py-1.5">
            <a
              href={liveHref}
              target={isPrivate ? undefined : '_blank'}
              rel={isPrivate ? undefined : 'noopener noreferrer'}
              className="truncate text-xs text-muted-foreground underline hover:text-foreground"
            >
              {liveHref}
            </a>
          </div>
          <iframe
            src={liveHref}
            title={reference.title}
            sandbox={isPrivate ? undefined : 'allow-scripts allow-same-origin allow-forms allow-popups'}
            loading="lazy"
            className="h-96 w-full border-0 bg-background"
          />
        </div>
      )}
    </div>
  );
}
