import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { Link, useNavigate } from '@tanstack/react-router';
import type { CodeModeAvailability, TurnMode } from '@tulipfarm/agents/code-session-contracts';
import { packageInstallRequest } from '@tulipfarm/conversations/layout-contracts';
import { chatDocumentReferences, chatDocumentText, type ChatDocument } from '@tulipfarm/conversations/rich-content';
import { ArrowDownIcon, ChevronDownIcon, FolderIcon, MessageEditIcon, NoteIcon, TasksIcon } from '@tulipfarm/icons';
import { Alert, AlertDescription, AlertTitle } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { Input } from '@tulipfarm/sprout/input';
import { Label } from '@tulipfarm/sprout/label';
import { Message, MessageBubble, MessageContent } from '@tulipfarm/sprout/message';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@tulipfarm/sprout/popover';
import type { RichTextEditorHandle } from '@tulipfarm/sprout/rich-text-editor';
import { useSidebar } from '@tulipfarm/sprout/sidebar';
import { ToolActivity } from '@tulipfarm/sprout/tool-activity';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import { TypedText } from '@tulipfarm/sprout/typed-text';
import { workspaceRoute } from '@/router';
import { useIsMobile } from '@/hooks/use-mobile';
import { SuggestionCard, SuggestionGrid } from '@/components/chat-suggestions';
import { lazyCard } from '@/components/lazy-card';
import { useFlag } from '@/lib/feature-flags';
import { useLiveBrowserOpening } from '@/features/browser/browser-card';
import { codeSessionApi } from '@/features/code-sessions/api';
import {
  buildCodeSessionStartInput,
  CodeAgentPicker,
  CodeSessionBar,
  CodeSessionNotice,
  defaultCodeSessionDraft,
  type CodeSessionDraftConfig,
} from '@/features/code-sessions/CodeSessionSetup';
import { modelName } from '@/features/models/model-name';
import { ChatPackages, PackageChatProvider, useChatPackages } from '@/features/packages/chat-packages';
import { MoveToProjectDialog, useWorkspaceProjects } from '@/features/projects/project-scope';
import { skillApi } from '@/features/skills/api';
import { UnsavedChanges } from '@/features/tables/feedback';
import type { WorkflowReference } from '@/features/workflows/workflow-detail';
import { ApprovalDock } from './approval-dock';
import { BudPreferences } from './bud-preferences';
import { ChatCanvasToggle } from './canvas-items';
import { useComposerFocus } from './use-composer-focus';
import { useCanvas, useResultAttention, type LayoutHost } from './canvas-state';
import { ChatModelStatus, useChatModelFor, type useChatModels } from './chat-models';
import { compactCommand, compactCommandError } from './compaction-copy';
import { Composer } from './composer';
import {
  textError,
  titleError,
  type Chat,
  type ConversationApi,
  type ConversationMessage,
  type ConversationPart,
  type SendCommand,
  type SkillReference,
} from './conversation-api';
import { StagedAttachments, useConversationAttachments } from './conversation-attachments';
import {
  answerOnly,
  AssistantText,
  ConversationEntry,
  ConversationTools,
  entryDetails,
  GitHubChatResponse,
  GooglePrivateOnly,
  InteractionCard,
  noModelFamilies,
  replyContinuesBelow,
  type ControlTurn,
  type FallbackControls,
} from './conversation-entry';
import { CommandFeedback, ConversationRead } from './conversation-feedback';
import { useConversationCommand } from './conversation-state';
import { useCurrentReply, useRotatingLabel, type OutgoingMessage } from './current-reply';
import { parseChatDraft, type ChatDraft } from './editor-document';
import { emptyChatDocument } from './editor-extensions';
import { ConversationFileReference, ConversationGoogleFileReference, useRichFileMentions } from './file-mentions';
import { IntegrationLinks } from './integration-links';
import { isQuestion } from './interaction-contracts';
import { queueRendererCalls } from './layout-calls';
import { newestTools, reconcileLiveTools, unclaimedToolTurns } from './live-tools';
import { ChatMaintenance } from './maintenance';
import { MemoryChanges } from './memory-change';
import { QuestionDock, usePendingQuestion, useShownRequest } from './pending-question';
import { usePlanAccount } from './plan-account';
import { ChatPlans } from './plans';
import { useConversationHistory, useConversationInteraction } from './queries';
import { turnLabels } from './reply-footer';
import { RichMessage } from './rich-message';
import { SentSkill } from './skill-picker';
import { useSlashCommandPicker } from './slash-commands';
import { OperationsHome } from '@/features/operations/operations-home';
import { OperationExamples } from '@/features/operations/operation-prompt';
import { useOperationsOverview } from '@/features/workflows/queries';
import { StartingTasks } from './starting-tasks';
import { LiveNarration, StepNarration } from './step-details';
import { toolActivityItems, visibleActivityTools } from './tool-labels';
import { showAllMeetingsPrompt, UpcomingMeetings } from './upcoming-meetings';
import { useConversationStream } from './use-conversation-stream';
import { HomeWelcome } from './welcome';
import { workflowCanvasItem } from './workflow-canvas';

const LayoutPreview = lazyCard(() => import('./layout-reply').then(module => module.LayoutPreview));
const SubagentFanout = lazyCard(() => import('./subagent-fanout').then(module => module.SubagentFanout));
const GitHubBatches = lazyCard(() => import('./github-batches').then(module => module.GitHubBatches));

export type AgentChatConfig = {
  id: string;
  name: string;
  instructions: string;
  canChat: boolean;
  blockedNotice?: ReactNode;
};

export type NewChatPrefill = {
  prompt: string;
  placeholder?: string;
  autoSend?: boolean;
  typed?: boolean;
  mode?: TurnMode;
  skill?: { id: string; revision: string };
  workflow?: WorkflowReference;
};

const emptyRichDocument = (): ChatDocument => ({ version: 1, doc: structuredClone(emptyChatDocument) });
const textDocument = (text: string): ChatDocument => ({
  version: 1,
  doc: { type: 'doc', content: [{ type: 'paragraph', ...(text ? { content: [{ type: 'text', text }] } : {}) }] },
});

function Greeting() {
  const { user, sessionId } = workspaceRoute.useRouteContext();
  return <HomeWelcome key={`${user.id}:${sessionId}`} name={user.name} />;
}

function afterCanvasSheetCloses(run: () => void) {
  const deadline = performance.now() + 1000;
  const check = () => {
    const sheet = document.querySelector('.sprout-canvas-sheet')?.closest('[data-slot="sheet-viewport"]');
    if (!sheet || sheet.hasAttribute('hidden') || performance.now() > deadline) requestAnimationFrame(run);
    else requestAnimationFrame(check);
  };
  requestAnimationFrame(check);
}

function startScreenTransition(update: () => void) {
  if (!document.startViewTransition || window.matchMedia('(prefers-reduced-motion: reduce)').matches) update();
  else document.startViewTransition(() => flushSync(update));
}

