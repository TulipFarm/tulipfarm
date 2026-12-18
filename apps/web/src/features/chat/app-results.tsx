import { useEffect, useRef } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { WindowIcon } from '@tulipfarm/icons';
import { ResultCard } from '@tulipfarm/sprout/result-card';
import { appResults, type AppResultReference } from './app-result-helpers';
import { useCanvas } from './canvas-state';

export { appResults, type AppResultReference };

function appStatus(reference: AppResultReference): string {
  const kindLabel = reference.kind === 'private' ? 'Private app' : 'Public app';
  if (reference.published && reference.liveUrl) return `${kindLabel} · Live`;
  if (reference.published) return `${kindLabel} · Live`;
  if (reference.buildStatus === 'failed') return `${kindLabel} · Build failed`;
  if (reference.buildStatus === 'queued' || reference.buildStatus === 'running') return `${kindLabel} · Building`;
  if (reference.buildStatus === 'succeeded') return `${kindLabel} · Ready`;
  return kindLabel;
}

export function AppResultCard({
  workspaceId,
  workspaceSlug,
  reference,
  latest = false,
}: {
  workspaceId: string;
  workspaceSlug: string;
  reference: AppResultReference;
  latest?: boolean;
}) {
  const navigate = useNavigate();
  const canvas = useCanvas();
  const autoOpenedKey = useRef<string | null>(null);
  const isPrivate = reference.kind === 'private';
  const privatePath = `/${workspaceSlug}/apps/${reference.slug}`;
  const liveHref = isPrivate ? (reference.published ? privatePath : null) : (reference.liveUrl ?? null);
  const running = reference.buildStatus === 'queued' || reference.buildStatus === 'running';
  const buildPassed = reference.published === true || reference.buildStatus === 'succeeded';
  const state = buildPassed
    ? 'success'
    : reference.buildStatus === 'failed'
      ? 'error'
      : running
        ? 'running'
        : 'default';

  const openInCanvas = () => {
    canvas.show({
      id: `app:${reference.appId}`,
      title: reference.title,
      content: {
        kind: 'app-workspace',
        workspaceId,
        appId: reference.appId,
        appTitle: reference.title,
        visibility: reference.kind === 'private' ? 'private' : 'public',
        running,
        buildPassed,
      },
    });
  };

  useEffect(() => {
    if (!latest || canvas.delegatesOpen || canvas.activeId) return;
    if (typeof window === 'undefined' || !window.matchMedia('(min-width: 768px)').matches) return;
    const key = `${reference.appId}:${reference.buildStatus ?? 'none'}:${reference.published ? 'live' : 'draft'}`;
    if (autoOpenedKey.current === key) return;
    if (running || buildPassed) {
      autoOpenedKey.current = key;
      openInCanvas();
    }
  }, [latest, canvas.delegatesOpen, canvas.activeId, reference.appId, reference.buildStatus, reference.published]);

  const action = {
    label: 'Open app',
    onClick: openInCanvas,
  };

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
        <div className="flex items-center justify-between rounded-lg border border-border bg-muted/40 px-3 py-1.5 text-xs">
          <a
            href={liveHref}
            target={isPrivate ? undefined : '_blank'}
            rel={isPrivate ? undefined : 'noopener noreferrer'}
            onClick={event => {
              if (!isPrivate) return;
              event.preventDefault();
              void navigate({
                to: '/$workspaceSlug/apps/$appSlug',
                params: { workspaceSlug, appSlug: reference.slug },
              });
            }}
            className="truncate text-muted-foreground underline hover:text-foreground"
          >
            {liveHref}
          </a>
        </div>
      )}
    </div>
  );
}
