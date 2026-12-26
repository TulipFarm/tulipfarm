import { memo, useCallback, useMemo, useRef, type RefObject } from 'react';
import { Link } from '@tanstack/react-router';
import { chatDocumentReferences } from '@tulipfarm/conversations/rich-content';
import type { RowView } from '@tulipfarm/conversations/row-view';
import { Alert, AlertDescription, AlertTitle } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { Message, MessageBubble, MessageContent } from '@tulipfarm/sprout/message';
import { MessageActions, type MessageActionsStats } from '@tulipfarm/sprout/message-actions';
import { workspaceRoute } from '@/router';
import { lazyCard } from '@/components/lazy-card';
import { agentApi } from '@/features/agents/api';
import { SlackAction } from '@/features/agents/slack-action';
import { BrowserActivityCard, usedBrowser } from '@/features/browser/browser-card';
import { CodeSessionCard } from '@/features/code-sessions/CodeSessionCard';
import { McpCallReviewCard } from '@/features/workspace-mcp/call-review-card';
import { AppResultCard, appResults } from './app-results';
import { CompactionStatus, SentCompact } from './compaction';
import type { ConversationApi, ConversationMessage } from './conversation-api';
import { ConversationAttachment } from './conversation-attachments';
import { FallbackChip } from './fallback-chip';
import { ConversationFileReference, ConversationGoogleFileReference } from './file-mentions';
import { proposedTable, succeeded } from './live-tools';
import { recordChangesForTools } from './record-changes';
import { fallbackStarts } from './reply-failure-copy';
import { ReplyFooter, turnLabels } from './reply-footer';
import { replyStats } from './reply-stats';
import { RichMessage } from './rich-message';
import { SentSkill, SkillUse } from './skill-picker';
import { useSmoothText } from './smooth-text';
import { WorkflowCanvasButton } from './workflow-canvas';
import { workflowResults } from './workflow-results';

const LayoutReply = lazyCard(() => import('./layout-reply').then(module => module.LayoutReply));
const RecordChangesCard = lazyCard(() => import('./records-canvas').then(module => module.RecordChangesCard));
const RowViewCard = lazyCard(() => import('./records-canvas').then(module => module.RowViewCard));
export const GitHubChatResponse = lazyCard(
  () => import('./github-download').then(module => module.GitHubChatResponse),
  ({ children }) => <p className="whitespace-pre-wrap break-words">{children}</p>,
);
export const InteractionCard = lazyCard(() => import('./interaction-card').then(module => module.InteractionCard));
const AuthoringDraftCard = lazyCard(() => import('./authoring-draft-card').then(module => module.AuthoringDraftCard));
const WaitingRowDraft = lazyCard(() => import('./waiting-row-draft').then(module => module.WaitingRowDraft));
const AgentDraftLink = lazyCard(() => import('./agent-draft-canvas').then(module => module.AgentDraftLink));
const FollowUpCard = lazyCard(() => import('./follow-up-card').then(module => module.FollowUpCard));
const CalendarReadCard = lazyCard(() => import('./calendar-canvas').then(module => module.CalendarReadCard));
const ChatGoogleProposal = lazyCard(() => import('./calendar-canvas').then(module => module.ChatGoogleProposal));
const IntegrationCard = lazyCard(() => import('./integration-card').then(module => module.IntegrationCard));
const GitHubAccountCard = lazyCard(() => import('./github-account-card').then(module => module.GitHubAccountCard));
const GitHubInvestigationCard = lazyCard(() =>
  import('./github-investigation-card').then(module => module.GitHubInvestigationCard),
);
const TableProposalCard = lazyCard(() => import('./table-proposal-card').then(module => module.TableProposalCard));
const ApiCallReviewCard = lazyCard(() =>
  import('@/features/api-calls/review-card').then(module => module.ApiCallReviewCard),
);
const CodingRunReviewCard = lazyCard(() =>
  import('@/features/coding-runs/review-card').then(module => module.CodingRunReviewCard),
);
const ImageCards = lazyCard(() => import('./image-cards').then(module => module.ImageCards));

