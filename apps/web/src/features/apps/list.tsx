import { Link, useNavigate } from '@tanstack/react-router';
import { Button } from '@tulipfarm/sprout/button';
import { WindowIcon } from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { RecordList } from '@tulipfarm/sprout/record-list';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { RefreshingIndicator } from '@/components/read-feedback';
import { workspaceRoute } from '@/router';
import { AppsUnavailable } from './app-page';
import { useApps } from './queries';
import { kindLabels, roleLabels, servingStatus, tulipfarmAddress } from './labels';

export function AppsPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  const navigate = useNavigate();
  const read = useApps(workspace.id);
  if (read.state.kind === 'unavailable')
    return (
      <PageContent>
        <PageHeader titleId="apps-heading" focusable title="Apps" />
        <AppsUnavailable />
      </PageContent>
    );
  const apps = read.state.kind === 'ready' ? read.state.data : [];
  return (
    <PageContent>
      <PageHeader
        titleId="apps-heading"
        focusable
        title="Apps"
        actions={
          <Button
            nativeButton={false}
            render={<Link to="/$workspaceSlug" params={{ workspaceSlug: workspace.slug }} search={{ mode: 'app' }} />}
          >
            Create app
          </Button>
        }
        description="Tools your workspace builds in chat. Private apps stay inside TulipFarm. Public apps get their own web address."
      />
      {read.state.kind === 'ready' && read.state.refreshing && <RefreshingIndicator label="Refreshing apps…" />}
      <RecordList
        items={apps}
        label="Apps"
        status={read.state.kind === 'loading' ? 'loading' : read.state.kind === 'error' ? 'error' : 'ready'}
        error={read.state.kind === 'error' ? read.state.message : undefined}
        onRetry={() => void read.refresh()}
        onItemOpen={app => {
          if (app.kind === 'public' && app.webAddress && app.liveReleaseId) {
            window.open(`https://${app.webAddress}`, '_blank', 'noopener,noreferrer');
            return;
          }
          void navigate({
            to: '/$workspaceSlug/apps/$appSlug',
            params: { workspaceSlug: workspace.slug, appSlug: app.slug },
          });
        }}
        badges={app => {
          const serving = servingStatus(app);
          return (
            <>
              <Badge variant="outline">{kindLabels[app.kind]}</Badge>
              {serving && <Badge variant={serving.tone}>{serving.label}</Badge>}
            </>
          );
        }}
        values={app => [
          {
            label: 'Address',
            value:
              app.kind === 'public'
                ? (app.webAddress ?? 'No web address yet')
                : tulipfarmAddress(workspace.slug, app.slug),
          },
          { label: 'Your access', value: app.role ? roleLabels[app.role] : 'Workspace admin' },
        ]}
        empty={
          <StatePanel
            kind="empty"
            heading="h2"
            icon={WindowIcon}
            title="No apps yet"
            description="Choose Create app to describe what you want in chat. Try it out before you publish."
          />
        }
      />
    </PageContent>
  );
}
