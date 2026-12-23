import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { AddIcon, MoreIcon, PauseIcon, PlayIcon, RefreshIcon, ShareIcon } from '@tulipfarm/icons';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { AppIcon } from '@/features/integrations/app-icon';
import { useWorkflowChanges, useWorkflowProviders } from '@/features/workflows/queries';
import { sourceApps } from '@/features/workflows/source-catalog';
import {
  AddSourceDialog,
  ReplaceTokenDialog,
  ShareSourceDialog,
  SourceCommandProblem,
  useSourceCommand,
  type WorkflowSource,
} from '@/features/workflows/source-dialogs';
import { workspaceRoute } from '@/router';

const searchThreshold = 8;
type Open = { kind: 'add' } | { kind: 'share' | 'token'; source: WorkflowSource } | null;

function SourceRow({
  workspaceId,
  source,
  changed,
  onOpen,
}: {
  workspaceId: string;
  source: WorkflowSource;
  changed: () => Promise<void>;
  onOpen: (open: Open) => void;
}) {
  const command = useSourceCommand(workspaceId, changed);
  const app = sourceApps[source.source.provider];
  const { manage, rotate } = source.capabilities;
  const canSwitch = source.enabled || source.authorized;
  const unconfirmed = command.state.kind === 'unconfirmed';
  const sending = command.state.kind === 'sending';
  return (
    <li className="space-y-3 rounded-2xl border border-border bg-card p-4">
      <div className="flex items-center gap-3">
        <AppIcon brand={app.brand} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium" title={source.name}>
            {source.name}
          </p>
          <p className="truncate text-xs text-muted-foreground">
            {rotate ? app.name : manage ? `${app.name} · You can manage this` : app.name}
          </p>
          {!rotate && !manage && <p className="text-xs text-muted-foreground">Shared with you</p>}
        </div>
        <Badge variant={!source.authorized ? 'warning' : source.enabled ? 'success' : 'secondary'}>
          {!source.authorized ? 'Not working' : source.enabled ? 'On' : 'Off'}
        </Badge>
        {manage && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Actions for ${source.name}`}
                  disabled={sending || unconfirmed}
                  aria-busy={sending}
                />
              }
            >
              <MoreIcon aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuGroup>
                <DropdownMenuItem onClick={() => onOpen({ kind: 'share', source })}>
                  <ShareIcon size="sm" aria-hidden="true" />
                  Share
                </DropdownMenuItem>
                {rotate && (
                  <DropdownMenuItem onClick={() => onOpen({ kind: 'token', source })}>
                    <RefreshIcon size="sm" aria-hidden="true" />
                    Replace token
                  </DropdownMenuItem>
                )}
                {canSwitch && (
                  <DropdownMenuItem onClick={() => void command.update(source, { enabled: !source.enabled })}>
                    {source.enabled ? (
                      <PauseIcon size="sm" aria-hidden="true" />
                    ) : (
                      <PlayIcon size="sm" aria-hidden="true" />
                    )}
                    {source.enabled ? 'Turn off' : 'Turn on'}
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {!source.authorized && (
        <p className="text-sm text-muted-foreground">
          The person who connected this has left the workspace. Add it again to keep using it.
        </p>
      )}
      <SourceCommandProblem command={command} />
      {unconfirmed && (
        <Button variant="outline" size="sm" onClick={() => void command.retry()}>
          Try again
        </Button>
      )}
    </li>
  );
}

export default function WorkflowSourcesPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  const read = useWorkflowProviders(workspace.id);
  const { providers: changed } = useWorkflowChanges();
  const [open, setOpen] = useState<Open>(null);
  const [query, setQuery] = useState('');
  const close = () => setOpen(null);
  const { state } = read;
  const sources = state.kind === 'ready' ? state.data : [];
  const needle = query.trim().toLowerCase();
  const visible = sources.filter(source =>
    `${source.name} ${sourceApps[source.source.provider].name}`.toLowerCase().includes(needle),
  );
  const add = (
    <Button size="sm" onClick={() => setOpen({ kind: 'add' })}>
      <AddIcon data-icon="inline-start" aria-hidden="true" />
      Add source
    </Button>
  );
  const retry = (
    <Button variant="outline" onClick={() => void read.refresh()}>
      Try again
    </Button>
  );
  return (
    <PageContent>
      <div className="mx-auto w-full max-w-4xl space-y-6">
        <PageHeader
          title="Workflow sources"
          description="Sheets, channels, inboxes and forms that can start a workflow when something new arrives."
          back={{
            label: 'Back to integrations',
            link: <Link to="/$workspaceSlug/integrations" params={{ workspaceSlug: workspace.slug }} />,
          }}
          actions={state.kind === 'ready' && sources.length > 0 ? add : undefined}
        />
        {state.kind === 'loading' && (
          <StatePanel kind="loading" title="Loading sources" description="Checking what you can use." />
        )}
        {state.kind === 'unavailable' && (
          <StatePanel
            kind="unavailable"
            title="Sources aren’t available"
            description="Your access may have changed. Ask a workspace admin for help."
          >
            {retry}
          </StatePanel>
        )}
        {state.kind === 'error' && (
          <StatePanel kind="error" title="Sources couldn’t load" description="Nothing was changed.">
            {retry}
          </StatePanel>
        )}
        {state.kind === 'ready' && state.error && (
          <Alert variant="destructive">
            <AlertDescription>
              <div className="flex flex-wrap items-center justify-between gap-3">
                These may be out of date.
                {retry}
              </div>
            </AlertDescription>
          </Alert>
        )}
        {state.kind === 'ready' && !sources.length && (
          <StatePanel
            kind="empty"
            title="No sources yet"
            description="Add one yourself, or ask a teammate to share theirs with you."
          >
            {add}
          </StatePanel>
        )}
        {sources.length > searchThreshold && (
          <SearchField
            id="workflow-source-search"
            label="Search sources"
            placeholder="Search sources"
            value={query}
            onChange={setQuery}
          />
        )}
        {visible.length > 0 && (
          <ul aria-label="Workflow sources" className="space-y-3">
            {visible.map(source => (
              <SourceRow
                key={source.id}
                workspaceId={workspace.id}
                source={source}
                changed={changed}
                onOpen={setOpen}
              />
            ))}
          </ul>
        )}
        {sources.length > 0 && !visible.length && (
          <p role="status" className="text-sm text-muted-foreground">
            No sources match “{query.trim()}”.
          </p>
        )}
        {open?.kind === 'add' && <AddSourceDialog workspaceId={workspace.id} changed={changed} onClose={close} />}
        {open?.kind === 'token' && (
          <ReplaceTokenDialog workspaceId={workspace.id} source={open.source} changed={changed} onClose={close} />
        )}
        {open?.kind === 'share' && (
          <ShareSourceDialog workspaceId={workspace.id} source={open.source} changed={changed} onClose={close} />
        )}
      </div>
    </PageContent>
  );
}
