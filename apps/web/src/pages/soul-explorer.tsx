import { useCallback, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { workspaceRoute } from '@/router';
import { Button } from '@tulipfarm/sprout/button';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { useWorkspaceSettings } from '@/features/settings/queries';
import { SoulExplorer } from '@/features/soul-explorer/explorer';

export function SoulExplorerPage() {
  const { workspace, user, membershipId } = workspaceRoute.useRouteContext();
  return (
    <WorkspaceSoul
      key={`${user.id}:${workspace.id}:${membershipId}`}
      workspaceId={workspace.id}
      slug={workspace.slug}
    />
  );
}

function WorkspaceSoul({ workspaceId, slug }: { workspaceId: string; slug: string }) {
  const settings = useWorkspaceSettings(workspaceId);
  const [denied, setDenied] = useState(false);
  const accessLost = useCallback(() => {
    setDenied(true);
    void settings.refresh();
  }, [settings.refresh]);
  const allowed =
    !denied &&
    settings.state.kind === 'ready' &&
    !settings.state.error &&
    settings.state.data.settings.canManage &&
    settings.state.data.membership.role === 'admin';
  return (
    <PageContent data-task-page="">
      <PageHeader
        title="Soul repository"
        back={{ label: 'Settings', link: <Link to="/$workspaceSlug/settings" params={{ workspaceSlug: slug }} /> }}
      />
      {allowed ? (
        <SoulExplorer workspaceId={workspaceId} denied={accessLost} />
      ) : settings.state.kind === 'loading' ? (
        <StatePanel kind="loading" title="Checking access" description="Loading workspace settings." />
      ) : settings.state.kind === 'error' ? (
        <StatePanel kind="error" title="Could not check access" description="Retry to load workspace settings.">
          <Button onClick={() => void settings.refresh()}>Retry access check</Button>
        </StatePanel>
      ) : (
        <StatePanel
          kind="unavailable"
          title="Soul is unavailable"
          description="This screen requires workspace admin access."
        />
      )}
    </PageContent>
  );
}
