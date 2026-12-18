import { useEffect, useState, type ComponentType } from 'react';
import { Link } from '@tanstack/react-router';
import {
  ArrowUpRightIcon,
  BranchIcon,
  CalendarIcon,
  ChartBarIcon,
  CodeIcon,
  DatabaseIcon,
  DocumentTextIcon,
  GlobeIcon,
  SparkleIcon,
  TasksIcon,
  TerminalIcon,
  UsersIcon,
  WindowIcon,
} from '@tulipfarm/icons';
import { Alert, AlertDescription, AlertTitle } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { CanvasFrame, CanvasPanel, CanvasSection, CanvasToggle, ChatSplit } from '@tulipfarm/sprout/canvas';
import { ChatPlan } from '@tulipfarm/sprout/chat-plan';
import { CodeBlock } from '@tulipfarm/sprout/code-block';
import { FileContent, FileError, LoadingFile, ViewableFileContent } from '@tulipfarm/sprout/file-viewer';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { useFilesApi } from '@/features/files/api';
import { fileRenderers } from '@/features/files/viewer/renderers';
import { renderableType } from '@/lib/file-viewer';
import { useCanvas, type CanvasContent, type CanvasItem } from './canvas-state';
import { PlanCanvas } from './plans';
import { workspaceRoute } from '@/router';
import { ActivityResultDetails } from './activity-result-card';
import { LiveBrowserCanvas } from '@/features/browser/live-browser';
import { LiveTerminalCanvas } from '@/features/code-sessions/LiveTerminalCanvas';
import { appApi } from '@/features/apps/api';
import { AppWorkspaceSidebar } from '@/features/apps/app-workspace-sidebar';
import { useApp } from '@/features/apps/queries';

import { lazyCard } from '@/components/lazy-card';

const CategoryChart = lazyCard(() => import('@tulipfarm/sprout/chart').then(module => module.CategoryChart));
const Table = lazyCard(() => import('@tulipfarm/sprout/table').then(module => module.Table));
const RecordChangesCanvas = lazyCard(() => import('./records-canvas').then(module => module.RecordChangesCanvas));
const RecordsCanvas = lazyCard(() => import('./records-canvas').then(module => module.RecordsCanvas));
const WorkflowCanvas = lazyCard(() => import('./workflow-canvas').then(module => module.WorkflowCanvas));
const GitHubBatches = lazyCard(() => import('./github-batches').then(module => module.GitHubBatches));
const LayoutCanvas = lazyCard(() => import('./layout-reply').then(module => module.LayoutCanvas));
const PackageInstallationCanvas = lazyCard(() =>
  import('@/features/packages/package-canvas').then(module => module.PackageInstallationCanvas),
);
const PackagePlanOutline = lazyCard(() =>
  import('@/features/packages/progress').then(module => module.PackagePlanOutline),
);
const SchemaCanvas = lazyCard(() => import('./schema-canvas').then(module => module.SchemaCanvas));
const CalendarReadCanvas = lazyCard(() => import('./calendar-canvas').then(module => module.CalendarReadCanvas));
const GoogleProposalReview = lazyCard(() =>
  import('@/features/google/proposals').then(module => module.GoogleProposalReview),
);
const AgentDraftCanvas = lazyCard(() => import('./agent-draft-canvas').then(module => module.AgentDraftCanvas));
const GoogleFileCanvas = lazyCard(() =>
  import('@/features/google/file-canvas').then(module => module.GoogleFileCanvas),
);
const SlackActionCanvas = lazyCard(() =>
  import('@/features/agents/slack-action').then(module => module.SlackActionCanvas),
);

const icons: Record<CanvasContent['kind'], ComponentType<{ size?: number }>> = {
  'package-plan': TasksIcon,
  'package-installation': TasksIcon,
  layout: SparkleIcon,
  'activity-result': TasksIcon,
  'github-batch': CodeIcon,
  'slack-action': TasksIcon,
  'google-action': DocumentTextIcon,
  'google-file': DocumentTextIcon,
  workflow: BranchIcon,
  'agent-draft': UsersIcon,
  records: DatabaseIcon,
  'record-changes': DatabaseIcon,
  table: DatabaseIcon,
  schema: DatabaseIcon,
  chart: ChartBarIcon,
  todo: TasksIcon,
  plan: TasksIcon,
  code: CodeIcon,
  browser: GlobeIcon,
  'live-browser': GlobeIcon,
  'live-terminal': TerminalIcon,
  'app-workspace': WindowIcon,
  file: DocumentTextIcon,
  'workspace-file': DocumentTextIcon,
  'calendar-read': CalendarIcon,
  'calendar-action': CalendarIcon,
};