export function GooglePrivateOnly({
  disabled,
  draft,
  usePrivate,
  remove,
}: {
  disabled: boolean;
  draft: boolean;
  usePrivate: () => void;
  remove: () => void;
}) {
  return (
    <Alert>
      <AlertTitle>Google Drive files work only in personal chats</AlertTitle>
      <AlertDescription>
        Google controls who can open them, and other people in this project might not have access. Your draft is kept.
      </AlertDescription>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" disabled={disabled} onClick={usePrivate}>
          {draft ? 'Start a personal chat instead' : 'Move them to a new personal chat'}
        </Button>
        <Button size="sm" variant="outline" disabled={disabled} onClick={remove}>
          Remove Google Drive files
        </Button>
      </div>
    </Alert>
  );
}

export function answerOnly(message: ConversationMessage) {
  return (
    !message.turn &&
    message.tools.length === 0 &&
    message.calendarResults.length === 0 &&
    message.parts.length > 0 &&
    message.parts.every(part => part.kind === 'response')
  );
}

export type ModelFamilies = Parameters<typeof replyStats>[2];
export const noModelFamilies: never[] = [];
export type ControlTurn = (message: ConversationMessage, kind: 'retry' | 'cancel') => void;
export type FallbackControls = Pick<Parameters<typeof FallbackChip>[0], 'currentModel' | 'canSwitchTo' | 'switchModel'>;

const entryDetailsCache = new WeakMap<
  ConversationMessage[],
  {
    families: ModelFamilies;
    rowViews: RowView[][];
    stats: (MessageActionsStats | undefined)[];
    fallbacks: ReturnType<typeof fallbackStarts>;
  }
>();

export function entryDetails(messages: ConversationMessage[], families: ModelFamilies) {
  const cached = entryDetailsCache.get(messages);
  if (cached?.families === families) return cached;
  const details = {
    families,
    rowViews: messages.map(message => rowViewsForMessage(messages, message)),
    stats: messages.map((_, index) => replyStats(messages, index, families)),
    fallbacks: fallbackStarts(messages),
  };
  entryDetailsCache.set(messages, details);
  return details;
}

function rowViewsForMessage(messages: ConversationMessage[], message: ConversationMessage): RowView[] {
  const source =
    message.author === 'human'
      ? message
      : messages
          .slice(0, messages.indexOf(message) + 1)
          .filter(item => item.author === 'human' || item.tools.some(tool => tool.rowView))
          .at(-1);
  return source?.tools.flatMap(tool => (tool.status === 'completed' && tool.rowView ? [tool.rowView] : [])) ?? [];
}

export function AssistantText({
  workspaceId,
  chatId,
  text,
  rowViews = [],
  streaming = false,
}: {
  workspaceId: string;
  chatId: string;
  text: string;
  rowViews?: RowView[];
  streaming?: boolean;
}) {
  const shown = useSmoothText(text, streaming);
  return (
    <MessageBubble variant="muted">
      <GitHubChatResponse
        workspaceId={workspaceId}
        chatId={chatId}
        streaming={streaming}
        boundedTables={rowViews.length > 0}
      >
        {shown}
      </GitHubChatResponse>
    </MessageBubble>
  );
}

const EntryActions = memo(function EntryActions({
  text,
  author,
  createdAt,
  stats,
  entry,
}: {
  text: string;
  author: ConversationMessage['author'];
  createdAt: string;
  stats: MessageActionsStats | undefined;
  entry: RefObject<HTMLDivElement | null>;
}) {
  return (
    <MessageActions
      text={text}
      author={author}
      createdAt={createdAt}
      stats={stats}
      hover
      html={() => {
        const parts = entry.current?.querySelectorAll('[data-slot=message-bubble]:not(:has([data-layout]))');
        return parts?.length ? [...parts].map(part => part.innerHTML).join('') : undefined;
      }}
    />
  );
});

