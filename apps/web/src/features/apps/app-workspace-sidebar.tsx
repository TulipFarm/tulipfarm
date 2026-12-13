import { useEffect, useState } from 'react';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@tulipfarm/sprout/tabs';
import { CodeIcon, RefreshIcon, TerminalIcon, WindowIcon } from '@tulipfarm/icons';
import { AppPreviewFrame } from './app-preview-frame';

export type AppSidebarTab = 'app' | 'activity' | 'files';

export type AppSidebarActivityEntry = {
  readonly id: string;
  readonly kind: 'thinking' | 'tool_start' | 'tool_end' | 'text' | 'build' | 'error';
  readonly label: string;
};

export function AppWorkspaceSidebar({
  workspaceId,
  appId,
  appTitle,
  visibility,
  running,
  buildPassed,
  activity,
  files,
  onPublish,
  publishing,
}: {
  workspaceId: string;
  appId: string;
  appTitle: string;
  visibility: 'private' | 'public';
  running: boolean;
  buildPassed: boolean;
  activity: readonly AppSidebarActivityEntry[];
  files: readonly string[];
  onPublish?: (() => void) | undefined;
  publishing?: boolean | undefined;
}) {
  const [tab, setTab] = useState<AppSidebarTab>(running ? 'activity' : 'app');
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (running) {
      setTab('activity');
    } else if (buildPassed) {
      setTab('app');
      setReloadKey(k => k + 1);
    }
  }, [running, buildPassed]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <WindowIcon size="sm" aria-hidden="true" />
          <span className="truncate text-sm font-medium">{appTitle}</span>
          <Badge variant="secondary">{visibility === 'private' ? 'Private' : 'Public'}</Badge>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="sm" variant="ghost" aria-label="Reload app" onClick={() => setReloadKey(k => k + 1)}>
            <RefreshIcon size="sm" aria-hidden="true" />
          </Button>
          {onPublish && (
            <Button size="sm" variant="default" disabled={running || publishing || !buildPassed} onClick={onPublish}>
              {publishing ? 'Publishing…' : 'Publish'}
            </Button>
          )}
        </div>
      </div>

      <div data-app-sidebar-tabs className="flex min-h-0 flex-1 flex-col">
        <Tabs value={tab} onValueChange={next => setTab(next as AppSidebarTab)}>
          <div className="border-b px-3 py-1.5">
            <TabsList>
              <TabsTrigger value="app">
                <WindowIcon size="xs" aria-hidden="true" />
                <span>App</span>
              </TabsTrigger>
              <TabsTrigger value="activity">
                <TerminalIcon size="xs" aria-hidden="true" />
                <span>Activity</span>
              </TabsTrigger>
              <TabsTrigger value="files">
                <CodeIcon size="xs" aria-hidden="true" />
                <span>Files</span>
              </TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value="app">
            <div className="min-h-0 flex-1">
              <AppPreviewFrame
                workspaceId={workspaceId}
                appId={appId}
                title={appTitle}
                mode="draft"
                reloadKey={reloadKey}
              />
            </div>
          </TabsContent>

          <TabsContent value="activity">
            <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
              {activity.length === 0 ? (
                <StatePanel
                  kind="empty"
                  heading="h3"
                  icon={TerminalIcon}
                  title="No activity yet"
                  description="Send a message in App mode to see live harness activity."
                />
              ) : (
                activity.map(entry => (
                  <div key={entry.id} className="rounded-md border px-2.5 py-1.5 text-xs">
                    <span className="font-mono text-muted-foreground">{entry.label}</span>
                  </div>
                ))
              )}
            </div>
          </TabsContent>

          <TabsContent value="files">
            <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-3">
              {files.length === 0 ? (
                <StatePanel
                  kind="empty"
                  heading="h3"
                  icon={CodeIcon}
                  title="No files changed yet"
                  description="Modified files from the app harness will appear here."
                />
              ) : (
                files.map(file => (
                  <div key={file} className="rounded-md border px-2.5 py-1.5 font-mono text-xs">
                    {file}
                  </div>
                ))
              )}
            </div>
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}
