import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { Alert, AlertDescription, AlertTitle } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { Tabs, TabsList, TabsTrigger } from '@tulipfarm/sprout/tabs';
import { ChatIcon, CheckIcon, CopyIcon, ExternalLinkIcon, GlobeIcon, RefreshIcon, WindowIcon } from '@tulipfarm/icons';
import { workspaceRoute } from '@/router';
import { appApi, appFailureMessage, type AppDetail } from './api';
import { AppPreviewFrame } from './app-preview-frame';
import { creditPauseNote, kindLabels, roleLabels, servingStatus, tulipfarmAddress } from './labels';

export function AppOverview({ app, onRefresh }: { app: AppDetail; onRefresh?: (() => Promise<void>) | undefined }) {
  const { workspace } = workspaceRoute.useRouteContext();
  const navigate = useNavigate();
  const serving = servingStatus(app);
  const canEdit = app.role === 'edit' || app.role === null;
  const hasLive = Boolean(app.liveRelease);
  const hasDraftBuild =
    // oxlint-disable-next-line tulipfarm/product-copy -- A draft state identifier, not user-facing copy.
    app.draft.state === 'preview-ready' || app.draft.state === 'live' || Boolean(app.draft.previewBuildId);
  const isBuilding = app.draft.state === 'building' || app.draft.state === 'editing';
  const publishableBuildId =
    // oxlint-disable-next-line tulipfarm/product-copy -- A draft state identifier, not user-facing copy.
    app.draft.state === 'preview-ready' || app.draft.state === 'live'
      ? app.draft.buildId
      : (app.draft.previewBuildId ?? null);
  const canPublish =
    canEdit &&
    !isBuilding &&
    (Boolean(publishableBuildId) || app.draft.state === 'saved') &&
    (!hasLive || app.draft.state !== 'live');

  const [previewMode, setPreviewMode] = useState<'live' | 'draft'>(hasLive ? 'live' : 'draft');
  const [reloadKey, setReloadKey] = useState(0);
  const [copied, setCopied] = useState(false);
  const [openingChat, setOpeningChat] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const effectivePreviewMode: 'live' | 'draft' =
    previewMode === 'live' && hasLive ? 'live' : hasDraftBuild ? 'draft' : 'live';
  const showPreview = hasLive || hasDraftBuild;

  const fullAddress =
    app.kind === 'public'
      ? app.webAddress
        ? `https://${app.webAddress}`
        : null
      : `${window.location.origin}${tulipfarmAddress(workspace.slug, app.slug)}`;

  const handleCopyUrl = async () => {
    if (!fullAddress) return;
    try {
      await navigator.clipboard.writeText(fullAddress);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  const handleOpenChat = async () => {
    if (openingChat) return;
    setOpeningChat(true);
    setActionError(null);
    try {
      const chatId = await appApi(workspace.id).chat(app.id);
      await navigate({
        to: '/$workspaceSlug/chat/$chatId',
        params: { workspaceSlug: workspace.slug, chatId },
      });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not open app chat.');
    } finally {
      setOpeningChat(false);
    }
  };

  const handlePublish = async () => {
    if (publishing) return;
    setPublishing(true);
    setActionError(null);
    try {
      const api = appApi(workspace.id);
      if (publishableBuildId) {
        await api.publish(app.id, publishableBuildId);
      } else {
        await api.publishDraft(app.id, app.draft.revision);
      }
      await onRefresh?.();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not publish this app.');
    } finally {
      setPublishing(false);
    }
  };

  const rows: { label: string; description?: string; value: ReactNode }[] = [
    { label: 'Type', value: kindLabels[app.kind] },
    app.kind === 'public'
      ? {
          label: 'Web address',
          value: !app.webAddress ? (
            'Not set yet'
          ) : app.liveReleaseId ? (
            <a href={`https://${app.webAddress}`} target="_blank" rel="noreferrer" className="underline">
              {`https://${app.webAddress}`}
            </a>
          ) : (
            <span className="font-mono text-sm">{`https://${app.webAddress}`}</span>
          ),
        }
      : {
          label: 'TulipFarm address',
          description: 'Only people you share it with can open it.',
          value: <span className="font-mono text-sm">{tulipfarmAddress(workspace.slug, app.slug)}</span>,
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
        actions={
          <div className="flex items-center gap-2">
            {canEdit && (
              <Button variant="outline" size="sm" disabled={openingChat} onClick={() => void handleOpenChat()}>
                <ChatIcon size="sm" aria-hidden="true" />
                <span>{openingChat ? 'Opening…' : 'Edit in chat'}</span>
              </Button>
            )}
            {app.kind === 'public' && app.webAddress && app.liveReleaseId && (
              <Button
                variant="outline"
                size="sm"
                nativeButton={false}
                render={<a href={`https://${app.webAddress}`} target="_blank" rel="noreferrer" />}
              >
                <ExternalLinkIcon size="sm" aria-hidden="true" />
                <span>Open live</span>
              </Button>
            )}
            {canPublish && (
              <Button variant="default" size="sm" disabled={publishing} onClick={() => void handlePublish()}>
                {publishing ? 'Publishing…' : 'Publish'}
              </Button>
            )}
          </div>
        }
      />

      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
        {actionError && (
          <Alert variant="destructive">
            <AlertTitle>Action failed</AlertTitle>
            <AlertDescription>{actionError}</AlertDescription>
          </Alert>
        )}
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

        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-muted/30 px-4 py-2.5">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <GlobeIcon size="sm" aria-hidden="true" />
              {fullAddress ? (
                app.liveReleaseId && app.kind === 'public' ? (
                  <a
                    href={fullAddress}
                    target="_blank"
                    rel="noreferrer"
                    className="truncate font-mono text-xs text-foreground underline underline-offset-2 hover:text-primary"
                  >
                    {fullAddress}
                  </a>
                ) : (
                  <span className="truncate font-mono text-xs text-foreground">{fullAddress}</span>
                )
              ) : (
                <span className="text-xs text-muted-foreground">Web address not assigned yet</span>
              )}
              {serving && <Badge variant={serving.tone}>{serving.label}</Badge>}
              <Badge variant="outline">{kindLabels[app.kind]}</Badge>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {hasLive && hasDraftBuild && (
                <Tabs value={effectivePreviewMode} onValueChange={next => setPreviewMode(next as 'live' | 'draft')}>
                  <TabsList>
                    <TabsTrigger value="live">Live</TabsTrigger>
                    <TabsTrigger value="draft">Draft</TabsTrigger>
                  </TabsList>
                </Tabs>
              )}
              {fullAddress && (
                <Button size="sm" variant="ghost" onClick={() => void handleCopyUrl()}>
                  {copied ? <CheckIcon size="sm" aria-hidden="true" /> : <CopyIcon size="sm" aria-hidden="true" />}
                  <span>{copied ? 'Copied' : 'Copy URL'}</span>
                </Button>
              )}
              {showPreview && (
                <Button size="sm" variant="ghost" aria-label="Reload app" onClick={() => setReloadKey(k => k + 1)}>
                  <RefreshIcon size="sm" aria-hidden="true" />
                </Button>
              )}
            </div>
          </div>

          {showPreview ? (
            <div className="h-160 w-full bg-background">
              <AppPreviewFrame
                workspaceId={workspace.id}
                appId={app.id}
                title={app.title}
                mode={effectivePreviewMode}
                reloadKey={reloadKey}
              />
            </div>
          ) : isBuilding ? (
            <div className="p-8">
              <StatePanel
                kind="loading"
                heading="h2"
                icon={WindowIcon}
                title="Building app"
                description="Your app will appear here as soon as the build finishes."
              />
            </div>
          ) : (
            <div className="p-8">
              <StatePanel
                kind="empty"
                heading="h2"
                icon={WindowIcon}
                title="Not built yet"
                description="Open this app in chat to build its first version and view it here."
              >
                {canEdit && (
                  <Button variant="default" disabled={openingChat} onClick={() => void handleOpenChat()}>
                    <ChatIcon size="sm" aria-hidden="true" />
                    <span>{openingChat ? 'Opening…' : 'Edit in chat'}</span>
                  </Button>
                )}
              </StatePanel>
            </div>
          )}
        </div>

        <div className="max-w-3xl">
          <SettingsGroup title="About this app" titleId="app-about">
            {rows.map(row => (
              <SettingsRow key={row.label} label={row.label} description={row.description}>
                {row.value}
              </SettingsRow>
            ))}
          </SettingsGroup>
        </div>
      </div>
    </>
  );
}
