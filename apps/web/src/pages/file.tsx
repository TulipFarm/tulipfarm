import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import {
  BookIcon,
  BriefcaseIcon,
  ChatIcon,
  ChevronLeftIcon,
  DeleteIcon,
  DownloadIcon,
  EditIcon,
  FolderMoveIcon,
  HistoryIcon,
  InfoIcon,
  LinkIcon,
  MoreIcon,
  ShareIcon,
} from '@tulipfarm/icons';
import { fileRoute, workspaceRoute } from '@/router';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { FileContent, FileError, LoadingFile } from '@tulipfarm/sprout/file-viewer';
import { RefreshingIndicator } from '@/components/read-feedback';
import { fileRenderers } from '@/features/files/viewer/renderers';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import {
  errorMessage,
  fileKeys,
  useFilesApi,
  useFilesChanges,
  type FileSummary,
  type ViewerSearch,
} from '@/features/files/api';
import { DetailsDialog } from '@/features/files/details';
import { VersionsDialog } from '@/features/files/versions';
import { GenerationDetails } from '@/features/files/generation';
import { trashFailure, useSetTrashed, type FileNotice } from '@/features/files/item-actions';
import { MoveDialog, moveNotice, type MoveOutcome } from '@/features/files/move';
import { RenameDialog } from '@/features/files/operations';
import { copyLink, SharingDialog } from '@/features/files/sharing';
import { UseInChatDialog } from '@/features/files/use-in-chat';
import { AddToKnowledgeDialog } from '@/features/files/add-to-knowledge';
import { AddToProjectDialog } from '@/features/files/add-to-project';
import { formatFileSize, renderableType } from '@/lib/file-viewer';
import { useFeatureRead, useFeatureScope } from '@/lib/query';
import { useIsMobile } from '@/hooks/use-mobile';
import { deniedStatus } from '@/lib/query/policy';

type Content = { kind: 'loading' } | { kind: 'ready'; bytes: ArrayBuffer; url: string } | { kind: 'failed' };
type DownloadIcon = { kind: 'idle' } | { kind: 'sending' } | { kind: 'failed' };

export function FilePage() {
  const scope = useFeatureScope();
  const { fileId } = fileRoute.useParams();
  const search = fileRoute.useSearch();
  if (scope.kind !== 'workspace') return null;
  return (
    <Viewer
      key={`${scope.membershipId}:${fileId}`}
      workspaceId={scope.workspaceId}
      membershipId={scope.membershipId}
      fileId={fileId}
      search={search}
    />
  );
}

