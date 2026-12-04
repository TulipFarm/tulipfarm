import { useNavigate } from '@tanstack/react-router';
import { WindowIcon } from '@tulipfarm/icons';
import { ResultCard } from '@tulipfarm/sprout/result-card';
import type { ConversationMessage } from './conversation-api';

export type AppResultReference = NonNullable<ConversationMessage['tools'][number]['apps']>[number];

export function appResults(tools: ConversationMessage['tools']): AppResultReference[] {
  const byId = new Map<string, AppResultReference>();
  for (const tool of tools) {
    if (tool.status !== 'completed' || !tool.apps?.length) continue;
    for (const reference of tool.apps) {
      const previous = byId.get(reference.appId);
      byId.set(reference.appId, {
        ...previous,
        ...reference,
        kind: reference.kind ?? previous?.kind,
        buildStatus: reference.buildStatus ?? previous?.buildStatus,
      });
    }
  }
  return [...byId.values()];
}

function appStatus(reference: AppResultReference): string {
  const kindLabel = reference.kind === 'private' ? 'Private app' : 'Public app';
  if (reference.buildStatus === 'succeeded') return `${kindLabel} · Draft built · Ready to open in the editor`;
  if (reference.buildStatus === 'failed') return `${kindLabel} · Draft build failed · Open the editor to inspect`;
  if (reference.buildStatus === 'queued' || reference.buildStatus === 'running') return `${kindLabel} · Draft building`;
  return `${kindLabel} · Draft · Not published yet`;
}

export function AppResultCard({ workspaceSlug, reference }: { workspaceSlug: string; reference: AppResultReference }) {
  const navigate = useNavigate();
  const state =
    reference.buildStatus === 'succeeded'
      ? 'success'
      : reference.buildStatus === 'failed'
        ? 'error'
        : reference.buildStatus === 'queued' || reference.buildStatus === 'running'
          ? 'running'
          : 'default';
  return (
    <div className="w-full">
      <ResultCard
        title={reference.title}
        kind="Activity"
        apps={[]}
        icon={<WindowIcon size="lg" />}
        state={state}
        status={appStatus(reference)}
        action={{
          label: 'Open in editor',
          onClick: () =>
            void navigate({
              to: '/$workspaceSlug/apps/$appSlug/edit',
              params: { workspaceSlug, appSlug: reference.slug },
            }),
        }}
      />
    </div>
  );
}