export function ChatWithCanvas({
  children,
  onRetry,
  enabled = true,
}: {
  children: React.ReactNode;
  onRetry?: (item: CanvasItem) => void;
  enabled?: boolean;
}) {
  const canvas = useCanvas();
  return (
    <ChatSplit
      open={enabled && canvas.open}
      onOpenChange={canvas.setOpen}
      canvasSize={65}
      chat={children}
      canvas={
        <CanvasPanel
          tabs={canvas.items.map(item => ({
            id: item.id,
            title: item.title,
            icon: icons[item.content.kind],
            busy: item.status === 'loading',
          }))}
          activeId={canvas.activeId}
          onSelect={canvas.select}
          onCloseTab={canvas.close}
          onClose={() => canvas.setOpen(false)}
          activity={
            canvas.attention ? (
              <div className="border-b px-4 py-2 md:hidden">
                <Button variant="link" size="sm" onClick={() => canvas.setOpen(false)}>
                  {canvas.attention}. Back to chat
                </Button>
              </div>
            ) : undefined
          }
        >
          {canvas.items.map(item => (
            <div
              key={item.id}
              hidden={item.id !== canvas.activeId}
              className="flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
            >
              <CanvasItemView item={item} onRetry={onRetry} />
            </div>
          ))}
        </CanvasPanel>
      }
    />
  );
}

