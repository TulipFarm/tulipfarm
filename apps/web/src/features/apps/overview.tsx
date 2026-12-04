import type { ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { Alert, AlertDescription, AlertTitle } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { workspaceRoute } from '@/router';
import { appFailureMessage, type AppDetail } from './api';
import { creditPauseNote, kindLabels, roleLabels, servingStatus, tulipfarmAddress } from './labels';

export function AppOverview({ app }: { app: AppDetail }) {
  const { workspace } = workspaceRoute.useRouteContext();
  const serving = servingStatus(app);
  const rows: { label: string; description?: string; value: ReactNode }[] = [
    { label: 'Type', value: kindLabels[app.kind] },
    app.kind === 'public'
      ? {
          label: 'Web address',
          value: !app.webAddress ? (
            'Not set yet'
          ) : app.liveReleaseId ? (
            <a href={`https://${app.webAddress}`} target="_blank" rel="noreferrer" className="underline">
              {app.webAddress}
            </a>
          ) : (
            app.webAddress
          ),
        }
      : {
          label: 'TulipFarm address',
          description: 'Only people you share it with can open it.',
          value: tulipfarmAddress(workspace.slug, app.slug),
        },
    {
      label: 'Current version',
      value: app.liveRelease ? `Version ${app.liveRelease.number}` : 'Not published yet',
    },
    ...(serving
      ? [
          {
            label: 'Status',
            ...(app.stops.budgetPausedAt && !app.stops.disabledAt ? { description: creditPauseNote } : {}),
            value: <Badge variant={serving.tone}>{serving.label}</Badge>,
          },
        ]
      : []),
    { label: 'Your access', value: app.role ? roleLabels[app.role] : 'Workspace admin' },
  ];
  return (
    <>
      <PageHeader
        titleId="app-heading"
        focusable
        title={app.title}
        parent={{ label: 'Apps', link: <Link to="/$workspaceSlug/apps" params={{ workspaceSlug: workspace.slug }} /> }}
      />
      <div className="space-y-6">
        {app.stops.budgetPausedAt && !app.stops.disabledAt && (
          <Alert variant="default">
            <AlertTitle>Paused: monthly credit limit reached</AlertTitle>
            <AlertDescription>
              This app reached its own monthly credit limit (your workspace balance may still have credits).
            </AlertDescription>
          </Alert>
        )}
        {app.draft.state === 'failed' && (
          <Alert variant="destructive">
            <AlertTitle>The last build failed</AlertTitle>
            <AlertDescription>
              {appFailureMessage(app.draft.failure.code)}
              {app.draft.failure.retryable ? ' Ask in chat to try again.' : ''}
            </AlertDescription>
          </Alert>
        )}
        <SettingsGroup title="About this app" titleId="app-about">
          {rows.map(row => (
            <SettingsRow key={row.label} label={row.label} description={row.description}>
              {row.value}
            </SettingsRow>
          ))}
        </SettingsGroup>
      </div>
    </>
  );
}