export function ConversationDetail({
  api,
  chatId,
  headerElement,
  models: workspaceModels,
  draft = false,
  unsaved = false,
  draftProjectId = null,
  scope,
  agent,
  prefill = null,
  firstChat = false,
  onPrefillApplied,
  notice = null,
  persistent = false,
  visible = true,
  compact = false,
}: {
  api: ConversationApi;
  chatId: string;
  headerElement: HTMLDivElement | null;
  models: ReturnType<typeof useChatModels>;
  draft?: boolean;
  unsaved?: boolean;
  draftProjectId?: string | null;
  scope?: ((disabled: boolean) => ReactNode) | undefined;
  agent?: AgentChatConfig | undefined;
  prefill?: NewChatPrefill | null;
  firstChat?: boolean;
  onPrefillApplied?: () => void;
  notice?: ReactNode;
  persistent?: boolean;
  visible?: boolean;
  compact?: boolean;
}) {
  const isMobile = useIsMobile();
  const questionPending = usePendingQuestion();
  const { workspace, membership } = workspaceRoute.useRouteContext();
  const admin = membership?.role === 'admin';
  const [moving, setMoving] = useState(false);
  const projects = useWorkspaceProjects(workspace.id);
  const navigate = useNavigate();
  const { workspaceSlug } = workspaceRoute.useParams();
  const [pages, setPages] = useState(1);
  const persisted = !draft && !unsaved;
  const stream = useConversationStream(api, chatId, persisted);
  useEffect(() => {
    for (const [messageId, calls] of stream.layoutCalls ?? []) queueRendererCalls(messageId, calls);
  }, [stream.layoutCalls]);
  const modelFamilies = workspaceModels.state.kind === 'ready' ? workspaceModels.state.data.families : noModelFamilies;
  const read = useConversationHistory(api, chatId, pages, stream);
  const savedData = read.state.kind === 'ready' ? read.state.data : null;
  const models = useChatModelFor(workspaceModels, draft ? null : (savedData?.chat.model ?? null), chatId);
  const planAccount = usePlanAccount(workspace.id, models.model?.plan);
  const packages = useChatPackages(
    workspace.id,
    chatId,
    persisted,
    savedData && !savedData.chat.projectId
      ? savedData.messages
          .filter(message => message.author === 'human')
          .map(message => message.parts.flatMap(part => (part.kind === 'text' ? [part.text] : [])).join(''))
      : [],
    savedData?.messages.flatMap(message =>
      message.parts.flatMap(part => (part.kind === 'layout' ? [part.layout] : [])),
    ) ?? [],
  );
  const data = useMemo(
    () => (savedData ? { ...savedData, messages: reconcileLiveTools(savedData.messages, stream.tools) } : null),
    [savedData, stream.tools],
  );
  const activityTools = visibleActivityTools(newestTools(data?.messages ?? [], stream.tools));
  const turnWaiting = !!data?.messages.some(message => message.turn?.status === 'waiting');
  const requestIds = (data?.messages ?? []).flatMap(message =>
    message.parts.flatMap(part => (part.kind === 'request' ? [part.requestId] : [])),
  );
  const shownRequest = useShownRequest(requestIds);
  const requestId = shownRequest ?? (turnWaiting ? requestIds.at(-1) : undefined);
  const requestRead = useConversationInteraction(
    api,
    chatId,
    { kind: 'request', requestId: requestId ?? '' },
    !!shownRequest,
  );
  const interaction = requestId && requestRead.state.kind === 'ready' ? requestRead.state.data : null;
  const question =
    interaction?.kind === 'information' && interaction.request.status === 'pending' && isQuestion(interaction.request)
      ? interaction.request
      : null;
  const typedQuestion =
    question && (question.answerSchema.kind === 'text' || question.answerSchema.allowText) ? question : null;
  const questionLoading = turnWaiting && !!requestId && requestRead.state.kind === 'loading';
  const incomingTurns = unclaimedToolTurns(data?.messages ?? [], stream.tools);
  useResultAttention('reply', turnWaiting, 'Your input is needed in chat');
  useEffect(() => {
    if (!data || !visible || compact) return;
    const previous = document.title;
    document.title = `${data.chat.title} · TulipFarm`;
    return () => {
      document.title = previous;
    };
  }, [data?.chat.title, visible, compact]);
  const sharedChat = draft ? draftProjectId !== null : read.state.kind === 'ready' && !!read.state.data.chat.projectId;
  const privateChat = data !== null && !sharedChat;
  const [content, setContent] = useState<ChatDraft>(emptyRichDocument);
  const [example, setExample] = useState('');
  const [mode, setMode] = useState<TurnMode>(() => {
    if (draft || sharedChat || compact || typeof window === 'undefined') return 'normal';
    try {
      const saved = window.sessionStorage.getItem(`tulipfarm.chat-turn-mode.${workspace.id}.${chatId}`);
      if (saved === 'plan' || saved === 'code' || saved === 'app' || saved === 'diagnose') return saved;
    } catch {}
    return 'normal';
  });
  const manualModeForChat = useRef<string | null>(null);
  const codeSessionsEnabled = useFlag('code-sessions');
  const codeApi = useMemo(() => codeSessionApi(workspace.id), [workspace.id]);
  const [codeAvailability, setCodeAvailability] = useState<CodeModeAvailability | null>(null);
  const [codeAvailabilityLoading, setCodeAvailabilityLoading] = useState(false);
  const [codeDraft, setCodeDraft] = useState<CodeSessionDraftConfig>(() => defaultCodeSessionDraft(null));
  const modeRef = useRef<TurnMode>(mode);
  modeRef.current = mode;
  useEffect(() => {
    if (draft || sharedChat || compact) return;
    if (manualModeForChat.current === chatId) {
      if (codeSessionsEnabled && modeRef.current !== 'normal') {
        void codeApi.setTurnMode(chatId, modeRef.current).catch(() => undefined);
      }
      return;
    }
    let next: TurnMode = 'normal';
    try {
      const saved = window.sessionStorage.getItem(`tulipfarm.chat-turn-mode.${workspace.id}.${chatId}`);
      if (saved === 'plan' || saved === 'code' || saved === 'app' || saved === 'diagnose') next = saved;
    } catch {}
    setMode(next);
  }, [codeApi, codeSessionsEnabled, workspace.id, chatId, draft, sharedChat, compact]);
  useEffect(() => {
    if (!codeSessionsEnabled || mode !== 'code' || sharedChat || compact) return;
    const controller = new AbortController();
    setCodeAvailabilityLoading(true);
    void codeApi
      .availability(controller.signal)
      .then(avail => {
        setCodeAvailability(avail);
        setCodeDraft(current => (current.repository.trim() ? current : defaultCodeSessionDraft(avail)));
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setCodeAvailabilityLoading(false);
      });
    return () => controller.abort();
  }, [codeApi, codeSessionsEnabled, mode, sharedChat, compact]);
  const handleModeChange = useCallback(
    (next: TurnMode) => {
      manualModeForChat.current = chatId;
      setMode(next);
      try {
        window.sessionStorage.setItem(`tulipfarm.chat-turn-mode.${workspace.id}.${chatId}`, next);
      } catch {}
      if (codeSessionsEnabled && !draft && !sharedChat) {
        void codeApi.setTurnMode(chatId, next).catch(() => undefined);
      }
    },
    [codeApi, codeSessionsEnabled, workspace.id, chatId, draft, sharedChat],
  );
  const contentResult = parseChatDraft(content);
  const validContent = contentResult.success ? contentResult.data : null;
  const text = validContent ? chatDocumentText(validContent) : '';
  const composerInput = useRef<RichTextEditorHandle>(null);
  const composerFileInput = useRef<HTMLInputElement>(null);
  useComposerFocus(composerInput, visible && !compact && read.state.kind === 'ready', draft);
  const canvas = useCanvas();
  useLiveBrowserOpening(workspace.id, chatId, activityTools, privateChat && !compact);
  const { setOpen: setNavigationOpen } = useSidebar();
  const canvasWasOpen = useRef(canvas.open);
  const navigationCollapsedFor = useRef<string | null>(null);
  useEffect(() => {
    const opening = canvas.open && !canvasWasOpen.current;
    canvasWasOpen.current = canvas.open;
    if (!opening || compact || !visible || navigationCollapsedFor.current === chatId) return;
    navigationCollapsedFor.current = chatId;
    setNavigationOpen(false);
  }, [canvas.open, chatId, compact, visible, setNavigationOpen]);
  const appliedComposer = useRef<string | null>(null);
  const appliedPrefill = useRef(false);
  const selectPrefill = (prompt: string, typed = false, frames = 10) =>
    requestAnimationFrame(() => {
      const editor = composerInput.current?.editor();
      if (editor && editor.state.doc.textContent === prompt)
        (typed ? editor.chain().focus('end') : editor.chain().focus().selectAll()).run();
      else if (frames > 1) selectPrefill(prompt, typed, frames - 1);
      else composerInput.current?.focus();
    });
  const [skillHandoffError, setSkillHandoffError] = useState('');
  const [composerPlaceholder, setComposerPlaceholder] = useState(prefill?.placeholder);
  useEffect(() => {
    if (!prefill || (prefill.skill && !sharedChat) || prefill.autoSend) {
      appliedPrefill.current = false;
      return;
    }
    if (!appliedPrefill.current) {
      appliedPrefill.current = true;
      if (!text.trim()) {
        setContent(textDocument(prefill.prompt));
        selectPrefill(prefill.prompt, prefill.typed);
      }
      if (prefill.mode && !sharedChat && !compact) handleModeChange(prefill.mode);
      onPrefillApplied?.();
      if (prefill.workflow) canvas.show(workflowCanvasItem(workspace.id, prefill.workflow));
    }
  }, [prefill, text, onPrefillApplied, handleModeChange, sharedChat, compact]);
  const uploads = useConversationAttachments(api, chatId);
  const mentions = useRichFileMentions(draft ? 'new' : chatId, validContent, composerInput);
  useEffect(() => {
    const request = canvas.composerRequest;
    if (!request || appliedComposer.current === request.id) return;
    appliedComposer.current = request.id;
    const files = request.files.length ? mentions.attach(request.files) : [];
    const chips = (files ?? []).flatMap(file => [
      { type: 'fileReference' as const, attrs: { source: file.source, id: file.id } },
      { type: 'text' as const, text: ' ' },
    ]);
    const paragraphs =
      chips.length || request.prompt
        ? [
            {
              type: 'paragraph' as const,
              content: [...chips, ...(request.prompt ? [{ type: 'text' as const, text: request.prompt }] : [])],
            },
          ]
        : [];
    setContent(current => {
      const existing = current.doc.content ?? [];
      const blank = existing.every(node => node.type === 'paragraph' && !node.content?.length);
      return {
        ...current,
        doc: { ...current.doc, content: [...paragraphs, ...(request.caretAtPrompt && blank ? [] : existing)] },
      };
    });
    const focusPrompt = () => {
      const editor = composerInput.current?.editor();
      const prompt = editor?.state.doc.firstChild;
      if (editor && prompt)
        editor
          .chain()
          .focus()
          .setTextSelection(prompt.nodeSize - 1)
          .run();
      else composerInput.current?.focus();
    };
    const focus = request.caretAtPrompt ? focusPrompt : () => composerInput.current?.focus();
    if (window.matchMedia('(max-width: 767px)').matches) {
      canvas.setOpen(false);
      afterCanvasSheetCloses(focus);
    } else if (request.caretAtPrompt) requestAnimationFrame(focus);
    else focus();
    canvas.consumeComposer(request.id);
  }, [canvas.composerRequest, canvas.consumeComposer]);
  const skills = useSlashCommandPicker({
    workspaceId: workspace.id,
    input: composerInput,
    content,
    enabled: !compact,
    skillsEnabled: privateChat || (draft && !sharedChat),
    canCompact: !draft && !compact && uploads.files.length === 0 && mentions.references.length === 0,
    onCompact: () => entryCommands.current.compact(),
    onUploadFile: () => composerFileInput.current?.click(),
    mode: !sharedChat && !compact ? { value: mode, onChange: handleModeChange } : undefined,
    model: models.model,
    models: models.choices,
    onModelChange: models.select,
  });
  useEffect(() => {
    if (!prefill?.skill || sharedChat) return;
    const selected = prefill.skill,
      controller = new AbortController();
    if (
      selected.id === 'agent-authoring' ||
      selected.id === 'workspace-skill-authoring' ||
      selected.id === 'workflow-authoring'
    ) {
      const stagedSkill = {
        skillId: selected.id,
        revision: selected.revision,
        name:
          selected.id === 'agent-authoring'
            ? 'Set up an agent'
            : selected.id === 'workflow-authoring'
              ? 'Draft a workflow'
              : 'Create a reusable skill',
      };
      if (prefill.prompt && !text.trim()) {
        setContent({
          version: 1,
          doc: {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'composerMention',
                    attrs: { kind: 'skill', id: stagedSkill.skillId, label: stagedSkill.name, image: null },
                  },
                  { type: 'text', text: ` ${prefill.prompt}` },
                ],
              },
            ],
          },
        });
      }
      skills.stage(stagedSkill);
      setComposerPlaceholder(prefill.placeholder);
      if (!text.trim()) composerInput.current?.focus();
      onPrefillApplied?.();
      return () => controller.abort();
    }
    void skillApi(workspace.id)
      .read(selected.id, controller.signal)
      .then(
        detail => {
          if (controller.signal.aborted) return;
          if (
            (detail.management &&
              (!detail.management.enabled || detail.management.activeRevision !== selected.revision)) ||
            (!detail.management && detail.revision !== selected.revision)
          ) {
            setSkillHandoffError(
              'This skill version changed or is disabled. Choose an available skill with the / picker.',
            );
          } else {
            skills.stage({
              skillId: selected.id,
              revision: selected.revision,
              name: detail.reviewedDefinition?.name ?? detail.definition.name,
            });
            composerInput.current?.focus();
          }
          onPrefillApplied?.();
        },
        () => {
          if (!controller.signal.aborted) {
            setSkillHandoffError('Could not load the selected skill. Return to Skills and try again.');
            onPrefillApplied?.();
          }
        },
      );
    return () => controller.abort();
  }, [prefill?.skill?.id, prefill?.skill?.revision, sharedChat, workspace.id]);
  const composerExtensions = useMemo(
    () => [skills.extension, ...mentions.extensions],
    [skills.extension, mentions.extensions],
  );
  const picker = skills.suggestion
    ? { id: 'slash-suggestions', activeId: `slash-option-${skills.suggestion.active}`, panel: skills.panel }
    : mentions.suggestion
      ? {
          id: `${mentions.suggestion.key}-suggestions`,
          activeId: `${mentions.suggestion.key}-option-${mentions.suggestion.active}`,
          panel: mentions.panel,
        }
      : undefined;
  const [editing, setEditing] = useState<Pick<Chat, 'title' | 'titleRevision'> | null>(null);
  const [refreshed, setRefreshed] = useState(false);
  const [outgoing, setOutgoing] = useState<OutgoingMessage | null>(null);
  if (outgoing && data?.messages.some(message => message.id === outgoing.id)) setOutgoing(null);
  const posting = useRef(false);
  const sentPrefill = useRef(false);
  const sendNavigation = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const timelineContent = useRef<HTMLDivElement>(null);
  const followLatest = useRef<'following' | 'scrolled' | 'inspecting'>('following');
  const olderScrollHeight = useRef<number | null>(null);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  const [unseenUpdates, setUnseenUpdates] = useState(false);
  const startScreen = useRef(false);
  const pinnedTop = useRef<number | null>(null);
  const pinLatest = (element: HTMLElement) => {
    if (startScreen.current) return;
    element.scrollTop = element.scrollHeight;
    pinnedTop.current = element.scrollTop;
  };
  const inspectActivity = (live: boolean) => {
    const element = timeline.current;
    if (!live || !element || !nearLatest(element)) followLatest.current = 'inspecting';
  };
  const syncLatest = (element: HTMLElement) => {
    const near = startScreen.current || nearLatest(element);
    setAwayFromLatest(!near);
    if (near) setUnseenUpdates(false);
  };
  const updateKey = JSON.stringify([
    data?.messages.at(-1)?.id,
    activityTools.map(tool => [tool.id, tool.activityStatus ?? tool.status]),
  ]);
  const lastUpdate = useRef(updateKey);
  useEffect(() => {
    if (lastUpdate.current !== updateKey && followLatest.current !== 'following') setUnseenUpdates(true);
    lastUpdate.current = updateKey;
  }, [updateKey]);
  const focused = useRef(false);
  useEffect(() => {
    if (read.state.kind === 'ready' && !focused.current) {
      if (document.activeElement === document.body) heading.current?.focus();
      focused.current = true;
    }
  }, [read.state.kind]);
  const refresh = async () => {
    await read.refresh();
    setRefreshed(true);
  };
  const write = useConversationCommand(api, (command, recoveredPages) => {
    if (command.kind === 'answer') setOutgoing(null);
    if (command.kind === 'send' || command.kind === 'answer') {
      if (recoveredPages) setPages(value => Math.max(value, recoveredPages));
      if (command.kind === 'send' && command.model) models.sent();
      setContent(emptyRichDocument());
      uploads.clear();
      mentions.clear();
      skills.clear();
      setComposerPlaceholder(undefined);
    }
    if (command.kind === 'rename') setEditing(null);
    read.restart();
    stream.retry();
    setRefreshed(true);
  });
  const uncertainSend =
    write.state.kind === 'uncertain' && write.state.command.kind === 'send' ? write.state.command : null;
  const recoveredSend =
    uncertainSend && data?.messages.some(message => message.id === uncertainSend.messageId)
      ? uncertainSend.messageId
      : null;
  useEffect(() => {
    if (recoveredSend) void write.recover();
  }, [recoveredSend]);
  const submit = (...args: Parameters<typeof write.submit>) => {
    setRefreshed(false);
    void write.submit(...args);
  };
  const ready = read.state.kind === 'ready' && !read.state.error && !read.state.refreshing;
  const commandFailed = write.state.kind === 'rejected' || write.state.kind === 'uncertain';
  const locked = write.locked || read.state.kind !== 'ready' || !!read.state.error;
  const validation = validContent
    ? text
      ? (textError(text) ?? compactCommandError(text))
      : null
    : 'This message has unsupported formatting. Remove it or use supported formatting before sending.';
  const staged = uploads.files.length > 0 || mentions.references.length > 0 || skills.staged !== null;
  const hasText = !!text.trim();
  const googleBlocked = sharedChat && mentions.references.some(reference => reference.source === 'google');
  const canSend =
    !!validContent &&
    !questionLoading &&
    uploads.ready &&
    !googleBlocked &&
    (hasText ? !textError(text) && !compactCommandError(text) : staged);
  const packageSend =
    !sharedChat &&
    mode !== 'plan' &&
    mode !== 'code' &&
    !staged &&
    !!validContent &&
    !!packageInstallRequest([{ kind: 'text', text, content: validContent }], mode);
  const codeStartInput = mode === 'code' ? buildCodeSessionStartInput(codeDraft) : null;
  const codeSendReady = mode === 'code' && codeStartInput !== null && !codeAvailability?.unavailableReason;
  const answering = !!typedQuestion && !staged && !compactCommand(text);
  const messageAvailable = mode === 'code' ? codeSendReady : (models.usable && !!models.model) || packageSend;
  const sendAvailable = answering || messageAvailable;
  useEffect(() => {
    if (!draft || !prefill?.autoSend || sentPrefill.current || locked) return;
    const content = textDocument(prefill.prompt);
    if (
      !(models.usable && models.model) &&
      !(!sharedChat && packageInstallRequest([{ kind: 'text', text: prefill.prompt, content }], mode))
    )
      return;
    sentPrefill.current = true;
    post(content, [{ kind: 'text', text: prefill.prompt, content }], null, []);
  }, [draft, prefill, locked, models.usable, models.model, sharedChat, mode]);
  function send() {
    if (locked || !validContent || !canSend || !sendAvailable) return;
    if (typedQuestion && answering) {
      answer(typedQuestion, validContent);
      return;
    }
    const compact = !draft && !staged ? compactCommand(text) : null;
    if (compact) {
      post(validContent, [{ kind: 'compact', ...compact }], null, []);
      return;
    }
    const parts: ConversationPart[] = skills.staged
      ? [{ kind: 'skill', skillId: skills.staged.skillId, revision: skills.staged.revision }]
      : [];
    if (hasText) parts.push({ kind: 'text', text, content: validContent });
    for (const file of uploads.files) parts.push({ kind: 'attachment', attachmentId: file.id });
    const orderedReferences = chatDocumentReferences(validContent)
      .map(identity =>
        mentions.references.find(reference => reference.source === identity.source && reference.id === identity.id),
      )
      .filter(reference => reference !== undefined);
    for (const reference of orderedReferences)
      parts.push(
        reference.source === 'tulipfarm'
          ? { kind: 'file', fileId: reference.id }
          : {
              kind: 'google-file',
              fileId: reference.id,
              name: reference.name,
              mimeType: reference.mediaType,
              expectedIntegration: reference.binding,
            },
      );
    post(hasText ? validContent : emptyRichDocument(), parts, skills.staged, orderedReferences);
  }
  function answer(request: NonNullable<typeof typedQuestion>, shown: ChatDocument) {
    if (posting.current) return;
    posting.current = true;
    const otherwise = messageAvailable ? sendCommand([{ kind: 'text', text, content: shown }]) : null;
    if (otherwise)
      setOutgoing({
        id: otherwise.messageId,
        content: structuredClone(shown),
        references: [],
        skill: null,
        at: Date.now(),
      });
    followLatest.current = 'following';
    setRefreshed(false);
    void write
      .submit({
        kind: 'answer',
        chatId,
        requestId: request.id,
        commandId: crypto.randomUUID(),
        responseId: crypto.randomUUID(),
        expectedRevision: request.revision,
        answer: { kind: 'text', text },
        otherwise,
      })
      .finally(() => {
        posting.current = false;
      });
  }
  function pickGitHub(login: string) {
    const reply = `I selected GitHub account ${login}. Continue my previous GitHub request with it.`;
    if (!locked && models.usable) post(textDocument(reply), [{ kind: 'text', text: reply }]);
  }
  function sendLayoutAction(replyId: string, action: Parameters<LayoutHost['send']>[1]) {
    if (draft || locked || posting.current || !models.usable) return;
    posting.current = true;
    const sentMessageId = crypto.randomUUID();
    setOutgoing({
      id: sentMessageId,
      content: textDocument(action.userMessage),
      references: [],
      skill: null,
      at: Date.now(),
    });
    followLatest.current = 'following';
    setRefreshed(false);
    void write
      .submit({
        kind: 'layout-action',
        chatId,
        commandId: crypto.randomUUID(),
        replyId,
        sentMessageId,
        surfaceId: replyId,
        ...action,
      })
      .finally(() => {
        posting.current = false;
      });
  }
  const layoutActions = useRef({ send: sendLayoutAction, api, chatId });
  layoutActions.current = { send: sendLayoutAction, api, chatId };
  const answeredLayouts = (data?.messages ?? [])
    .flatMap(message => message.parts.flatMap(part => (part.kind === 'layout-action' ? [part.action.messageId] : [])))
    .join(',');
  const replyRunning = !!data?.messages.some(
    message => message.turn && ['queued', 'processing', 'waiting', 'reconciling'].includes(message.turn.status),
  );
  const activeTurnInBackground =
    outgoing !== null ||
    ((write.state.kind === 'sending' || write.state.kind === 'checking') &&
      ['send', 'retry', 'layout-action'].includes(write.state.command.kind)) ||
    incomingTurns.length > 0 ||
    !!data?.messages.some(
      message => message.turn && ['queued', 'processing', 'reconciling'].includes(message.turn.status),
    );
  useEffect(() => {
    stream.setKeepAlive(activeTurnInBackground);
  }, [stream.setKeepAlive, activeTurnInBackground]);
  const layoutsLocked =
    draft ||
    locked ||
    replyRunning ||
    !models.usable ||
    !data ||
    data.chat.isClosed ||
    !!(
      data.chat.projectId &&
      projects.state.kind === 'ready' &&
      projects.state.data.find(item => item.id === data.chat.projectId)?.archived
    );
  const { setLayoutHost } = canvas;
  useEffect(() => {
    const answered = new Set(answeredLayouts.split(','));
    setLayoutHost({
      send: (replyId, action) => layoutActions.current.send(replyId, action),
      lookup: (replyId, call) =>
        layoutActions.current.api.layoutFunction(
          layoutActions.current.chatId,
          replyId,
          call,
          AbortSignal.timeout(15000),
        ),
      readOnly: replyId => layoutsLocked || answered.has(replyId),
    });
  }, [answeredLayouts, layoutsLocked, setLayoutHost]);
  useEffect(() => () => setLayoutHost(null), [setLayoutHost]);
  function sendCommand(parts: ConversationPart[]): SendCommand {
    const code = mode === 'code' ? buildCodeSessionStartInput(codeDraft) : null;
    return {
      kind: 'send',
      chatId,
      commandId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      ...(models.model ? { model: models.model.id } : {}),
      ...(models.model?.plan && planAccount?.value ? { planConnectionId: planAccount.value } : {}),
      parts,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      mode,
      ...(code ? { code } : {}),
    };
  }
  function post(
    shown: ChatDocument,
    parts: ConversationPart[],
    skill: SkillReference | null = null,
    references = mentions.references,
  ) {
    const packageRequest = !sharedChat && packageInstallRequest(parts, mode);
    const codePayload = mode === 'code' ? buildCodeSessionStartInput(codeDraft) : null;
    if (
      (!codePayload && !packageRequest && (!models.usable || !models.model)) ||
      (mode === 'code' && !codePayload) ||
      locked ||
      posting.current
    )
      return;
    posting.current = true;
    const command = sendCommand(parts);
    if (draft) {
      sendNavigation.current = true;
      void (
        agent
          ? navigate({
              to: '/$workspaceSlug/agents/$agentId/chats/$chatId',
              params: { workspaceSlug, agentId: agent.id, chatId },
              replace: prefill?.autoSend === true,
            })
          : navigate({
              to: '/$workspaceSlug/chat/$chatId',
              params: { workspaceSlug, chatId },
              replace: prefill?.autoSend === true,
            })
      ).finally(() => {
        sendNavigation.current = false;
      });
    }
    const outgoingMessage = {
      id: command.messageId,
      content: structuredClone(shown),
      references: [...references],
      skill,
      at: Date.now(),
    };
    if (startScreen.current) startScreenTransition(() => setOutgoing(outgoingMessage));
    else setOutgoing(outgoingMessage);
    followLatest.current = 'following';
    setRefreshed(false);
    void write.submit(command).finally(() => {
      posting.current = false;
    });
  }
  const titleValidation = editing ? titleError(editing.title) : null;
  const project =
    data?.chat.projectId && projects.state.kind === 'ready'
      ? projects.state.data.find(item => item.id === data.chat.projectId)
      : undefined;
  const projectArchived = !!project?.archived;
  const sharedProjectId = data?.chat.projectId;
  const projectSharingScope = sharedProjectId
    ? () => (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="scope"
                size="sm"
                aria-label={`Project sharing details: ${project?.name ?? 'project'}`}
                title="Project sharing details"
              />
            }
          >
            <FolderIcon size="md" aria-hidden="true" />
            <span className="truncate">
              {project?.name ?? 'Project unavailable'}
              {projectArchived ? ' (archived)' : ''}
            </span>
          </PopoverTrigger>
          <PopoverContent side="top" align="start">
            <PopoverTitle>Shared in this project</PopoverTitle>
            <p className="text-sm text-muted-foreground">Project members can read this chat.</p>
            {projectArchived && (
              <p className="text-sm text-muted-foreground">The project is archived, so this chat is read-only.</p>
            )}
            <div className="grid min-w-0 grid-cols-1">
              <Button
                variant="link"
                size="md"
                nativeButton={false}
                render={
                  <Link
                    to="/$workspaceSlug/projects/$projectId"
                    params={{ workspaceSlug, projectId: sharedProjectId }}
                  />
                }
              >
                <span className="min-w-0 flex-1 truncate text-start">{project?.name ?? 'Open project'}</span>
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      )
    : undefined;
  const {
    pending,
    waiting,
    pendingQueued,
    queuedMessages,
    queueLabel,
    unconfirmed,
    replyAfter,
    draftSent,
    turn,
    thinking,
    narration,
    savedNarration,
    answerText,
    layoutJson,
    activity,
    status,
    stalledTurn,
    slowTurn,
  } = useCurrentReply({
    messages: data?.messages,
    outgoing,
    command: write.state,
    stream,
  });
  const sentId = useRef<string | null>(null);
  if (pending) sentId.current = pending.id;
  const stopReply = turn
    ? () =>
        submit({
          kind: 'cancel',
          chatId,
          commandId: crypto.randomUUID(),
          turnId: turn.id,
          expectedGeneration: turn.generation,
        })
    : undefined;
  const currentTool = activityTools.find(tool => (tool.activityStatus ?? tool.status) === 'running');
  const baseActivityLabel =
    currentTool && !status
      ? currentTool.activity?.trim() || currentTool.presentation?.label || toolActivityItems([currentTool])[0]?.label
      : thinking
        ? activity.label
        : null;
  const activityLabel = useRotatingLabel(baseActivityLabel);
  const continuesBelow = !!turn && replyContinuesBelow(data?.messages ?? [], turn.id);
  const live = !!narration;
  useEffect(() => {
    if (live) void GitHubChatResponse.preload();
  }, [live]);
  const empty = data?.messages.length === 0 && !pending && incomingTurns.length === 0 && !packages.active;
  const isHomeDraft = !compact && empty && !agent && draft;
  const operationsRead = useOperationsOverview(workspace.id, isHomeDraft);
  const operationsPending = isHomeDraft && operationsRead.state.kind === 'loading';
  const operationsHome =
    isHomeDraft && operationsRead.state.kind === 'ready' && operationsRead.state.data.hasOperations
      ? operationsRead.state.data
      : null;
  const commands: { compact: () => void; retryHandoff: (compactionId: string) => void; control: ControlTurn } = {
    compact: () => {
      if (!locked && models.usable && !staged) post(textDocument('/compact'), [{ kind: 'compact' }], null, []);
    },
    retryHandoff: compactionId => {
      if (!locked && models.usable) post(textDocument('Retry handoff'), [{ kind: 'compact', compactionId }], null, []);
    },
    control: (message, kind) => {
      if (message.turn)
        submit({
          kind,
          chatId,
          commandId: crypto.randomUUID(),
          turnId: message.turn.id,
          expectedGeneration: message.turn.generation,
        });
    },
  };
  const entryCommands = useRef(commands);
  entryCommands.current = commands;
  const retryHandoff = useCallback((compactionId: string) => entryCommands.current.retryHandoff(compactionId), []);
  const controlEntry = useCallback<ControlTurn>((message, kind) => entryCommands.current.control(message, kind), []);
  const entryModelName = useCallback((id: string) => modelName(modelFamilies, id), [modelFamilies]);
  const fallbackControls = useMemo<FallbackControls>(
    () => ({
      currentModel: models.model?.id,
      canSwitchTo: id => models.choices.some(choice => choice.id === id && !choice.disabled),
      switchModel: models.select,
    }),
    [models.model?.id, models.choices, models.select],
  );
  startScreen.current = !compact && empty;
  const latestId = pending?.id ?? data?.messages.at(-1)?.id;
  const firstId = data?.messages.at(0)?.id;
  useLayoutEffect(() => {
    const element = timeline.current;
    if (!element) return;
    if (olderScrollHeight.current !== null) {
      element.scrollTop += element.scrollHeight - olderScrollHeight.current;
      olderScrollHeight.current = null;
    } else if (followLatest.current === 'following') pinLatest(element);
  }, [latestId, firstId, thinking]);
  useLayoutEffect(() => {
    const element = timeline.current;
    const content = timelineContent.current;
    if (!element || !content) return;
    const observer = new ResizeObserver(() => {
      if (olderScrollHeight.current !== null) return;
      if (followLatest.current === 'following') pinLatest(element);
      else syncLatest(element);
    });
    observer.observe(content);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const liveReply = (messages: ConversationMessage[], at: number) =>
    layoutJson && turn ? (
      <li key="live-reply" aria-busy={!read.uncertain}>
        <span className="sr-only">TulipFarm said</span>
        <LayoutPreview chatId={chatId} turnId={turn.id} json={layoutJson} />
      </li>
    ) : answerText ? (
      <li key="live-reply" aria-busy={!read.uncertain}>
        <Message align="start">
          <MessageContent>
            <span className="sr-only">TulipFarm said</span>
            <AssistantText
              workspaceId={workspace.id}
              chatId={chatId}
              text={answerText}
              streaming={!read.uncertain}
              rowViews={entryDetails(messages, modelFamilies).rowViews[at] ?? []}
            />
          </MessageContent>
        </Message>
        {!waiting && !pendingQueued && !turn && !incomingTurns.length && (
          <ToolActivity
            key="activity"
            variant="transcript"
            items={[]}
            active={thinking && !read.uncertain}
            activityLabel={activityLabel}
          />
        )}
      </li>
    ) : (
      thinking &&
      !read.uncertain && (
        <li key="live-reply" aria-busy="true" className="space-y-2">
          {continuesBelow && <ToolActivity variant="transcript" items={[]} active activityLabel={activityLabel} />}
          {continuesBelow && <LiveNarration text={narration} saved={savedNarration} />}
          {slowTurn && (
            <div className="flex flex-wrap items-center gap-3">
              <p role="status" className="text-sm text-muted-foreground">
                This step is taking longer than usual. The reply continues, or you can stop it.
              </p>
              <Button
                size="sm"
                variant="outline"
                disabled={locked}
                onClick={() =>
                  submit({
                    kind: 'cancel',
                    chatId,
                    commandId: crypto.randomUUID(),
                    turnId: slowTurn.id,
                    expectedGeneration: slowTurn.generation,
                  })
                }
              >
                Stop reply
              </Button>
            </div>
          )}
        </li>
      )
    );
  const trailingReply = (messages: ConversationMessage[]) =>
    replyAfter === null ? liveReply(messages, messages.length - 1) : null;
  const agentEmpty = !!agent && empty && !compact;
  const composerContent = (
    <div className="mx-auto w-full max-w-3xl space-y-3">
      <CommandFeedback
        write={write}
        refreshed={refreshed && ready}
        refresh={() => void refresh()}
        review={() => {
          if (editing && read.state.kind === 'ready')
            setEditing({ ...editing, titleRevision: read.state.data.chat.titleRevision });
        }}
      />
      {skillHandoffError && (
        <Alert variant="destructive">
          <AlertDescription>{skillHandoffError}</AlertDescription>
        </Alert>
      )}
      {notice}
      <div data-slot="conversation-input" className={questionPending ? 'space-y-1.5' : 'space-y-3'}>
        <div className={compact ? 'max-h-64 space-y-2 overflow-y-auto overscroll-contain empty:hidden' : 'space-y-2'}>
          {!sharedChat && <BudPreferences chatId={chatId} onReturnFocus={() => composerInput.current?.focus()} />}
          <ApprovalDock />
          <QuestionDock onReturnFocus={() => composerInput.current?.focus()} />
        </div>
        <Composer
          compact={compact}
          minRows={1}
          inputRef={composerInput}
          fileInputRef={composerFileInput}
          content={draftSent ? emptyRichDocument() : content}
          onContentChange={setContent}
          onSend={send}
          answersQuestion={answering}
          canSend={!locked && canSend && sendAvailable && (!agent || agent.canChat)}
          placeholder={
            compact
              ? 'Reply…'
              : empty
                ? (composerPlaceholder ??
                  (agent
                    ? 'Ask anything…'
                    : isMobile
                      ? 'What would you like to get done?'
                      : 'What would you like to get done? / for commands, # for files, @ for agents or people'))
                : isMobile
                  ? 'Reply…'
                  : 'Reply — / for commands, # for files, @ for agents or people'
          }
          mode={!sharedChat && !compact ? { value: mode, onChange: handleModeChange } : undefined}
          onOpenCommands={!compact ? skills.toggle : undefined}
          commandsOpen={!!skills.suggestion}
          codeHeader={
            !sharedChat && !compact && mode === 'code' ? (
              <CodeSessionBar
                workspaceId={workspace.id}
                workspaceSlug={workspaceSlug}
                availability={codeAvailability}
                draft={codeDraft}
                onChange={setCodeDraft}
                disabled={write.locked || projectArchived}
              />
            ) : undefined
          }
          sendDisabledReason={
            !answering && !sharedChat && !compact && mode === 'code'
              ? !codeStartInput
                ? 'Select a repository to start a code session'
                : (codeAvailability?.unavailableReason ?? undefined)
              : undefined
          }
          codeNotice={
            !sharedChat && !compact && mode === 'code' ? (
              <CodeSessionNotice
                workspaceSlug={workspaceSlug}
                availability={codeAvailability}
                loading={codeAvailabilityLoading}
                codingAgent={codeDraft.codingAgent}
              />
            ) : undefined
          }
          codeAgentPicker={
            !sharedChat && !compact && mode === 'code' ? (
              <CodeAgentPicker
                value={codeDraft.codingAgent}
                availability={codeAvailability}
                onChange={codingAgent => setCodeDraft(current => ({ ...current, codingAgent }))}
                disabled={write.locked || projectArchived}
              />
            ) : undefined
          }
          scope={agent ? scope : draft && empty ? scope : projectSharingScope}
          onStop={!text && !staged ? stopReply : undefined}
          disabled={write.locked || projectArchived || (!!agent && !agent.canChat)}
          sending={write.state.kind === 'sending'}
          validation={validation}
          onFiles={uploads.add}
          attachments={
            !draftSent &&
            (uploads.files.length > 0 || mentions.references.length > 0 || uploads.error || mentions.notice) ? (
              <div className="space-y-2">
                <StagedAttachments
                  uploads={uploads}
                  disabled={write.locked}
                  reading={{
                    imageInput: modelFamilies.find(family => family.id === models.model?.id)?.imageInput ?? null,
                  }}
                  references={{ items: mentions.references, notice: mentions.notice }}
                  blocked={
                    googleBlocked && (
                      <GooglePrivateOnly
                        disabled={write.locked}
                        draft={draft}
                        remove={() => {
                          for (const reference of mentions.references)
                            if (reference.source === 'google') mentions.remove(reference);
                        }}
                        usePrivate={() => {
                          if (draft || mentions.moveGoogleToNewChat())
                            void navigate({
                              to: '/$workspaceSlug',
                              params: { workspaceSlug },
                              search: {},
                              ignoreBlocker: true,
                            });
                        }}
                      />
                    )
                  }
                />
              </div>
            ) : undefined
          }
          extensions={composerExtensions}
          picker={picker}
          model={models.model}
          models={models.choices}
          onModelChange={models.select}
          planAccount={planAccount}
        />
        {typedQuestion && staged && (
          <p role="status" className="px-2 text-xs text-muted-foreground">
            Answers can’t include files or skills, so this will be sent as a separate message.
          </p>
        )}
      </div>
      <ChatModelStatus
        catalog={models}
        slug={workspaceSlug}
        quiet={commandFailed || (read.state.kind === 'ready' && !!read.state.error)}
      />
      {!compact && !agentEmpty && (
        <p className="-mt-1.5 hidden text-center text-xs text-muted-foreground sm:block">
          TulipFarm can make mistakes. Check important details.
        </p>
      )}
    </div>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {!draft && (
        <MoveToProjectDialog
          workspaceId={workspace.id}
          open={moving}
          onOpenChange={setMoving}
          onMove={projectId => submit({ kind: 'move', chatId, commandId: crypto.randomUUID(), projectId })}
        />
      )}
      <UnsavedChanges
        dirty={
          !persistent &&
          ((!!text && !(prefill?.prompt && text === prefill.prompt && !staged)) ||
            staged ||
            !!editing ||
            write.state.kind === 'sending' ||
            write.state.kind === 'uncertain')
        }
        allowNavigation={sendNavigation}
        onDiscard={() => {
          mentions.clear();
          uploads.clear();
        }}
      />
      {!compact &&
        headerElement &&
        createPortal(
          <>
            {data ? (
              <div className="flex min-w-0 flex-1 items-center gap-1">
                <h1
                  ref={heading}
                  tabIndex={-1}
                  title={operationsHome ? 'Home' : data.chat.title}
                  data-slot="chat-title"
                  className="min-w-0 truncate text-sm font-medium outline-none"
                >
                  <TypedText
                    text={operationsHome ? 'Home' : data.chat.title}
                    animate={!operationsHome && !data.chat.titleManual && data.chat.titleRevision > 1}
                  />
                </h1>
                {!draft && (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={<Button size="icon-sm" variant="ghost" aria-label="Chat actions" title="Chat actions" />}
                    >
                      <ChevronDownIcon size="md" aria-hidden="true" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent size="menu" align="end">
                      <DropdownMenuItem
                        disabled={locked || !!editing}
                        onClick={() => setEditing({ title: data.chat.title, titleRevision: data.chat.titleRevision })}
                      >
                        Edit title
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={locked}
                        onClick={() =>
                          submit(
                            {
                              kind: 'archive',
                              chatId,
                              commandId: crypto.randomUUID(),
                              archived: !data.chat.archived,
                            },
                            data.chat,
                          )
                        }
                      >
                        {data.chat.archived ? 'Restore chat' : 'Archive chat'}
                      </DropdownMenuItem>
                      {!data.chat.archived && (
                        <DropdownMenuItem
                          disabled={locked}
                          onClick={() =>
                            submit(
                              {
                                kind: 'pin',
                                chatId,
                                commandId: crypto.randomUUID(),
                                pinned: !data.chat.pinned,
                              },
                              data.chat,
                            )
                          }
                        >
                          {data.chat.pinned ? 'Unpin chat' : 'Pin chat'}
                        </DropdownMenuItem>
                      )}
                      {!data.chat.projectId && !data.chat.agentId && !persistent && (
                        <DropdownMenuItem disabled={locked} onClick={() => setMoving(true)}>
                          Move to project
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
            ) : (
              <span className="flex-1 text-sm text-muted-foreground">
                {read.state.kind === 'loading' ? 'Loading chat…' : 'Chat unavailable'}
              </span>
            )}
            <ChatCanvasToggle />
          </>,
          headerElement,
        )}
      {agentEmpty && agent ? (
        <div
          ref={timeline}
          role="region"
          aria-label="Conversation"
          tabIndex={0}
          className="conversation-timeline min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 sm:px-6"
        >
          <div
            ref={timelineContent}
            className="mx-auto flex min-h-full w-full max-w-3xl flex-col justify-center gap-6 py-8"
          >
            <hgroup className="space-y-2">
              <h2 className="flex items-center gap-3 text-4xl font-semibold tracking-tight sm:text-5xl">
                <MonsterAvatar agentId={agent.id} size={40} />
                <span className="min-w-0 truncate">{agent.name}</span>
              </h2>
              <p className="line-clamp-2 text-base leading-relaxed text-muted-foreground sm:text-lg">
                {agent.instructions || 'How can I help you today?'}
              </p>
            </hgroup>
            {agent.blockedNotice}
            {agent.canChat && composerContent}
            {agent.canChat && (
              <SuggestionGrid>
                <SuggestionCard
                  tone="primary"
                  icon={<MessageEditIcon size="md" />}
                  kind="Get started"
                  label="What can you help me with?"
                  disabled={locked || !models.usable || !!text || staged}
                  onClick={() => {
                    if (!locked && models.usable && !text && !staged) {
                      const prompt =
                        'What can you help me with, and what data or tools do you have access to right now?';
                      post(textDocument(prompt), [{ kind: 'text', text: prompt }]);
                    }
                  }}
                />
                <SuggestionCard
                  tone="info"
                  icon={<TasksIcon size="md" />}
                  kind="Status check"
                  label="Summarize what needs attention"
                  disabled={locked || !models.usable || !!text || staged}
                  onClick={() => {
                    if (!locked && models.usable && !text && !staged) {
                      const prompt = 'Summarize what needs attention right now and highlight any next steps.';
                      post(textDocument(prompt), [{ kind: 'text', text: prompt }]);
                    }
                  }}
                />
                <SuggestionCard
                  tone="success"
                  icon={<NoteIcon size="md" />}
                  kind="Walkthrough"
                  label="Run a typical task together"
                  disabled={locked || !models.usable || !!text || staged}
                  onClick={() => {
                    if (!locked && models.usable && !text && !staged) {
                      const prompt =
                        'Walk me through a typical task you handle and ask me for the details you need to start.';
                      post(textDocument(prompt), [{ kind: 'text', text: prompt }]);
                    }
                  }}
                />
              </SuggestionGrid>
            )}
            <p className="hidden text-center text-xs text-muted-foreground sm:block">
              TulipFarm can make mistakes. Check important details.
            </p>
          </div>
        </div>
      ) : (
        <>
          <div
            ref={timeline}
            role="region"
            aria-label="Conversation"
            tabIndex={0}
            className={
              compact
                ? 'conversation-timeline min-h-0 flex-1 overflow-y-auto overscroll-contain px-3'
                : `conversation-timeline min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 sm:px-6 ${empty ? 'overflow-x-clip' : ''} ${visible ? 'chat-timeline-transition' : ''}`
            }
            onScroll={event => {
              const element = event.currentTarget;
              if (followLatest.current === 'following' && element.scrollTop === pinnedTop.current) pinLatest(element);
              else if (followLatest.current !== 'inspecting' && !startScreen.current)
                followLatest.current = nearLatest(element) ? 'following' : 'scrolled';
              syncLatest(element);
            }}
          >
            <div
              ref={timelineContent}
              className={
                compact
                  ? 'w-full space-y-3 py-3'
                  : empty
                    ? 'mx-auto w-full max-w-3xl space-y-8 pt-8 pb-6 sm:pt-16'
                    : 'mx-auto w-full max-w-3xl space-y-6 py-6 sm:py-8'
              }
            >
              {data?.chat.archived && (
                <p role="status" className="text-sm text-muted-foreground">
                  This chat is archived. Messages stay saved and any active reply finishes.
                </p>
              )}
              {editing && (
                <form
                  className="space-y-2 rounded-lg border p-4"
                  onSubmit={event => {
                    event.preventDefault();
                    if (!locked && !titleValidation)
                      submit(
                        {
                          kind: 'rename',
                          chatId,
                          commandId: crypto.randomUUID(),
                          title: editing.title.trim(),
                          expectedRevision: editing.titleRevision,
                        },
                        data?.chat,
                      );
                  }}
                >
                  <Label htmlFor="chat-title">Chat title</Label>
                  <Input
                    id="chat-title"
                    autoFocus
                    value={editing.title}
                    maxLength={640}
                    disabled={locked}
                    aria-invalid={!!titleValidation}
                    aria-describedby={titleValidation ? 'title-error' : undefined}
                    onChange={event => setEditing({ ...editing, title: event.target.value })}
                  />
                  {titleValidation && (
                    <p id="title-error" role="alert">
                      {titleValidation}
                    </p>
                  )}
                  <div className="flex gap-2">
                    <Button type="submit" disabled={locked || !!titleValidation}>
                      Save title
                    </Button>
                    <Button variant="ghost" disabled={write.locked} onClick={() => setEditing(null)}>
                      Cancel title edit
                    </Button>
                  </div>
                </form>
              )}
              <ConversationRead
                state={read.state.kind === 'ready' && data ? { ...read.state, data } : read.state}
                refresh={read.refresh}
                quiet={commandFailed}
              >
                {history => (
                  <>
                    {history.nextBefore && (
                      <div className="flex justify-center">
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!ready}
                          onClick={() => {
                            olderScrollHeight.current = timeline.current?.scrollHeight ?? null;
                            setPages(value => value + 1);
                          }}
                        >
                          Load older messages
                        </Button>
                      </div>
                    )}
                    {empty ? (
                      compact ? (
                        <p className="text-sm text-muted-foreground">What can I help you with?</p>
                      ) : operationsHome || operationsPending ? null : (
                        <Greeting />
                      )
                    ) : (
                      <PackageChatProvider
                        value={{
                          packages,
                          chatId,
                          disabled: history.chat.isClosed || projectArchived,
                          foreground: visible && !compact,
                        }}
                      >
                        <ol aria-label="Messages" className={compact ? 'space-y-3' : 'space-y-8'}>
                          {[
                            ...history.messages.flatMap((message, index) => {
                              const live = index === replyAfter ? liveReply(history.messages, index) : null;
                              const next = history.messages[index + 1];
                              const answered =
                                message.author === 'human' &&
                                !!message.turn &&
                                (live
                                  ? true
                                  : index === history.messages.length - 1
                                    ? !pending && !incomingTurns.length && !!trailingReply(history.messages)
                                    : next?.author === 'assistant' && !answerOnly(next));
                              return [
                                answerOnly(message) ? null : (
                                  <li
                                    key={
                                      message.id === sentId.current
                                        ? 'pending'
                                        : message.turn
                                          ? `turn:${message.turn.id}`
                                          : message.id
                                    }
                                    className={answered ? 'mb-3 space-y-3' : 'space-y-3'}
                                  >
                                    <ConversationEntry
                                      api={api}
                                      chatId={chatId}
                                      slug={workspaceSlug}
                                      message={message}
                                      latest={index === history.messages.length - 1}
                                      rowViews={entryDetails(history.messages, modelFamilies).rowViews[index]!}
                                      stats={entryDetails(history.messages, modelFamilies).stats[index]}
                                      modelName={entryModelName}
                                      fallbackTurn={entryDetails(history.messages, modelFamilies).fallbacks.get(
                                        message.id,
                                      )}
                                      fallbackControls={
                                        entryDetails(history.messages, modelFamilies).fallbacks.has(message.id)
                                          ? fallbackControls
                                          : undefined
                                      }
                                      disabled={locked}
                                      retryHandoff={retryHandoff}
                                      control={controlEntry}
                                    />
                                    {queuedMessages.includes(message) && message.turn && (
                                      <div className="flex flex-col items-end gap-2">
                                        <p role="status" className="text-sm text-muted-foreground">
                                          {queueLabel}
                                        </p>
                                        <Button
                                          size="sm"
                                          variant="outline"
                                          disabled={locked}
                                          onClick={() =>
                                            submit({
                                              kind: 'cancel',
                                              chatId,
                                              commandId: crypto.randomUUID(),
                                              turnId: message.turn!.id,
                                              expectedGeneration: message.turn!.generation,
                                            })
                                          }
                                        >
                                          Remove queued message
                                        </Button>
                                      </div>
                                    )}
                                    <ToolActivity
                                      key="activity"
                                      variant="transcript"
                                      items={toolActivityItems(message.tools, { admin, uncertain: read.uncertain })}
                                      active={
                                        thinking &&
                                        !read.uncertain &&
                                        !!turn &&
                                        message.turn?.id === turn.id &&
                                        !continuesBelow
                                      }
                                      activityLabel={
                                        message.turn?.id === turn?.id && !continuesBelow ? activityLabel : undefined
                                      }
                                      onToggle={() =>
                                        inspectActivity(thinking && !!turn && message.turn?.id === turn.id)
                                      }
                                    />
                                    <MemoryChanges tools={message.tools} />
                                    {message.turn?.id === turn?.id && !continuesBelow && (
                                      <LiveNarration text={narration} saved={savedNarration} />
                                    )}
                                    {message.turn?.status === 'waiting' &&
                                      (() => {
                                        const note = message.tools.filter(tool => tool.narration).at(-1)?.narration;
                                        return note ? <StepNarration text={note} /> : null;
                                      })()}
                                    {message.parts.map((part, index) =>
                                      part.kind === 'request' ? (
                                        <InteractionCard key={index} api={api} chatId={chatId} reference={part} />
                                      ) : null,
                                    )}
                                    {message.tools.map(tool => {
                                      const replyTurn = message.turn;
                                      return tool.tool === 'agents.delegate' ? (
                                        <SubagentFanout
                                          key={`subagents:${tool.id}`}
                                          tool={tool}
                                          live={stream.subagents?.get(tool.id)}
                                          families={modelFamilies}
                                          stop={
                                            replyTurn?.status === 'processing'
                                              ? key =>
                                                  api.stopSubagent(
                                                    chatId,
                                                    replyTurn.id,
                                                    tool.id,
                                                    key,
                                                    AbortSignal.timeout(15_000),
                                                  )
                                              : undefined
                                          }
                                        />
                                      ) : null;
                                    })}
                                    <ConversationTools
                                      api={api}
                                      chatId={chatId}
                                      slug={workspaceSlug}
                                      message={message}
                                      latest={index === history.messages.length - 1}
                                      changed={read.refresh}
                                      githubLocked={
                                        locked ||
                                        history.messages.some(
                                          item =>
                                            item.turn &&
                                            !['completed', 'cancelled', 'blocked'].includes(item.turn.status),
                                        )
                                      }
                                      pickGitHub={pickGitHub}
                                      correct={() => composerInput.current?.focus()}
                                    />
                                    {message.turn?.status === 'cancelled' &&
                                      !history.messages.some(item => item.stoppedTurnId === message.turn?.id) && (
                                        <Message align="start">
                                          <MessageContent>
                                            <p className="text-xs text-muted-foreground">{turnLabels.cancelled}</p>
                                          </MessageContent>
                                        </Message>
                                      )}
                                  </li>
                                ),
                                live,
                              ];
                            }),
                            pending ? (
                              <li
                                key="pending"
                                className={`space-y-3 ${trailingReply(history.messages) && !incomingTurns.length ? 'mb-3' : ''} ${!compact && visible ? 'chat-sent-transition' : ''}`.trim()}
                              >
                                <Message align="end">
                                  <MessageContent>
                                    {pending.skill && <SentSkill skill={pending.skill} />}
                                    <MessageBubble variant="secondary">
                                      <RichMessage
                                        content={pending.content}
                                        file={reference =>
                                          reference.source === 'tulipfarm' ? (
                                            <ConversationFileReference
                                              workspaceId={workspace.id}
                                              slug={workspaceSlug}
                                              fileId={reference.id}
                                            />
                                          ) : (
                                            (() => {
                                              const item = pending.references.find(
                                                candidate =>
                                                  candidate.source === 'google' && candidate.id === reference.id,
                                              );
                                              return item?.source === 'google' ? (
                                                <ConversationGoogleFileReference
                                                  slug={workspaceSlug}
                                                  fileId={item.id}
                                                  name={item.name}
                                                  mimeType={item.mediaType}
                                                />
                                              ) : null;
                                            })()
                                          )
                                        }
                                      />
                                    </MessageBubble>
                                    {waiting && (
                                      <p className="self-end text-xs text-muted-foreground">Sending when ready</p>
                                    )}
                                    {pendingQueued && (
                                      <p role="status" className="self-end text-sm text-muted-foreground">
                                        {queueLabel}
                                      </p>
                                    )}
                                    {unconfirmed && (
                                      <p className="self-end text-xs text-muted-foreground">
                                        {write.state.kind === 'uncertain' && write.state.unsent
                                          ? 'Not sent'
                                          : 'Not confirmed sent'}
                                      </p>
                                    )}
                                  </MessageContent>
                                </Message>
                                {!waiting && !pendingQueued && !turn && !incomingTurns.length && (
                                  <ToolActivity
                                    key="activity"
                                    variant="transcript"
                                    items={[]}
                                    active={thinking && !read.uncertain}
                                    activityLabel={activityLabel}
                                  />
                                )}
                              </li>
                            ) : null,
                            ...incomingTurns.map(incoming => (
                              <li key={`turn:${incoming.id}`}>
                                <ToolActivity
                                  key="activity"
                                  variant="transcript"
                                  items={toolActivityItems(incoming.tools, { admin, uncertain: read.uncertain })}
                                  active={thinking && !read.uncertain}
                                  activityLabel={activityLabel}
                                  onToggle={() => inspectActivity(thinking)}
                                />
                                {incoming.tools.map(tool =>
                                  tool.tool === 'agents.delegate' ? (
                                    <SubagentFanout
                                      key={`subagents:${tool.id}`}
                                      tool={tool}
                                      live={stream.subagents?.get(tool.id)}
                                      families={modelFamilies}
                                      stop={key =>
                                        api.stopSubagent(chatId, incoming.id, tool.id, key, AbortSignal.timeout(15_000))
                                      }
                                    />
                                  ) : null,
                                )}
                              </li>
                            )),
                          ]}
                          {trailingReply(history.messages)}
                          {read.uncertain && (
                            <li>
                              <Alert>
                                <AlertDescription>We couldn't confirm whether this reply finished.</AlertDescription>
                                <div className="mt-2 flex flex-wrap gap-2">
                                  <Button
                                    variant="outline"
                                    disabled={read.state.kind === 'ready' && read.state.refreshing}
                                    onClick={() => {
                                      stream.retry();
                                      read.retryStatus();
                                    }}
                                  >
                                    Retry
                                  </Button>
                                  {stopReply && (text || staged) && (
                                    <Button variant="outline" disabled={locked} onClick={stopReply}>
                                      Stop reply
                                    </Button>
                                  )}
                                </div>
                              </Alert>
                            </li>
                          )}
                          {stalledTurn && (
                            <li>
                              <Alert>
                                <AlertTitle>Reply is taking too long</AlertTitle>
                                <AlertDescription>
                                  The reply has not started after 1 minute. Cancel it, then send your message again.
                                </AlertDescription>
                                <div className="mt-2 flex flex-wrap gap-2">
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={locked}
                                    onClick={() =>
                                      submit({
                                        kind: 'cancel',
                                        chatId,
                                        commandId: crypto.randomUUID(),
                                        turnId: stalledTurn.id,
                                        expectedGeneration: stalledTurn.generation,
                                      })
                                    }
                                  >
                                    Cancel reply
                                  </Button>
                                </div>
                              </Alert>
                            </li>
                          )}
                        </ol>
                      </PackageChatProvider>
                    )}
                    {!draft && !empty && history.chat.isClosed && (
                      <ChatMaintenance api={api} chatId={chatId} disabled={locked} />
                    )}
                    {!draft && (
                      <ChatPackages
                        packages={packages}
                        chatId={chatId}
                        disabled={history.chat.isClosed || projectArchived}
                        foreground={visible && !compact}
                      />
                    )}
                    {!empty && (
                      <IntegrationLinks
                        workspaceId={workspace.id}
                        slug={workspaceSlug}
                        chatId={chatId}
                        messages={history.messages}
                      />
                    )}
                    {persisted && !empty && (
                      <ChatPlans
                        workspaceId={workspace.id}
                        chatId={chatId}
                        tools={history.messages.flatMap(message => message.tools)}
                        foreground={visible && !compact}
                        revision={(() => {
                          const last = history.messages.at(-1);
                          return `${last?.id}:${last?.turn?.status}`;
                        })()}
                      />
                    )}
                  </>
                )}
              </ConversationRead>
              {!compact &&
                empty &&
                !agent &&
                (() => {
                  const canReplaceDraft = !text || (!!prefill?.prompt && text === prefill.prompt);
                  const promptDisabled = locked || !models.usable || !canReplaceDraft || staged;
                  const sendPrompt = (prompt: string) => {
                    if (!promptDisabled) post(textDocument(prompt), [{ kind: 'text', text: prompt }]);
                  };
                  if (operationsHome)
                    return (
                      <OperationsHome overview={operationsHome} chatDisabled={promptDisabled} onAskBud={sendPrompt} />
                    );
                  if (operationsPending) return null;
                  if (firstChat)
                    return (
                      <section aria-label="Try an example" className="space-y-2">
                        <p className="text-sm text-muted-foreground">Try an example</p>
                        <OperationExamples
                          disabled={locked || staged || (!!text && text !== example)}
                          value={text === example ? example : ''}
                          onChoose={title => {
                            setExample(title);
                            setContent(textDocument(title));
                            selectPrefill(title, true);
                          }}
                        />
                      </section>
                    );
                  return (
                    <StartingTasks
                      disabled={promptDisabled}
                      disabledReason={
                        !models.usable
                          ? 'No AI model is available to you yet. Ask a workspace admin to turn one on.'
                          : !canReplaceDraft || staged
                            ? 'Clear your current draft to use a suggested prompt.'
                            : null
                      }
                      onChoose={sendPrompt}
                    />
                  );
                })()}
              {draft && empty && !agent && !operationsHome && !operationsPending && (
                <UpcomingMeetings
                  workspaceId={workspace.id}
                  disabled={locked || !models.usable || !!text || staged}
                  onShowAll={() => {
                    if (!locked && models.usable && !text && !staged)
                      post(textDocument(showAllMeetingsPrompt), [{ kind: 'text', text: showAllMeetingsPrompt }]);
                  }}
                />
              )}
              {!draft && data?.hasGitHubProposals && (
                <GitHubBatches
                  workspaceId={workspace.id}
                  chatId={chatId}
                  revision={JSON.stringify(
                    data.messages.map(message => [message.id, message.turn?.status, message.tools]),
                  )}
                />
              )}
            </div>
          </div>
          <footer
            className={
              compact
                ? 'relative shrink-0 px-3 pb-3'
                : `relative shrink-0 px-3 pt-2 pb-3 sm:px-6 sm:pb-2 ${visible ? 'chat-composer-transition' : ''}`
            }
          >
            {awayFromLatest && (
              <div className="pointer-events-none absolute inset-x-0 bottom-full flex justify-center pb-2 *:pointer-events-auto">
                <Button
                  size={unseenUpdates ? 'sm' : 'icon-sm'}
                  variant="outline"
                  aria-label="Jump to latest"
                  title="Jump to latest"
                  onClick={() => {
                    const element = timeline.current;
                    if (element) pinLatest(element);
                    followLatest.current = 'following';
                    setAwayFromLatest(false);
                    setUnseenUpdates(false);
                  }}
                >
                  <ArrowDownIcon size="sm" aria-hidden="true" />
                  {unseenUpdates && 'New updates'}
                </Button>
              </div>
            )}
            {composerContent}
          </footer>
        </>
      )}
    </div>
  );
}

const nearLatest = (element: HTMLElement) => element.scrollHeight - element.scrollTop - element.clientHeight < 80;
