import type { Editor, Range } from '@tiptap/core';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { FileAttachment, FileTypeIcon } from '@tulipfarm/sprout/attachment';
import { EntityAvatar } from '@tulipfarm/sprout/avatar';
import { Button } from '@tulipfarm/sprout/button';
import { BrandIcon } from '@tulipfarm/sprout/brand-icon';
import { ResultCard } from '@tulipfarm/sprout/result-card';
import { DocumentTextIcon } from '@tulipfarm/icons';
import { MentionStatus } from '@tulipfarm/sprout/mention-list';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import { loadCollaborationDirectory } from '@/lib/governance';
import { useFeatureRead, useFeatureScope } from '@/lib/query';
import { agentApi } from '@/features/agents/api';
import { fileKeys, fileUrl, useFilesApi, type FileSuggestion } from '@/features/files/api';
import {
  googleBlock,
  googleFilesApi,
  googleType,
  useDriveAccess,
  type GoogleBinding,
  type GoogleFileMetadata,
} from '@/features/files/google-api';
import { chatDocumentReferences, type ChatDocument } from '@tulipfarm/conversations/rich-content';
import type { RichTextEditorHandle } from '@tulipfarm/sprout/rich-text-editor';
import { useOptionalCanvas } from './canvas-state';
import {
  composerMentionExtension,
  EditorSuggestionPanel,
  ownsSuggestion,
  fileReferenceExtension,
  suggestionExtension,
  type EditorSuggestionItem,
  type EditorSuggestionState,
} from './editor-extensions';
import {
  addDraftFiles,
  readDraftFiles,
  referenceKey,
  referenceLimit,
  writeDraftFiles,
  type DraftTarget,
  type FileReference,
} from './draft-files';

type DriveStatus = 'idle' | 'loading' | 'blocked' | 'error';
type DriveResult = { status: Exclude<DriveStatus, 'loading'>; items: FileSuggestionItem[] };

const recentLimit = 10;
const googleResultLimit = 10;
const slowSearchMs = 600;
const searchDelayMs = 250;