function Viewer({
  workspaceId,
  membershipId,
  fileId,
  search,
}: {
  workspaceId: string;
  membershipId: string;
  fileId: string;
  search: ViewerSearch;
}) {
  const { workspaceSlug } = workspaceRoute.useParams();
  const api = useFilesApi(workspaceId);
  const navigate = fileRoute.useNavigate();
  const { changed, concealed } = useFilesChanges();
  const saveTrashed = useSetTrashed(api);
  const read = useFeatureRead({ key: fileKeys.item(fileId), staleTime: 0, load: signal => api.read(fileId, signal) });
  const [denied, setDenied] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [content, setContent] = useState<Content>({ kind: 'loading' });
  const [recentUse, setRecentUse] = useState<'idle' | 'recording' | 'done' | 'failed'>('idle');
  const [download, setDownload] = useState<DownloadIcon>({ kind: 'idle' });
  const saving = useRef<AbortController | null>(null);
  const [dialog, setDialog] = useState<
    'details' | 'versions' | 'share' | 'chat' | 'knowledge' | 'project' | 'rename' | 'move' | null
  >(null);
  const [notice, setNotice] = useState<FileNotice | null>(null);
  const [trashing, setTrashing] = useState(false);
  const mounted = useRef(false);
  const narrow = useIsMobile();
  const file = read.state.kind === 'ready' && !denied ? read.state.data : null;
  const deny = () => {
    saving.current?.abort();
    setDenied(true);
    setContent({ kind: 'loading' });
    void concealed();
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      saving.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!file || file.kind !== 'file') return;
    const controller = new AbortController();
    let url: string | undefined;
    setContent({ kind: 'loading' });
    api.content(file.id, controller.signal).then(
      bytes => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(new Blob([bytes], { type: renderableType(file.name, file.mediaType ?? '') }));
        setContent({ kind: 'ready', bytes, url });
        setRecentUse('recording');
        void api.recordRecentUse(file.id).then(
          () => setRecentUse('done'),
          () => setRecentUse('failed'),
        );
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (deniedStatus(error) !== undefined) deny();
        else setContent({ kind: 'failed' });
      },
    );
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [file?.id, file?.name, file?.mediaType, attempt]);

  async function save(item: FileSummary) {
    if (saving.current) return;
    const controller = new AbortController();
    saving.current = controller;
    setDownload({ kind: 'sending' });
    try {
      const current = await api.read(item.id, controller.signal);
      const bytes = await api.content(item.id, controller.signal);
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = current.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDownload({ kind: 'idle' });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (deniedStatus(error) !== undefined) deny();
      else setDownload({ kind: 'failed' });
    } finally {
      if (saving.current === controller) saving.current = null;
    }
  }

  async function trash(item: FileSummary) {
    setTrashing(true);
    setNotice(null);
    try {
      await saveTrashed(item, true);
      if (mounted.current)
        await navigate({
          to: '/$workspaceSlug/files',
          params: { workspaceSlug },
          search,
          state: { trashedFile: item },
          replace: true,
        });
    } catch (error) {
      setTrashing(false);
      setNotice({
        kind: 'failed',
        text: `“${item.name}”: ${trashFailure(error, errorMessage(error, 'Check your connection, then refresh the page.'))}`,
      });
    } finally {
      void changed();
    }
  }
  function moved(outcome: MoveOutcome | null) {
    setDialog(null);
    if (!outcome) return;
    const failure = outcome.failed[0];
    setNotice(failure ? { kind: 'failed', text: `“${failure.item.name}”: ${failure.message}` } : moveNotice(outcome));
  }

  const back = <Link to="/$workspaceSlug/files" params={{ workspaceSlug }} search={search} />;
  const backLink = (
    <Button variant="ghost" size="sm" nativeButton={false} role="link" render={back}>
      <ChevronLeftIcon size="md" aria-hidden="true" />
      Files
    </Button>
  );
  if (denied || read.state.kind === 'unavailable')
    return (
      <Page>
        {backLink}
        <StatePanel
          kind="unavailable"
          heading="h1"
          title="You can’t open this file"
          description="It may have been moved to Trash, or your access changed. Ask the person who shared it for access."
        >
          <Button variant="outline" nativeButton={false} role="link" render={back}>
            Back to Files
          </Button>
        </StatePanel>
      </Page>
    );
  if (read.state.kind === 'loading')
    return (
      <Page>
        {backLink}
        <StatePanel kind="loading" heading="h1" title="Opening file" description="Checking your access to this file." />
      </Page>
    );
  if (read.state.kind === 'error')
    return (
      <Page>
        {backLink}
        <StatePanel
          kind="error"
          heading="h1"
          title="Couldn’t open this file"
          description="The file details could not be loaded. Check your connection and try again."
        >
          <Button variant="outline" onClick={() => void read.refresh()}>
            Retry opening file
          </Button>
        </StatePanel>
      </Page>
    );
  const item = read.state.data;
  if (item.kind === 'folder')
    return (
      <Page>
        {backLink}
        <PageHeader title={item.name} />
        <StatePanel kind="unavailable" title="This link opens a folder" description="Folders open in the Files list.">
          <Button
            variant="outline"
            nativeButton={false}
            role="link"
            render={<Link to="/$workspaceSlug/files" params={{ workspaceSlug }} search={{ folder: item.id }} />}
          >
            Open folder
          </Button>
        </StatePanel>
      </Page>
    );
  const owner = item.creatorMembershipId === membershipId ? 'Owned by you' : 'Shared with you';
  const sending = download.kind === 'sending';
  const downloadLabel = sending ? 'Downloading…' : 'Download';
  return (
    <Page>
      {backLink}
      {read.state.refreshing && <RefreshingIndicator label="Refreshing file…" />}
      <PageHeader
        title={item.name}
        description={[item.size === null ? null : formatFileSize(item.size), owner].filter(Boolean).join(' · ')}
        actions={
          <>
            {!narrow && (
              <>
                <Button onClick={() => setDialog('chat')}>
                  <ChatIcon size="md" aria-hidden="true" />
                  Use in chat
                </Button>
                <Button variant="outline" disabled={sending} aria-busy={sending} onClick={() => void save(item)}>
                  <DownloadIcon size="md" aria-hidden="true" />
                  {downloadLabel}
                </Button>
              </>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="outline" size="icon" aria-label={narrow ? 'File actions' : 'More file actions'} />
                }
              >
                <MoreIcon size="md" aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" size="menu">
                {narrow && (
                  <>
                    <DropdownMenuItem onClick={() => setDialog('chat')}>
                      <ChatIcon size="sm" aria-hidden="true" />
                      Use in chat
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={sending} onClick={() => void save(item)}>
                      <DownloadIcon size="sm" aria-hidden="true" />
                      {downloadLabel}
                    </DropdownMenuItem>
                  </>
                )}
                <DropdownMenuItem onClick={() => setDialog('knowledge')}>
                  <BookIcon size="sm" aria-hidden="true" />
                  Add to Knowledge
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setDialog('project')}>
                  <BriefcaseIcon size="sm" aria-hidden="true" />
                  Add to project
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setDialog('details')}>
                  <InfoIcon size="sm" aria-hidden="true" />
                  Details
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setDialog('versions')}>
                  <HistoryIcon size="sm" aria-hidden="true" />
                  Versions
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void copyLink(workspaceSlug, item).then(setNotice)}>
                  <LinkIcon size="sm" aria-hidden="true" />
                  Copy link
                </DropdownMenuItem>
                {item.role === 'manager' && (
                  <>
                    <DropdownMenuItem onClick={() => setDialog('share')}>
                      <ShareIcon size="sm" aria-hidden="true" />
                      Share
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem disabled={trashing} onClick={() => setDialog('rename')}>
                      <EditIcon size="sm" aria-hidden="true" />
                      Rename
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={trashing} onClick={() => setDialog('move')}>
                      <FolderMoveIcon size="sm" aria-hidden="true" />
                      Move
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" disabled={trashing} onClick={() => void trash(item)}>
                      <DeleteIcon size="sm" aria-hidden="true" />
                      Move to trash
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />
      {trashing && (
        <p role="status" className="text-sm text-muted-foreground">
          Moving to Trash…
        </p>
      )}
      {notice?.kind === 'done' && (
        <p role="status" className="text-sm text-foreground wrap-anywhere">
          {notice.text}
        </p>
      )}
      {notice?.kind === 'failed' && (
        <Alert variant="destructive">
          <AlertDescription>
            <span className="wrap-anywhere">{notice.text}</span>
          </AlertDescription>
        </Alert>
      )}
      {dialog === 'details' && (
        <DetailsDialog
          api={api}
          item={item}
          membershipId={membershipId}
          share={() => setDialog('share')}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'versions' && (
        <VersionsDialog
          api={api}
          item={item}
          membershipId={membershipId}
          onRestored={() => setAttempt(value => value + 1)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'rename' && <RenameDialog api={api} item={item} done={setNotice} onClose={() => setDialog(null)} />}
      {dialog === 'move' && (
        <MoveDialog api={api} workspaceId={workspaceId} items={[item]} membershipId={membershipId} onClose={moved} />
      )}
      {dialog === 'knowledge' && (
        <AddToKnowledgeDialog workspaceId={workspaceId} items={[item]} onClose={() => setDialog(null)} />
      )}
      {dialog === 'project' && (
        <AddToProjectDialog
          api={api}
          workspaceId={workspaceId}
          workspaceSlug={workspaceSlug}
          membershipId={membershipId}
          items={[item]}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'chat' && (
        <UseInChatDialog
          api={api}
          workspaceId={workspaceId}
          workspaceSlug={workspaceSlug}
          membershipId={membershipId}
          items={[item]}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'share' && (
        <SharingDialog
          api={api}
          item={item}
          membershipId={membershipId}
          workspaceSlug={workspaceSlug}
          onClose={() => setDialog(null)}
        />
      )}
      {download.kind === 'failed' && (
        <Alert variant="destructive">
          <AlertDescription>The download didn’t finish. Select Download to try again.</AlertDescription>
        </Alert>
      )}
      {recentUse === 'failed' && (
        <Alert variant="destructive">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <AlertDescription>The file opened, but it couldn’t be added to your recent files.</AlertDescription>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setRecentUse('recording');
                void api.recordRecentUse(item.id).then(
                  () => setRecentUse('done'),
                  () => setRecentUse('failed'),
                );
              }}
            >
              Retry recent file
            </Button>
          </div>
        </Alert>
      )}
      <section
        aria-label="File content"
        className="flex h-160 max-h-svh min-h-96 flex-col overflow-hidden rounded-xl border bg-muted/40"
      >
        {content.kind === 'loading' ? (
          <LoadingFile />
        ) : content.kind === 'failed' ? (
          <FileError
            message="The file content couldn’t be loaded. Your file is unchanged."
            onRetry={() => setAttempt(value => value + 1)}
          />
        ) : (
          <FileContent
            name={item.name}
            mediaType={item.mediaType ?? 'application/octet-stream'}
            bytes={content.bytes}
            url={content.url}
            onRetry={() => setAttempt(value => value + 1)}
            renderers={fileRenderers}
          />
        )}
      </section>
      <GenerationDetails api={api} fileId={item.id} workspaceSlug={workspaceSlug} />
    </Page>
  );
}

function Page({ children }: { children: ReactNode }) {
  return <PageContent>{children}</PageContent>;
}