export function CanvasItemView({
  item,
  onRetry,
}: {
  item: CanvasItem;
  onRetry?: ((item: CanvasItem) => void) | undefined;
}) {
  if (item.status === 'loading')
    return (
      <CanvasSection title={item.title} meta="Preparing…">
        <div role="status" aria-label={`Loading ${item.title}`} className="space-y-3">
          <Skeleton shape="title" />
          <Skeleton />
          <Skeleton />
          <Skeleton shape="panel" />
        </div>
      </CanvasSection>
    );
  if (item.status === 'error')
    return (
      <StatePanel
        kind="error"
        heading="h3"
        title={`Couldn’t load ${item.title}`}
        description="The result didn’t arrive. Your chat is unchanged."
      >
        {onRetry ? (
          <Button variant="outline" onClick={() => onRetry(item)}>
            Try again
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">Ask again in the chat.</p>
        )}
      </StatePanel>
    );
  const content = item.content;
  switch (content.kind) {
    case 'package-plan':
      return (
        <CanvasSection title={item.title}>
          <PackagePlanOutline document={content.document} order={content.order} />
          <p className="text-sm text-muted-foreground">
            Choose workspace inputs and install in chat. Nothing has been installed yet.
          </p>
        </CanvasSection>
      );
    case 'package-installation':
      return (
        <PackageInstallationCanvas
          workspaceId={content.workspaceId}
          chatId={content.chatId}
          installationId={content.installationId}
        />
      );
    case 'layout':
      return <LayoutCanvas layout={content.layout} messageId={content.messageId} chatId={content.chatId} />;
    case 'activity-result':
      return <ActivityResultDetails items={content.items} />;
    case 'github-batch':
      return (
        <CanvasSection>
          <GitHubBatches
            workspaceId={content.workspaceId}
            chatId={content.chatId}
            batchId={content.batchId}
            task={content.task}
            revision=""
            variant="review"
          />
        </CanvasSection>
      );
    case 'slack-action':
      return (
        <CanvasSection>
          <SlackActionCanvas workspaceId={content.workspaceId} actionId={content.actionId} />
        </CanvasSection>
      );
    case 'workflow':
      return <WorkflowCanvas workspaceId={content.workspaceId} reference={content.reference} />;
    case 'agent-draft':
      return <AgentDraftCanvas workspaceId={content.workspaceId} chatId={content.chatId} draftId={content.draftId} />;
    case 'records':
      return <RecordsCanvas reference={content.reference} />;
    case 'record-changes':
      return <RecordChangesCanvas change={content.change} />;
    case 'calendar-read':
      return <CalendarReadCanvas result={content.result} />;
    case 'calendar-action':
      return (
        <CanvasSection>
          <GoogleProposalReview
            workspaceId={content.workspaceId}
            proposalId={content.proposalId}
            available
            focusOnLoad={false}
            variant="canvas"
          />
        </CanvasSection>
      );
    case 'google-action':
      return (
        <CanvasSection>
          <GoogleProposalReview
            workspaceId={content.workspaceId}
            proposalId={content.proposalId}
            available
            focusOnLoad={false}
            variant="canvas"
          />
        </CanvasSection>
      );
    case 'google-file':
      return <GoogleFileCanvas workspaceId={content.workspaceId} fileId={content.fileId} />;
    case 'table':
      return (
        <CanvasSection title={item.title} meta={`${content.rows.length} ${content.rows.length === 1 ? 'row' : 'rows'}`}>
          <Table<Record<string, string | number>>
            aria-label={item.title}
            caption={content.caption}
            data={content.rows.map((cells, index) => ({
              id: String(index),
              ...Object.fromEntries(cells.map((cell, column) => [`c${column}`, cell])),
            }))}
            columns={content.columns.map((header, column) => ({ key: `c${column}`, header }))}
            getRowId={row => String(row.id)}
          />
        </CanvasSection>
      );
    case 'chart':
      return (
        <CanvasSection title={item.title}>
          <CategoryChart rows={content.rows} category={content.category} series={content.series} />
        </CanvasSection>
      );
    case 'todo':
      return (
        <CanvasSection>
          <ChatPlan title={item.title} steps={content.steps} />
        </CanvasSection>
      );
    case 'plan':
      return (
        <PlanCanvas
          workspaceId={content.workspaceId}
          chatId={content.chatId}
          planId={content.planId}
          title={item.title}
        />
      );
    case 'schema':
      return (
        <SchemaCanvas
          workspaceId={content.workspaceId}
          chatId={content.chatId}
          proposalId={content.proposalId}
          title={item.title}
        />
      );
    case 'code':
      return (
        <CanvasSection>
          <CodeBlock code={content.code} language={content.language} filename={content.filename ?? item.title} />
        </CanvasSection>
      );
    case 'live-browser':
      return <LiveBrowserItem workspaceId={content.workspaceId} chatId={content.chatId} />;
    case 'live-terminal':
      return <LiveTerminalCanvas workspaceId={content.workspaceId} sessionId={content.sessionId} />;
    case 'app-workspace':
      return (
        <AppWorkspaceCanvas
          workspaceId={content.workspaceId}
          appId={content.appId}
          appTitle={content.appTitle}
          visibility={content.visibility}
          running={content.running ?? false}
          buildPassed={content.buildPassed ?? false}
        />
      );
    case 'browser':
      return (
        <CanvasSection
          title={item.title}
          meta={content.url}
          actions={
            <Button
              variant="outline"
              size="sm"
              nativeButton={false}
              render={<a href={content.url} target="_blank" rel="noopener noreferrer" />}
            >
              <ArrowUpRightIcon size="sm" aria-hidden="true" />
              Open in new tab
            </Button>
          }
        >
          <CanvasFrame src={content.url} title={item.title} />
        </CanvasSection>
      );
    case 'file':
      return <ViewableFileContent file={content.file} renderers={fileRenderers} />;
    case 'workspace-file':
      return (
        <WorkspaceFile
          workspaceId={content.workspaceId}
          fileId={content.fileId}
          name={content.name}
          mediaType={content.mediaType}
        />
      );
  }
}

type Loaded = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; bytes: ArrayBuffer; url: string };