function searchDelay(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(resolve, searchDelayMs);
    signal.addEventListener(
      'abort',
      () => {
        window.clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
type FileSuggestionItem = EditorSuggestionItem & { activeAt: string | null };

function byActivity(items: FileSuggestionItem[], limit: number) {
  const time = (item: FileSuggestionItem) => (item.activeAt ? Date.parse(item.activeAt) : 0);
  return [...items].sort((a, b) => time(b) - time(a)).slice(0, limit);
}

function driveActivity(file: GoogleFileMetadata) {
  return (
    [file.viewedByMeTime, file.modifiedByMeTime]
      .filter(time => time !== undefined)
      .sort()
      .at(-1) ?? null
  );
}

export const googleReadable = (file: Pick<GoogleFileMetadata, 'name' | 'mimeType'>) =>
  ['pdf', 'sheet', 'blob'].includes(googleType(file).view);

export function mentionAt(text: string, caret: number) {
  const match = /(?:^|\s)@([^\n@]{0,80})$/u.exec(text.slice(0, caret));
  const query = match?.[1];
  return query === undefined ? null : { start: caret - query.length - 1, end: caret, query };
}

export function useRichFileMentions(
  draft: DraftTarget,
  content: ChatDocument | null,
  input: RefObject<RichTextEditorHandle | null>,
) {
  const scope = useFeatureScope();
  if (scope.kind !== 'workspace') throw new Error('File references require workspace membership admission.');
  const { workspaceId, membershipId } = scope;
  const api = useFilesApi(workspaceId);
  const agents = useMemo(() => agentApi(workspaceId), [workspaceId]);
  const [references, setReferences] = useState<FileReference[]>(() =>
    readDraftFiles({ workspaceId, membershipId }, draft),
  );
  const [restored] = useState(references);
  const [fileSuggestion, setFileSuggestion] = useState<EditorSuggestionState>(null);
  const [peopleSuggestion, setPeopleSuggestion] = useState<EditorSuggestionState>(null);
  const [driveStatus, setDriveStatus] = useState<DriveStatus>('idle');
  const [notice, setNotice] = useState<string | null>(null);
  const initialized = useRef(false);
  const { access } = useDriveAccess(workspaceId, true);
  const drive = access.kind === 'ready' ? access : null;
  const google = useMemo(
    () => drive && { binding: drive.binding, api: googleFilesApi(workspaceId, drive.binding, drive.scopes) },
    [
      workspaceId,
      drive?.binding.integrationId,
      drive?.binding.accountId,
      drive?.binding.generation,
      drive?.scopes.join(' '),
    ],
  );
  const referencesRef = useRef(references);
  const googleRef = useRef(google);
  const directoryCacheRef = useRef<{
    workspaceId: string;
    promise: ReturnType<typeof loadCollaborationDirectory>;
  } | null>(null);
  referencesRef.current = references;
  googleRef.current = google;
  const knownFiles = useRef({ found: new Map<string, EditorSuggestionItem[]>(), last: [] as EditorSuggestionItem[] });
  useEffect(() => {
    knownFiles.current = { found: new Map(), last: [] };
  }, [api, google]);

  useEffect(() => {
    writeDraftFiles({ workspaceId, membershipId }, draft, references);
  }, [workspaceId, membershipId, draft, references]);
  useEffect(() => {
    if (!content) return;
    const documentReferences = chatDocumentReferences(content);
    if (!initialized.current && !documentReferences.length) return;
    initialized.current = true;
    const keys = new Set(documentReferences.map(referenceKey));
    input.current?.editor()?.state.doc.descendants(node => {
      if (node.type.name === 'fileReference') keys.add(referenceKey({ source: node.attrs.source, id: node.attrs.id }));
    });
    setReferences(current =>
      current.every(reference => keys.has(referenceKey(reference)))
        ? current
        : current.filter(reference => keys.has(referenceKey(reference))),
    );
  }, [content]);
  useEffect(() => {
    if (!content) return;
    const editor = input.current?.editor();
    if (!editor || initialized.current || !restored.length || chatDocumentReferences(content).length) return;
    initialized.current = true;
    editor
      .chain()
      .focus('end')
      .insertContent(
        restored.flatMap(reference => [
          { type: 'fileReference', attrs: { source: reference.source, id: reference.id } },
          { type: 'text', text: ' ' },
        ]),
      )
      .run();
  }, [content, input, restored]);

  const fileNode = useMemo(
    () =>
      fileReferenceExtension((source, id) => {
        const reference = referencesRef.current.find(item => item.source === source && item.id === id);
        return reference ? { name: reference.name, mediaType: reference.mediaType } : null;
      }),
    [],
  );
  const composerMentionNode = useMemo(() => composerMentionExtension(), []);
  const fileSuggestions = useMemo(() => {
    const insert = (editor: Editor, range: Range, reference: FileReference) => {
      const current = referencesRef.current;
      if (current.some(entry => referenceKey(entry) === referenceKey(reference))) {
        editor.chain().focus().deleteRange(range).run();
        return;
      }
      if (current.length >= referenceLimit) {
        setNotice(`Add up to ${referenceLimit} files per message. Remove one to add another.`);
        return;
      }
      referencesRef.current = [...current, reference];
      setReferences(referencesRef.current);
      editor
        .chain()
        .focus()
        .insertContentAt(range, [
          { type: 'fileReference', attrs: { source: reference.source, id: reference.id } },
          { type: 'text', text: ' ' },
        ])
        .run();
    };
    const localItem = (item: FileSuggestion): FileSuggestionItem => ({
      id: `tulipfarm:${item.id}`,
      group: 'Files',
      title: item.name,
      description: 'TulipFarm Files',
      source: 'tulipfarm',
      activeAt: item.activeAt,
      media: <FileTypeIcon name={item.name} mediaType={item.mediaType ?? ''} />,
      apply: (editor, range) =>
        insert(editor, range, {
          source: 'tulipfarm',
          id: item.id,
          name: item.name,
          mediaType: item.mediaType ?? '',
          size: item.size,
        }),
    });
    const driveItem = (item: GoogleFileMetadata, binding: GoogleBinding): FileSuggestionItem => ({
      id: `google:${item.id}`,
      group: 'Files',
      title: item.name,
      description: 'Google Drive',
      source: 'google',
      activeAt: driveActivity(item),
      media: <GoogleMentionIcon file={item} />,
      apply: (editor, range) =>
        insert(editor, range, { source: 'google', id: item.id, name: item.name, mediaType: item.mimeType, binding }),
    });
    const searchDrive = async (search: string, signal: AbortSignal): Promise<DriveResult> => {
      const drive = googleRef.current;
      if (!drive) return { status: 'idle', items: [] };
      try {
        const page = await drive.api.list(
          { ...(search ? { name: search } : {}), pageSize: 20, orderBy: 'recency desc' },
          signal,
        );
        return {
          status: 'idle',
          items: page.files
            .filter(googleReadable)
            .slice(0, googleResultLimit)
            .map(item => driveItem(item, drive.binding)),
        };
      } catch (error) {
        return { status: googleBlock(error) ? 'blocked' : 'error', items: [] };
      }
    };
    return suggestionExtension({
      key: 'file',
      char: '#',
      label: 'Files',
      allowSpaces: true,
      allow: query => !/^\s/u.test(query) && ownsSuggestion(query),
      initial: query => {
        const search = query.trim();
        const { found, last } = knownFiles.current;
        const needle = search.toLowerCase();
        return found.get(search) ?? last.filter(item => item.title.toLowerCase().includes(needle));
      },
      items: async (query, signal, _editor, preview) => {
        const search = query.trim();
        setDriveStatus(current => (current === 'loading' || !googleRef.current ? 'idle' : current));
        if (search) await searchDelay(signal);
        const limit = search ? Infinity : recentLimit;
        const known = knownFiles.current;
        const drive = searchDrive(search, signal);
        const localPage = (search ? api.suggestions(search, signal) : api.recentActivity(signal)).then(page =>
          page.items.map(localItem),
        );
        let done = false;
        const slow = window.setTimeout(() => {
          if (signal.aborted) return;
          setDriveStatus('loading');
          void localPage.then(
            local => {
              if (signal.aborted || done) return;
              if (!known.found.has(search)) preview(byActivity(local, limit));
            },
            () => undefined,
          );
        }, slowSearchMs);
        const [local, result] = await Promise.all([localPage, drive]).finally(() => {
          done = true;
          window.clearTimeout(slow);
        });
        if (signal.aborted) return [];
        setDriveStatus(result.status);
        const items = byActivity([...local, ...result.items], limit);
        known.found.set(search, items);
        known.last = items;
        return items;
      },
      onState: setFileSuggestion,
    });
  }, [api]);
  const peopleSuggestions = useMemo(
    () =>
      suggestionExtension({
        key: 'mention',
        char: '@',
        label: 'Agents and members',
        allowSpaces: true,
        allow: ownsSuggestion,
        items: async (query, signal) => {
          const search = query.trim();
          if (search) await searchDelay(signal);
          const directoryPromise =
            directoryCacheRef.current?.workspaceId === workspaceId
              ? directoryCacheRef.current.promise
              : (directoryCacheRef.current = {
                  workspaceId,
                  promise: loadCollaborationDirectory(workspaceId, new AbortController().signal).catch(error => {
                    if (directoryCacheRef.current?.workspaceId === workspaceId) directoryCacheRef.current = null;
                    throw error;
                  }),
                }).promise;
          const [agentsResult, directoryResult] = await Promise.allSettled([
            agents.list(signal, undefined, search),
            directoryPromise,
          ]);
          if (signal.aborted) return [];
          if (agentsResult.status === 'rejected' && directoryResult.status === 'rejected') throw agentsResult.reason;
          const agentItems = agentsResult.status === 'fulfilled' ? agentsResult.value.agents.slice(0, 6) : [];
          const needle = search.toLowerCase();
          const memberItems =
            directoryResult.status === 'fulfilled'
              ? directoryResult.value.members
                  .filter(
                    member =>
                      !needle ||
                      member.name.toLowerCase().includes(needle) ||
                      member.email.toLowerCase().includes(needle),
                  )
                  .slice(0, 6)
              : [];
          return [
            ...agentItems.map(agent => ({
              id: `agent:${agent.id}`,
              group: 'Agents',
              title: agent.name,
              description: 'Workspace agent',
              media: <MonsterAvatar agentId={agent.id} size={24} />,
              apply: (editor: Editor, range: Range) => {
                editor
                  .chain()
                  .focus()
                  .insertContentAt(range, [
                    { type: 'composerMention', attrs: { kind: 'agent', id: agent.id, label: agent.name, image: null } },
                    { type: 'text', text: ' ' },
                  ])
                  .run();
              },
            })),
            ...memberItems.map(member => ({
              id: `member:${member.id}`,
              group: 'Members',
              title: member.name,
              description: member.email,
              media: <EntityAvatar seed={member.id} name={member.name} image={member.image} size="sm" />,
              apply: (editor: Editor, range: Range) => {
                editor
                  .chain()
                  .focus()
                  .insertContentAt(range, [
                    {
                      type: 'composerMention',
                      attrs: { kind: 'member', id: member.id, label: member.name, image: member.image },
                    },
                    { type: 'text', text: ' ' },
                  ])
                  .run();
              },
            })),
          ];
        },
        onState: setPeopleSuggestion,
      }),
    [agents, workspaceId],
  );
  const extensions = useMemo(
    () => [fileNode, composerMentionNode, fileSuggestions, peopleSuggestions],
    [fileNode, composerMentionNode, fileSuggestions, peopleSuggestions],
  );
  const suggestion = fileSuggestion ?? peopleSuggestion;
  const driveNotice =
    !fileSuggestion || fileSuggestion.failed ? undefined : access.kind === 'reconnect' || driveStatus === 'blocked' ? (
      <MentionStatus tone="error">
        Google Drive needs reconnecting. Reconnect it in Integrations to add Drive files.
      </MentionStatus>
    ) : driveStatus === 'error' ? (
      <MentionStatus tone="error" action={{ label: 'Retry Drive search', onAction: fileSuggestion.retry }}>
        Couldn’t search Google Drive. Google didn’t respond.
      </MentionStatus>
    ) : undefined;

  const opening =
    fileSuggestion?.loading &&
    !fileSuggestion.failed &&
    !fileSuggestion.items.length &&
    !fileSuggestion.query.trim() &&
    driveStatus !== 'loading';

  const deleteReference = (reference: FileReference) =>
    input.current
      ?.editor()
      ?.chain()
      .focus()
      .command(({ tr, state }) => {
        state.doc.descendants((node, position) => {
          if (
            node.type.name === 'fileReference' &&
            node.attrs.source === reference.source &&
            node.attrs.id === reference.id
          )
            tr.delete(position, position + node.nodeSize);
        });
        return true;
      })
      .run();

  return {
    references,
    notice,
    extensions,
    suggestion,
    panel: opening ? null : fileSuggestion ? (
      <EditorSuggestionPanel
        state={fileSuggestion}
        layout="command"
        empty={query =>
          query.trim() ? `No files you can open match “${query.trim()}”.` : 'No files yet. Upload one to use it here.'
        }
        error={{ message: 'Couldn’t load your files. Check your connection, then retry.', retry: 'Retry' }}
        notice={driveNotice}
      />
    ) : peopleSuggestion ? (
      <EditorSuggestionPanel state={peopleSuggestion} layout="command" empty="No matching agents or members." />
    ) : null,
    attach: (added: readonly FileReference[]) => {
      const current = referencesRef.current;
      const fresh = added.filter(file => !current.some(entry => referenceKey(entry) === referenceKey(file)));
      if (current.length + fresh.length > referenceLimit) {
        setNotice(`Add up to ${referenceLimit} files per message. Remove one to add another.`);
        return null;
      }
      referencesRef.current = [...current, ...fresh];
      setReferences(referencesRef.current);
      return fresh;
    },
    remove: (reference: FileReference) => {
      deleteReference(reference);
      setReferences(current => current.filter(item => referenceKey(item) !== referenceKey(reference)));
      setNotice(null);
    },
    clear: () => {
      referencesRef.current = [];
      setReferences([]);
      setNotice(null);
      initialized.current = true;
      writeDraftFiles({ workspaceId, membershipId }, draft, []);
    },
    moveGoogleToNewChat: () => {
      const moving = references.filter(reference => reference.source === 'google');
      if (!addDraftFiles({ workspaceId, membershipId }, 'new', moving)) {
        setNotice(
          `Your new chat draft already has files. A message can reference up to ${referenceLimit}. Remove some there first.`,
        );
        return false;
      }
      for (const reference of moving) deleteReference(reference);
      setReferences(current => current.filter(reference => reference.source !== 'google'));
      return true;
    },
  };
}

function GoogleMentionIcon({ file }: { file: Pick<GoogleFileMetadata, 'name' | 'mimeType'> }) {
  const brand = googleType(file).brand;
  return brand ? <BrandIcon brand={brand} size="glyph" /> : <FileTypeIcon name={file.name} mediaType={file.mimeType} />;
}

export function ConversationGoogleFileReference({
  slug,
  fileId,
  name,
  mimeType,
}: {
  slug: string;
  fileId: string;
  name: string;
  mimeType: string;
}) {
  const canvas = useOptionalCanvas();
  const scope = useFeatureScope();
  return (
    <FileAttachment
      variant="chip"
      file={{ id: fileId, name, mediaType: mimeType, size: 'Google Drive', state: 'ready' }}
      onOpen={() =>
        canvas && scope.kind === 'workspace'
          ? canvas.show({
              id: `google-file:${fileId}`,
              title: name,
              content: { kind: 'google-file', workspaceId: scope.workspaceId, fileId },
            })
          : window.open(`/${encodeURIComponent(slug)}/files/google/${encodeURIComponent(fileId)}`, '_blank', 'noopener')
      }
    />
  );
}

export function ConversationFileReference({
  workspaceId,
  slug,
  fileId,
  created = false,
}: {
  workspaceId: string;
  slug: string;
  fileId: string;
  created?: boolean;
}) {
  const api = useFilesApi(workspaceId);
  const canvas = useOptionalCanvas();
  const read = useFeatureRead({ key: fileKeys.item(fileId), load: signal => api.read(fileId, signal) });
  if (read.state.kind === 'loading')
    return (
      <FileAttachment
        variant="chip"
        file={{ id: fileId, name: 'Loading file…', mediaType: '', size: '', state: 'processing' }}
        onOpen={() => undefined}
      />
    );
  if (read.state.kind === 'unavailable')
    return (
      <p className={`${created ? 'self-start' : 'self-end'} text-sm text-muted-foreground`}>
        {created ? 'A file created in this reply is unavailable to you.' : 'A referenced file is unavailable to you.'}
      </p>
    );
  if (read.state.kind === 'error')
    return (
      <div className={`flex flex-wrap items-center gap-2 ${created ? 'self-start' : 'justify-end self-end'}`}>
        <p role="alert" className="text-sm text-muted-foreground">
          Couldn’t load file details.
        </p>
        <Button size="sm" variant="outline" onClick={() => void read.refresh()}>
          Retry file details
        </Button>
      </div>
    );
  const file = read.state.data;
  const open = () =>
    canvas && file.kind === 'file'
      ? canvas.show({
          id: `file:${file.id}`,
          title: file.name,
          content: {
            kind: 'workspace-file',
            workspaceId,
            fileId: file.id,
            name: file.name,
            mediaType: file.mediaType ?? '',
          },
        })
      : window.open(fileUrl(slug, file), '_blank', 'noopener');
  const chip = (
    <FileAttachment
      variant="chip"
      file={{
        id: file.id,
        name: file.name,
        mediaType: file.mediaType ?? '',
        size: created ? 'Saved in Files' : 'File reference',
        state: 'ready',
      }}
      onOpen={open}
    />
  );
  return created ? (
    <ResultCard
      title={file.name}
      kind="File"
      apps={[]}
      icon={<DocumentTextIcon size="lg" />}
      status="Saved in Files"
      state="success"
      action={{ label: 'View file', onClick: open }}
    />
  ) : (
    chip
  );
}

export function openFileReference(slug: string, reference: FileReference) {
  const url =
    reference.source === 'tulipfarm'
      ? fileUrl(slug, { id: reference.id, kind: 'file' })
      : `/${encodeURIComponent(slug)}/files/google/${encodeURIComponent(reference.id)}`;
  window.open(url, '_blank', 'noopener');
}
