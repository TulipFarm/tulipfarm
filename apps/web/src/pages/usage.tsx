import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { workspaceRoute } from '@/router';
import { UsageExplorer } from '@/features/usage/usage-explorer';

export function UsagePage() {
  const { workspace } = workspaceRoute.useRouteContext();
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <PageContent>
        <PageHeader
          title="Usage & spend"
          description="Operational spend across workflows, agents, models, compute, and storage — with monthly pace and daily caps."
        />
        <UsageExplorer key={workspace.id} workspaceId={workspace.id} />
      </PageContent>
    </div>
  );
}