function WorkspaceFile({
  workspaceId,
  fileId,
  name,
  mediaType,
}: {
  workspaceId: string;
  fileId: string;
  name: string;
  mediaType: string;
}) {
  const { workspace } = workspaceRoute.useRouteContext();
  const api = useFilesApi(workspaceId);
  const [attempt, setAttempt] = useState(0);
  const [content, setContent] = useState<Loaded>({ kind: 'loading' });
  useEffect(() => {
    const controller = new AbortController();
    let url: string | null = null;
    setContent({ kind: 'loading' });
    api.content(fileId, controller.signal).then(
      bytes => {
        url = URL.createObjectURL(new Blob([bytes], { type: renderableType(name, mediaType) }));
        setContent({ kind: 'ready', bytes, url });
      },
      () => {
        if (!controller.signal.aborted) setContent({ kind: 'failed' });
      },
    );
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [api, fileId, name, mediaType, attempt]);
  const retry = () => setAttempt(value => value + 1);
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-muted/40">
      <div className="shrink-0 border-b px-4 py-2">
        <Button
          variant="outline"
          size="sm"
          nativeButton={false}
          render={<Link to="/$workspaceSlug/files/$fileId" params={{ workspaceSlug: workspace.slug, fileId }} />}
        >
          Open in Files
        </Button>
      </div>
      {content.kind === 'loading' ? (
        <LoadingFile />
      ) : content.kind === 'failed' ? (
        <FileError message="The file content couldn’t be loaded. Your file is unchanged." onRetry={retry} />
      ) : (
        <FileContent
          name={name}
          mediaType={mediaType}
          bytes={content.bytes}
          url={content.url}
          onRetry={retry}
          renderers={fileRenderers}
        />
      )}
    </div>
  );
}

function AppWorkspaceCanvas({
  workspaceId,
  appId,
  appTitle,
  visibility,
  running,
  buildPassed,
}: {
  workspaceId: string;
  appId: string;
  appTitle: string;
  visibility: 'private' | 'public';
  running: boolean;
  buildPassed: boolean;
}) {
  const detail = useApp(workspaceId, appId);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const app = detail.state.kind === 'ready' ? detail.state.data : null;
  const isRunning = running || app?.draft.state === 'building' || app?.draft.state === 'editing';
  const isBuilt =
    buildPassed ||
    // oxlint-disable-next-line tulipfarm/product-copy -- A draft state identifier, not user-facing copy.
    app?.draft.state === 'preview-ready' ||
    app?.draft.state === 'live' ||
    Boolean(app?.draft.previewBuildId);
  const publishableBuildId =
    // oxlint-disable-next-line tulipfarm/product-copy -- A draft state identifier, not user-facing copy.
    app?.draft.state === 'preview-ready' || app?.draft.state === 'live'
      ? app.draft.buildId
      : (app?.draft.previewBuildId ?? null);

  const handlePublish = async () => {
    if (!app || publishing) return;
    setPublishing(true);
    setPublishError(null);
    try {
      const api = appApi(workspaceId);
      if (publishableBuildId) {
        await api.publish(appId, publishableBuildId);
      } else {
        await api.publishDraft(appId, app.draft.revision);
      }
      await detail.refresh();
    } catch (error) {
      setPublishError(error instanceof Error ? error.message : 'Could not publish this app.');
    } finally {
      setPublishing(false);
    }
  };

  const canPublish = Boolean(app && (app.role === 'edit' || app.role === null));
  return (
    <div className="flex h-full min-h-0 flex-col">
      {publishError && (
        <div className="p-3">
          <Alert variant="destructive">
            <AlertTitle>Publish failed</AlertTitle>
            <AlertDescription>{publishError}</AlertDescription>
          </Alert>
        </div>
      )}
      <div className="min-h-0 flex-1">
        <AppWorkspaceSidebar
          workspaceId={workspaceId}
          appId={appId}
          appTitle={app?.title ?? appTitle}
          visibility={app?.kind ?? visibility}
          running={isRunning}
          buildPassed={isBuilt}
          activity={[]}
          files={[]}
          onPublish={canPublish ? () => void handlePublish() : undefined}
          publishing={publishing}
        />
      </div>
    </div>
  );
}

export function ChatCanvasToggle() {
  const canvas = useCanvas();
  return canvas.items.length ? (
    <CanvasToggle open={canvas.open} count={canvas.items.length} onToggle={canvas.toggle} />
  ) : null;
}

function LiveBrowserItem({ workspaceId, chatId }: { workspaceId: string; chatId: string }) {
  const canvas = useCanvas();
  return (
    <LiveBrowserCanvas
      workspaceId={workspaceId}
      target={{ kind: 'chat', chatId }}
      onPrompt={prompt => canvas.requestComposer(prompt, [], { caretAtPrompt: true })}
    />
  );
}
