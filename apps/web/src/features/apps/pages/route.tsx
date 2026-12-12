import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { Button } from '@tulipfarm/sprout/button';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { WindowIcon } from '@tulipfarm/icons';
import { workspaceRoute } from '@/router';
import type { AppDetail } from '../api';
import { AppGate } from '../app-page';
import { AppPreviewFrame } from '../app-preview-frame';
import { AppOverview } from '../overview';

export function LivePage({ app, missing }: { app: AppDetail; slug?: string | undefined; missing?: ReactNode }) {
  const { workspace } = workspaceRoute.useRouteContext();
  if (app.kind !== 'private')
    return (
      <StatePanel
        kind="unavailable"
        heading="h2"
        icon={WindowIcon}
        title="Page not found"
        description="This app has no page at this address."
      >
        <Button
          variant="outline"
          nativeButton={false}
          render={
            <Link to="/$workspaceSlug/apps/$appSlug" params={{ workspaceSlug: workspace.slug, appSlug: app.slug }} />
          }
        >
          Back to app
        </Button>
      </StatePanel>
    );
  if (!app.liveRelease) {
    return missing ? <>{missing}</> : <AppOverview app={app} />;
  }
  return (
    <div className="h-screen w-full">
      <AppPreviewFrame workspaceId={workspace.id} appId={app.id} title={app.title} mode="live" />
    </div>
  );
}

export function AppHomePage() {
  return (
    <PageContent>
      <AppGate>
        {app =>
          app.kind === 'private' ? (
            <LivePage app={app} missing={<AppOverview app={app} />} />
          ) : (
            <AppOverview app={app} />
          )
        }
      </AppGate>
    </PageContent>
  );
}

export function AppPagePage() {
  return (
    <PageContent>
      <AppGate>{app => <LivePage app={app} />}</AppGate>
    </PageContent>
  );
}