export function QueuedNote({ label, disabled, cancel }: { label: string; disabled?: boolean; cancel?: () => void }) {
  return (
    <div className="flex min-h-7 items-center gap-1 self-end text-xs text-muted-foreground">
      <p role="status">{label}</p>
      {cancel && (
        <Button size="sm" variant="ghost" aria-label="Cancel queued message" disabled={disabled} onClick={cancel}>
          Cancel
        </Button>
      )}
    </div>
  );
}

function layoutValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return value.toLocaleString();
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(layoutValue).join(', ');
  return JSON.stringify(value);
}

function SentLayoutValues({
  context,
  labels = {},
}: {
  context: Record<string, unknown>;
  labels?: Record<string, string> | undefined;
}) {
  const entries = Object.entries(context);
  if (!entries.length) return null;
  return (
    <dl className="space-y-1 text-xs text-muted-foreground">
      {entries.map(([key, value]) => (
        <div key={key} className="flex min-w-0 gap-3">
          <dt className="shrink-0 font-medium">{key.replace(/[_-]+/g, ' ')}</dt>
          <dd className="min-w-0 break-words">{labels[key] ?? layoutValue(value)}</dd>
        </div>
      ))}
    </dl>
  );
}

export const ConversationEntry = memo(function ConversationEntry({
  api,
  chatId,
  slug,
  message,
  latest,
  rowViews,
  disabled,
  retryHandoff,
  control,
  stats,
  modelName,
  fallbackTurn,
  fallbackControls,
  queueLabel,
  canceled,
}: {
  queueLabel?: string | undefined;
  canceled: boolean;
  fallbackTurn?: NonNullable<ConversationMessage['turn']> | undefined;
  fallbackControls?: FallbackControls | undefined;
  api: ConversationApi;
  chatId: string;
  slug: string;
  message: ConversationMessage;
  latest: boolean;
  rowViews: RowView[];
  disabled: boolean;
  retryHandoff: (compactionId: string) => void;
  control: ControlTurn;
  stats?: MessageActionsStats | undefined;
  modelName: (id: string) => string;
}) {
  const { workspace } = workspaceRoute.useRouteContext();
  const text = message.parts
    .flatMap(part => (part.kind === 'text' || part.kind === 'layout' ? [part.text] : []))
    .join('\n\n');
  const richPart = message.parts.find(part => part.kind === 'text' && part.content);
  const inlineReferences = new Set(
    richPart?.kind === 'text' && richPart.content
      ? chatDocumentReferences(richPart.content).map(reference => `${reference.source}:${reference.id}`)
      : [],
  );
  const googleParts = new Map(
    message.parts.flatMap(part => (part.kind === 'google-file' ? [[part.fileId, part] as const] : [])),
  );
  const skill = message.parts.find(part => part.kind === 'skill');
  const entry = useRef<HTMLDivElement>(null);
  const controlTurn = useCallback((kind: 'retry' | 'cancel') => control(message, kind), [control, message]);
  if (message.parts.every(part => part.kind === 'request' || part.kind === 'response')) return null;
  return (
    <div className="space-y-3">
      {fallbackTurn && fallbackControls && (
        <FallbackChip
          turn={fallbackTurn}
          answeredAt={message.createdAt}
          modelName={modelName}
          slug={slug}
          currentModel={fallbackControls.currentModel}
          canSwitchTo={fallbackControls.canSwitchTo}
          switchModel={fallbackControls.switchModel}
        />
      )}
      <Message align={message.author === 'human' ? 'end' : 'start'}>
        <MessageContent ref={entry}>
          {message.author === 'assistant' && <span className="sr-only">TulipFarm said</span>}
          {message.parts.map((part, index) => {
            switch (part.kind) {
              case 'request':
                return null;
              case 'approval':
              case 'approval-resolution':
                return <InteractionCard key={index} api={api} chatId={chatId} reference={part} />;
              case 'response':
                return null;
              case 'attachment':
                return (
                  <ConversationAttachment key={part.attachmentId} api={api} chatId={chatId} id={part.attachmentId} />
                );
              case 'file':
                return inlineReferences.has(`tulipfarm:${part.fileId}`) ? null : (
                  <ConversationFileReference
                    key={part.fileId}
                    workspaceId={workspace.id}
                    slug={slug}
                    fileId={part.fileId}
                  />
                );
              case 'google-file':
                return inlineReferences.has(`google:${part.fileId}`) ? null : (
                  <ConversationGoogleFileReference
                    key={`google:${part.fileId}`}
                    slug={slug}
                    fileId={part.fileId}
                    name={part.name}
                    mimeType={part.mimeType}
                  />
                );
              case 'skill':
                return <SentSkill key={index} skill={part} />;
              case 'skill-use':
                return <SkillUse key={index} skill={part} />;
              case 'compact':
                return <SentCompact key={index} prompt={part.prompt} compactionId={part.compactionId} />;
              case 'compaction':
                return (
                  <CompactionStatus
                    key={part.compactionId}
                    api={api}
                    chatId={chatId}
                    part={part}
                    disabled={disabled}
                    onRetryHandoff={retryHandoff}
                  />
                );
              case 'layout':
                return (
                  <LayoutReply
                    key={index}
                    chatId={chatId}
                    messageId={message.id}
                    latest={latest}
                    text={part.text}
                    value={part.layout}
                  />
                );
              case 'layout-action':
                return <SentLayoutValues key={index} context={part.action.context} labels={part.action.labels} />;
              case 'text':
                return message.followUp ? (
                  <MessageBubble key={index} variant="secondary">
                    <p className="whitespace-pre-wrap break-words">
                      <span aria-hidden>⏰ </span>
                      <span className="font-medium">Follow-up:</span> {message.followUp.instruction}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Scheduled {new Date(message.followUp.requestedAt).toLocaleString()}
                    </p>
                  </MessageBubble>
                ) : message.author === 'assistant' ? (
                  <AssistantText
                    key={index}
                    workspaceId={workspace.id}
                    chatId={chatId}
                    text={part.text}
                    rowViews={rowViews}
                  />
                ) : (
                  <MessageBubble key={index} variant="secondary">
                    <RichMessage
                      content={part.content}
                      text={part.text}
                      file={reference =>
                        reference.source === 'tulipfarm' ? (
                          <ConversationFileReference workspaceId={workspace.id} slug={slug} fileId={reference.id} />
                        ) : (
                          (() => {
                            const google = googleParts.get(reference.id);
                            return google ? (
                              <ConversationGoogleFileReference
                                slug={slug}
                                fileId={google.fileId}
                                name={google.name}
                                mimeType={google.mimeType}
                              />
                            ) : null;
                          })()
                        )
                      }
                    />
                  </MessageBubble>
                );
              case 'code-session':
                return (
                  <CodeSessionCard
                    key={`code-session-${part.sessionId}-${index}`}
                    workspaceId={workspace.id}
                    workspaceSlug={slug}
                    sessionId={part.sessionId}
                  />
                );
              default: {
                const exhaustive: never = part;
                return exhaustive;
              }
            }
          })}
          {message.turn?.mode === 'plan' && (
            <p className="text-xs text-muted-foreground">Plan only · no setup actions</p>
          )}
          {message.stoppedTurnId && <p className="text-xs text-muted-foreground">{turnLabels.cancelled}</p>}
          {queueLabel && <QueuedNote label={queueLabel} disabled={disabled} cancel={() => controlTurn('cancel')} />}
          {canceled && <QueuedNote label="Canceled" />}
          {text && !queueLabel && (
            <EntryActions
              text={text}
              author={message.author}
              createdAt={message.createdAt}
              stats={stats}
              entry={entry}
            />
          )}
          {message.turn && (
            <ReplyFooter
              turn={message.turn}
              tools={message.tools}
              skillName={skill?.name}
              disabled={disabled}
              control={controlTurn}
              workspaceSlug={slug}
            />
          )}
        </MessageContent>
      </Message>
    </div>
  );
});

