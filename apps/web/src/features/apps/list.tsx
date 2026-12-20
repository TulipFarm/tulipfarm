import { useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { Button } from '@tulipfarm/sprout/button';
import { WindowIcon } from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { RecordList } from '@tulipfarm/sprout/record-list';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { RefreshingIndicator } from '@/components/read-feedback';
import { workspaceRoute } from '@/router';
import { AppsUnavailable } from './app-page';
import { useApps } from './queries';
import { kindLabels, roleLabels, servingStatus, tulipfarmAddress } from './labels';

const statuses = {
  all: 'All statuses',
  private: 'Private',
  live: 'Live',
  draft: 'Draft',
  paused: 'Paused',
  disabled: 'Turned off',
};
const accessLevels = { all: 'All access', ...roleLabels, admin: 'Workspace admin' };

function AppFilter({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: Record<string, string>;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={next => {
        if (next) onChange(next);
      }}
    >
      <SelectTrigger size="sm" aria-label={label}>
        <SelectValue>{options[value]}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {Object.entries(options).map(([key, name]) => (
          <SelectItem key={key} value={key}>
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function AppsPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  const navigate = useNavigate();
  const read = useApps(workspace.id);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [access, setAccess] = useState('all');
  if (read.state.kind === 'unavailable')
    return (
      <PageContent>
        <PageHeader titleId="apps-heading" focusable title="Apps" />
        <AppsUnavailable />
      </PageContent>
    );
  const apps = read.state.kind === 'ready' ? read.state.data : [];
  const query = search.trim().toLowerCase();
  const matches = apps.filter(app => {
    if (status !== 'all' && status !== (servingStatus(app)?.status ?? 'private')) return false;
    if (access !== 'all' && access !== (app.role ?? 'admin')) return false;
    return [app.title, app.publicName, app.slug, app.webAddress].some(value => value?.toLowerCase().includes(query));
  });
  function clearFilters() {
    setSearch('');
    setStatus('all');
    setAccess('all');
  }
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
      {apps.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-full md:max-w-sm">
            <SearchField
              id="app-search"
              label="Find apps"
              placeholder="Search apps"
              value={search}
              onChange={setSearch}
              maxLength={255}
            />
          </div>
          <AppFilter label="App status" options={statuses} value={status} onChange={setStatus} />
          <AppFilter label="Your access" options={accessLevels} value={access} onChange={setAccess} />
        </div>
      )}
      {read.state.kind === 'ready' && read.state.refreshing && <RefreshingIndicator label="Refreshing apps…" />}
      <RecordList
        items={matches}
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
          ...(app.publicName && app.publicName !== app.title ? [{ label: 'Public name', value: app.publicName }] : []),
          {
            label: 'Address',
            value:
              app.kind === 'public'
                ? (app.webAddress ?? 'No web address yet')
                : tulipfarmAddress(workspace.slug, app.slug),
          },
          { label: 'Your access', value: accessLevels[app.role ?? 'admin'] },
        ]}
        empty={
          apps.length > 0 ? (
            <StatePanel
              kind="empty"
              heading="h2"
              title="No matching apps"
              description="Try another search or clear the filters."
            >
              <Button variant="outline" onClick={clearFilters}>
                Clear filters
              </Button>
            </StatePanel>
          ) : (
            <StatePanel
              kind="empty"
              heading="h2"
              icon={WindowIcon}
              title="No apps yet"
              description="Choose Create app to describe what you want in chat. Try it out before you publish."
            />
          )
        }
      />
    </PageContent>
  );
}