export function ConversationTools({
  api,
  chatId,
  slug,
  changed,
  message,
  latest = false,
  githubLocked,
  pickGitHub,
  correct,
}: {
  api: ConversationApi;
  chatId: string;
  slug: string;
  changed: () => Promise<void>;
  message: ConversationMessage;
  latest?: boolean;
  githubLocked: boolean;
  pickGitHub: (login: string) => void;
  correct: () => void;
}) {
  const { workspace, user, membershipId } = workspaceRoute.useRouteContext();
  const slack = useMemo(() => agentApi(workspace.id), [workspace.id]);
  const recordChanges = useMemo(() => recordChangesForTools(message.id, message.tools), [message.id, message.tools]);
  return (
    <section aria-label={`Activity for message ${message.sequence}`} className="space-y-3">
      {message.tools
        .flatMap(tool => (tool.status === 'completed' && tool.rowView ? [tool.rowView] : []))
        .map(reference => (
          <RowViewCard key={reference.callId} reference={reference} />
        ))}
      {recordChanges.map(change => (
        <RecordChangesCard key={change.id} change={change} />
      ))}
      {message.calendarResults.map(result => (
        <CalendarReadCard key={result.callId} result={result} />
      ))}
      {workflowResults(message.tools).map(reference => (
        <WorkflowCanvasButton
          key={`${reference.workflowId}:${reference.revision}`}
          workspaceId={workspace.id}
          reference={{ kind: 'definition', workflowId: reference.workflowId, revision: reference.revision }}
          name={reference.label}
        />
      ))}
      {appResults(message.tools).map(reference => (
        <AppResultCard
          key={reference.appId}
          workspaceId={workspace.id}
          workspaceSlug={workspace.slug}
          reference={reference}
          latest={latest}
        />
      ))}
      {message.tools
        .filter(
          tool =>
            tool.status !== 'blocked' &&
            ['slack.message.send', 'slack.thread.reply', 'slack.reaction.add'].includes(tool.tool),
        )
        .map(tool => (
          <SlackAction key={tool.id} api={slack} id={tool.id} refresh={changed} running={tool.status === 'running'} />
        ))}
      {message.tools
        .filter(tool => tool.status === 'completed' && tool.followUpId)
        .map(tool => (
          <FollowUpCard
            key={tool.id}
            api={api}
            workspaceId={workspace.id}
            chatId={chatId}
            id={tool.followUpId!}
            messageId={message.id}
          />
        ))}
      {message.tools
        .filter(
          tool =>
            succeeded(tool) &&
            !tool.importId &&
            !tool.savedSkill &&
            !tool.memoryChange &&
            ([
              'agents.draft',
              'skills.draft',
              'workflows.draft',
              'workflows.archive',
              'workflows.restore',
              'workflows.retry',
              'workflows.start',
              'workflows.cancel',
              'agents.archive',
              'agents.restore',
              'skills.archive',
              'skills.restore',
              'projects.draft',
              'files.rename',
              'files.move',
              'files.trash',
              'files.restore',
              'files.share',
              'knowledge.add',
              'knowledge.update',
              'knowledge.remove',
              'memory.edit',
              'memory.forget',
            ].includes(tool.tool) ||
              tool.rowDraftId === tool.id),
        )
        .map(tool =>
          tool.tool === 'agents.draft' ? (
            <AgentDraftLink key={tool.id} api={api} workspaceId={workspace.id} chatId={chatId} id={tool.id} />
          ) : (
            <AuthoringDraftCard key={tool.id} api={api} chatId={chatId} id={tool.id} />
          ),
        )}
      {[
        ...new Map(
          message.tools
            .flatMap(tool => (tool.waitingRowDraft ? [tool.waitingRowDraft] : []))
            .map(draft => [draft.id, draft]),
        ).values(),
      ].map(draft => (
        <WaitingRowDraft key={`waiting:${draft.id}`} api={api} chatId={chatId} draft={draft} />
      ))}
      {message.tools
        .filter(tool => tool.status === 'completed' && tool.integration)
        .map(tool => (
          <IntegrationCard key={tool.id} workspaceId={workspace.id} slug={workspace.slug} card={tool.integration!} />
        ))}
      {message.tools.map(({ id, savedSkill }) =>
        savedSkill ? (
          <Link key={id} to="/$workspaceSlug/skills/$skillId" params={{ workspaceSlug: slug, skillId: savedSkill.id }}>
            {savedSkill.name}
          </Link>
        ) : null,
      )}
      {message.tools
        .filter(tool => tool.status === 'completed' && tool.importId)
        .map(tool => (
          <section key={tool.id} aria-label="Skill package review" className="space-y-2">
            <p className="text-sm">
              A skill package is ready for review. Open its status and review before you install it.
            </p>
            <Button
              variant="outline"
              nativeButton={false}
              render={
                <Link
                  to="/$workspaceSlug/skills/import/$importId"
                  params={{ workspaceSlug: slug, importId: tool.importId! }}
                />
              }
            >
              Review skill package
            </Button>
          </section>
        ))}
      {message.tools
        .filter(tool => tool.status === 'completed' && tool.tool === 'github.personal.account')
        .slice(-1)
        .map(tool => (
          <GitHubAccountCard
            key={tool.id}
            workspaceId={workspace.id}
            chatId={chatId}
            slug={slug}
            disabled={githubLocked}
            picked={pickGitHub}
          />
        ))}
      {message.tools
        .filter(tool => tool.status === 'completed' && tool.tool === 'github.investigation.account')
        .slice(-1)
        .map(tool => (
          <GitHubInvestigationCard
            key={tool.id}
            workspaceId={workspace.id}
            chatId={chatId}
            slug={slug}
            disabled={githubLocked}
            picked={pickGitHub}
          />
        ))}
      {message.tools
        .filter(tool => tool.tool === 'api.request' && tool.api?.review)
        .map(tool => (
          <ApiCallReviewCard key={`api:${tool.id}`} workspaceId={workspace.id} callId={tool.id} />
        ))}
      {message.tools
        .filter(tool => tool.tool === 'mcp.call' && tool.activityStatus === 'waiting')
        .map(tool => (
          <McpCallReviewCard key={`mcp:${tool.id}`} workspaceId={workspace.id} actionId={tool.id} onSettled={changed} />
        ))}
      {message.tools
        .filter(tool => tool.tool === 'coding.run' && tool.codingRun)
        .map(tool => (
          <CodingRunReviewCard
            key={`coding:${tool.id}`}
            workspaceId={workspace.id}
            runId={tool.id}
            onSettled={changed}
          />
        ))}
      {usedBrowser(message.tools) && <BrowserActivityCard workspaceId={workspace.id} chatId={chatId} />}
      {message.tools
        .filter(tool => tool.images?.length)
        .map(tool => (
          <ImageCards key={`images:${tool.id}`} workspaceId={workspace.id} slug={slug} images={tool.images!} />
        ))}
      {message.tools.some(tool => tool.status === 'completed' && (tool.fileId || tool.fileIds?.length)) && (
        <section aria-label="Files created in this reply" className="flex flex-col gap-2">
          {[
            ...new Set(
              message.tools.flatMap(tool =>
                tool.status === 'completed' ? [...(tool.fileId ? [tool.fileId] : []), ...(tool.fileIds ?? [])] : [],
              ),
            ),
          ].map(fileId => (
            <ConversationFileReference key={fileId} workspaceId={workspace.id} slug={slug} fileId={fileId} created />
          ))}
        </section>
      )}
      {[...new Set(message.tools.flatMap(tool => (tool.googleProposalId ? [tool.googleProposalId] : [])))].map(
        proposalId => (
          <ChatGoogleProposal key={proposalId} workspaceId={workspace.id} proposalId={proposalId} />
        ),
      )}
      {message.tools.filter(proposedTable).map(tool => (
        <TableProposalCard
          key={tool.id}
          workspaceId={workspace.id}
          chatId={chatId}
          id={tool.id}
          userId={user.id}
          membershipId={membershipId}
          order={message.sequence}
          correct={correct}
        />
      ))}
    </section>
  );
}
