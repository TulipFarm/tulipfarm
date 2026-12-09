import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpIcon } from '@tulipfarm/icons';
import {
  fallbackHelloTurn,
  helloHelperTurnSchema,
  onboardingHelperAgent,
  type HelloHelperTurn,
} from '@tulipfarm/agents/onboarding-helper';
import { chatDocumentText } from '@tulipfarm/conversations/rich-content';
import { BrandIcon, type Brand } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import { InputGroup, InputGroupButton } from '@tulipfarm/sprout/input-group';
import { Message, MessageBubble, MessageContent } from '@tulipfarm/sprout/message';
import { MessageResponse } from '@tulipfarm/sprout/message-response';
import { RichTextEditor, type RichTextEditorHandle } from '@tulipfarm/sprout/rich-text-editor';
import { ToolActivity } from '@tulipfarm/sprout/tool-activity';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@tulipfarm/sprout/tooltip';
import { apiOrigin } from '@/lib/auth';
import { cachedVisitor, clearCachedVisitor, guideVisitor } from '@/features/auth/guide-visitor';
import { AuthVerification } from '@/features/auth/verification';
import { editorDocument, parseChatDraft, type ChatDraft } from '@/features/chat/editor-document';
import { emptyChatDocument } from '@/features/chat/editor-extensions';
import { PendingQuestionsProvider, QuestionDock } from '@/features/chat/pending-question';
import '@/features/chat/conversation.css';
import { HelloBlueprintCard } from '@/features/hello/hello-blueprint-card';
import { HelloKnowledgeCard } from '@/features/hello/hello-knowledge-card';
import { HelloLearningCard, type HelloLearningStatus } from '@/features/hello/hello-learning-card';
import {
  fetchKnowledgePreview,
  HelloAccountCard,
  HelloBusinessCard,
  type HelloBusinessCardHandle,
  type MatchedBusiness,
} from '@/features/hello/hello-signup-card';
import {
  clearHelloChat,
  emptyHelloChat,
  initialHelloChat,
  persistHelloForSignup,
  readHelloChat,
  saveHelloChat,
  type HelloChatState,
  type HelloKnowledgePreview,
} from '@/features/hello/hello-storage';

async function takeHelloTurn(visitor: string, body: object) {
  const response = await fetch(`${apiOrigin}/v1/public/guide/hello`, {
    method: 'POST',
    credentials: 'omit',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${visitor}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(50_000),
  });
  if (!response.ok) throw new Error(`hello-guide-${response.status}`);
  return helloHelperTurnSchema.parse(await response.json());
}

const starterPrompts: readonly { id: string; label: string; brand: Brand; prompt: string }[] = [
  {
    id: 'manage-calendar',
    label: 'Manage my calendar',
    brand: 'google-calendar',
    prompt: 'Manage my calendar and prep me for upcoming meetings using Gmail and Google Calendar',
  },
  {
    id: 'draft-replies',
    label: 'Draft replies',
    brand: 'gmail',
    prompt: 'Draft customer replies in Gmail using our company info and docs',
  },
  {
    id: 'track-invoices',
    label: 'Track invoices',
    brand: 'google-sheets',
    prompt: 'Track invoices from Gmail in Google Sheets for my approval',
  },
  {
    id: 'triage-bugs',
    label: 'Triage bugs',
    brand: 'jira',
    prompt: 'Triage Jira bugs with GitHub context and post updates in Slack',
  },
];

function AgentMessage({ children }: { children: string }) {
  return (
    <Message align="start">
      <MessageContent>
        <span className="sr-only">{onboardingHelperAgent.name} said</span>
        <MessageBubble variant="ghost">
          <MessageResponse>{children}</MessageResponse>
        </MessageBubble>
      </MessageContent>
    </Message>
  );
}

function UserMessage({ children }: { children: string }) {
  return (
    <Message align="end">
      <MessageContent>
        <MessageBubble variant="secondary">
          <p className="whitespace-pre-wrap wrap-anywhere">{children}</p>
        </MessageBubble>
      </MessageContent>
    </Message>
  );
}

const skippedWebsiteMessage =
  'No problem — keep asking questions or testing ideas here, and whenever you’re ready to connect your tools, just say the word.';
const connectAccountMessage = 'Ready when you are — create your account to save this and connect your tools.';

const emptyDraft = (): ChatDraft => ({ version: 1, doc: structuredClone(emptyChatDocument) });

export function HelloChat({
  resetKey,
  initialPrompt,
  queuedPrompt,
  onQueuedPromptHandled,
  onHasMessagesChange,
}: {
  resetKey: number;
  initialPrompt: string | null;
  queuedPrompt: string | null;
  onQueuedPromptHandled: () => void;
  onHasMessagesChange: (hasMessages: boolean) => void;
}) {
  const [chat, setChat] = useState<HelloChatState>(() => {
    if (initialPrompt) {
      clearHelloChat();
      return emptyHelloChat();
    }
    return resetKey === 0 ? readHelloChat() : initialHelloChat();
  });
  const [draft, setDraft] = useState<ChatDraft>(emptyDraft);
  const [thinking, setThinking] = useState(false);
  const [visitorReady, setVisitorReady] = useState(() => Boolean(cachedVisitor()));
  const sendingRef = useRef(false);
  const bootSentRef = useRef(false);
  const challengeRef = useRef<string | null>(null);
  const challengeWaiters = useRef<((token: string | null) => void)[]>([]);
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<RichTextEditorHandle>(null);
  const editorValue = useMemo(() => editorDocument(draft.doc), [draft.doc]);
  const parsedDraft = parseChatDraft(draft);
  const draftText = parsedDraft.success ? chatDocumentText(parsedDraft.data) : '';
  const canSend = draftText.trim().length > 0;
  const hasUserMessages = chat.messages.some(message => message.role === 'user');

  useEffect(() => {
    onHasMessagesChange(hasUserMessages);
  }, [hasUserMessages, onHasMessagesChange]);

  useEffect(() => {
    saveHelloChat(chat);
  }, [chat]);

  useEffect(() => {
    if (!hasUserMessages && !thinking) return;
    if (document.activeElement?.closest('[data-slot="question-dock"]')) return;
    end.current?.scrollIntoView?.({ block: 'end', behavior: 'smooth' });
  }, [chat.messages.length, chat.showSignup, hasUserMessages, thinking]);

  const onToken = useCallback((token: string | null) => {
    challengeRef.current = token;
    if (token !== null && challengeWaiters.current.length > 0) {
      const waiters = challengeWaiters.current.splice(0);
      for (const resolve of waiters) resolve(token);
    }
  }, []);

  const waitForChallenge = useCallback(() => {
    if (cachedVisitor() || challengeRef.current !== null) return Promise.resolve(challengeRef.current);
    return new Promise<string | null>(resolve => {
      const finish = (token: string | null) => {
        clearTimeout(timer);
        resolve(token);
      };
      const timer = window.setTimeout(() => {
        const index = challengeWaiters.current.indexOf(finish);
        if (index >= 0) challengeWaiters.current.splice(index, 1);
        resolve(challengeRef.current);
      }, 6000);
      challengeWaiters.current.push(finish);
    });
  }, []);

  const requestReply = useCallback(
    async (message: string) => {
      sendingRef.current = true;
      setThinking(true);
      const request = {
        message,
        profile: chat.profile,
        ...(chat.conversation && { conversation: chat.conversation }),
      };
      let turn: HelloHelperTurn;
      try {
        const token = await waitForChallenge();
        const visitor = await guideVisitor(token);
        setVisitorReady(true);
        turn = await takeHelloTurn(visitor, request);
      } catch (error) {
        if (error instanceof Error && error.message === 'hello-guide-401') {
          clearCachedVisitor();
          challengeRef.current = null;
          setVisitorReady(false);
        }
        turn = fallbackHelloTurn({ message, profile: chat.profile });
      } finally {
        sendingRef.current = false;
      }
      setChat(state => {
        const directConnect = turn.showSignup || turn.blueprint?.mode === 'connect';
        const hasKnowledge = Boolean(state.profile.website || state.profile.site);
        const promptBusiness = !directConnect && Boolean(turn.blueprint) && !hasKnowledge;
        const mergedProfile = {
          ...turn.profile,
          ...(state.profile.website && !turn.profile.website ? { website: state.profile.website } : {}),
          ...(state.profile.site && !turn.profile.site ? { site: state.profile.site } : {}),
        };
        const next: HelloChatState = {
          messages: [
            ...state.messages,
            {
              role: 'assistant',
              text: turn.reply,
              blueprint: directConnect ? null : turn.blueprint,
              ...(promptBusiness ? { businessPrompt: true } : {}),
              ...(directConnect ? { accountPrompt: true } : {}),
            },
          ],
          suggestions: [],
          showSignup: state.showSignup || directConnect,
          ...(state.companyName ? { companyName: state.companyName } : {}),
          profile: mergedProfile,
          ...((turn.conversation ?? state.conversation) && { conversation: turn.conversation ?? state.conversation }),
        };
        if (next.showSignup || turn.blueprint) persistHelloForSignup(next);
        return next;
      });
      setThinking(false);
    },
    [chat.conversation, chat.profile, waitForChallenge],
  );

  const [learning, setLearning] = useState<HelloLearningStatus | null>(null);
  const learningBusinessRef = useRef<MatchedBusiness | null>(null);
  const learningRunRef = useRef(0);
  const briefRef = useRef<HTMLDivElement>(null);

  const resolveVisitor = useCallback(async () => {
    const existing = cachedVisitor();
    if (existing) {
      setVisitorReady(true);
      return existing;
    }
    try {
      const token = await waitForChallenge();
      const visitor = await guideVisitor(token);
      setVisitorReady(true);
      return visitor;
    } catch {
      return null;
    }
  }, [waitForChallenge]);

  const handleKnowledgeReady = useCallback((knowledge: HelloKnowledgePreview) => {
    setChat(state => {
      const nextProfile = {
        ...state.profile,
        website: knowledge.website.slice(0, 200),
        site: knowledge.indexedContext.slice(0, 600),
        about: state.profile.about ?? knowledge.summary.slice(0, 300),
      };
      const cleanedMessages = state.messages.map(message =>
        message.businessPrompt ? { ...message, businessPrompt: false } : message,
      );
      const next: HelloChatState = {
        ...state,
        companyName: knowledge.companyName,
        ...(knowledge.favicon ? { companyFavicon: knowledge.favicon } : {}),
        profile: nextProfile,
        messages: [
          ...cleanedMessages,
          {
            role: 'assistant',
            text: knowledge.nextQuestion,
            knowledge,
          },
        ],
      };
      persistHelloForSignup(next);
      return next;
    });
  }, []);

  const firstUserTask = chat.messages.find(message => message.role === 'user')?.text ?? '';

  const startBackgroundLearning = useCallback(
    (business: MatchedBusiness) => {
      const runId = ++learningRunRef.current;
      learningBusinessRef.current = business;
      setLearning({
        kind: 'running',
        companyName: business.name,
        website: business.website,
        domain: business.domain,
        ...(business.favicon ? { favicon: business.favicon } : {}),
      });
      void (async () => {
        try {
          const preview = await fetchKnowledgePreview(
            { name: business.name, website: business.website, task: firstUserTask },
            resolveVisitor,
          );
          if (learningRunRef.current !== runId) return;
          if (preview) {
            const enriched: HelloKnowledgePreview = {
              ...preview,
              ...(preview.favicon || business.favicon ? { favicon: preview.favicon ?? business.favicon } : {}),
            };
            handleKnowledgeReady(enriched);
            setLearning({
              kind: 'ready',
              companyName: enriched.companyName,
              website: enriched.website,
              domain: enriched.domain,
              ...(enriched.favicon ? { favicon: enriched.favicon } : {}),
              pageCount: enriched.pages.length,
            });
            return;
          }
          setLearning({
            kind: 'error',
            companyName: business.name,
            website: business.website,
            domain: business.domain,
            ...(business.favicon ? { favicon: business.favicon } : {}),
          });
        } catch {
          if (learningRunRef.current !== runId) return;
          setLearning({
            kind: 'error',
            companyName: business.name,
            website: business.website,
            domain: business.domain,
            ...(business.favicon ? { favicon: business.favicon } : {}),
          });
        }
      })();
    },
    [firstUserTask, handleKnowledgeReady, resolveVisitor],
  );

  const handleConfirmBusiness = useCallback(
    (business: MatchedBusiness) => {
      setChat(state => {
        const nextProfile = {
          ...state.profile,
          website: business.website.slice(0, 200),
          about: state.profile.about ?? (business.summary ? business.summary.slice(0, 300) : null),
        };
        const alreadyOpen = state.messages.some(message => Boolean(message.accountPrompt || message.signupPrompt));
        const lastAssistant = state.messages.map(message => message.role === 'assistant').lastIndexOf(true);
        const updatedMessages = state.messages.map((message, index) => ({
          ...message,
          ...(message.businessPrompt ? { businessPrompt: false } : {}),
          ...(!alreadyOpen && index === lastAssistant ? { accountPrompt: true } : {}),
        }));
        const next: HelloChatState = {
          ...state,
          showSignup: true,
          companyName: business.name,
          ...(business.favicon ? { companyFavicon: business.favicon } : {}),
          profile: nextProfile,
          messages: updatedMessages,
        };
        persistHelloForSignup(next);
        return next;
      });
      startBackgroundLearning(business);
    },
    [startBackgroundLearning],
  );

  const handleRetryLearning = useCallback(() => {
    if (learningBusinessRef.current) startBackgroundLearning(learningBusinessRef.current);
  }, [startBackgroundLearning]);

  const handleDismissLearning = useCallback(() => {
    learningRunRef.current += 1;
    setLearning(null);
  }, []);

  const handleViewBrief = useCallback(() => {
    briefRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, []);

  const handleSkipBusiness = useCallback(() => {
    setChat(state => ({
      ...state,
      messages: [
        ...state.messages.map(message => (message.businessPrompt ? { ...message, businessPrompt: false } : message)),
        { role: 'assistant', text: skippedWebsiteMessage },
      ],
    }));
  }, []);

  const [accountFocusNonce, setAccountFocusNonce] = useState(0);
  const businessCardRef = useRef<HelloBusinessCardHandle>(null);

  const handleOpenAccount = useCallback((workspaceName?: string) => {
    setAccountFocusNonce(count => count + 1);
    setChat(state => {
      const cleanedMessages = state.messages.map(message =>
        message.businessPrompt ? { ...message, businessPrompt: false } : message,
      );
      const alreadyOpen = cleanedMessages.some(message => Boolean(message.accountPrompt || message.signupPrompt));
      const next: HelloChatState = {
        ...state,
        showSignup: true,
        ...(workspaceName ? { companyName: workspaceName } : {}),
        messages: alreadyOpen
          ? cleanedMessages
          : [
              ...cleanedMessages,
              {
                role: 'assistant',
                text: connectAccountMessage,
                accountPrompt: true,
              },
            ],
      };
      persistHelloForSignup(next);
      return next;
    });
  }, []);

  const send = useCallback(
    async (text: string) => {
      const message = text.trim();
      if (!message || thinking || sendingRef.current) return;
      if (businessCardRef.current?.tryHandleChatSubmit(message)) {
        setDraft(emptyDraft());
        return;
      }
      setDraft(emptyDraft());
      setChat(state => ({
        ...state,
        suggestions: [],
        messages: [...state.messages, { role: 'user', text: message }],
      }));
      await requestReply(message);
    },
    [requestReply, thinking],
  );

  useEffect(() => {
    if (bootSentRef.current) return;
    bootSentRef.current = true;
    if (initialPrompt) {
      void send(initialPrompt);
      return;
    }
    const last = chat.messages.at(-1);
    if (last?.role === 'user') {
      void requestReply(last.text);
    }
  }, [chat.messages, initialPrompt, requestReply, send]);

  useEffect(() => {
    if (!queuedPrompt || thinking) return;
    onQueuedPromptHandled();
    void send(queuedPrompt);
  }, [queuedPrompt, thinking, onQueuedPromptHandled, send]);

  const isEmpty = !hasUserMessages && !thinking && !initialPrompt;
  const lastBlueprint = chat.messages.map(message => Boolean(message.blueprint)).lastIndexOf(true);
  const lastBusinessPrompt = chat.messages.map(message => Boolean(message.businessPrompt)).lastIndexOf(true);
  const lastAccountPrompt = chat.messages
    .map(message => Boolean(message.accountPrompt || message.signupPrompt))
    .lastIndexOf(true);
  const lastKnowledge = chat.messages.map(message => Boolean(message.knowledge)).lastIndexOf(true);
  const primaryTool =
    lastBlueprint >= 0 ? (chat.messages[lastBlueprint]?.blueprint?.connections[0]?.app ?? null) : null;

  const composer = (
    <TooltipProvider>
      <form
        aria-label="Message composer"
        onSubmit={event => {
          event.preventDefault();
          void send(draftText);
        }}
      >
        <InputGroup variant="composer">
          <div className="flex w-full items-start">
            <div className="min-w-0 flex-1">
              <RichTextEditor
                size="md"
                minRows={isEmpty ? 2 : 1}
                ref={input}
                placeholder={
                  lastBusinessPrompt >= 0
                    ? 'Enter your website or business name, or ask a follow-up…'
                    : hasUserMessages
                      ? 'Ask a follow-up…'
                      : 'Assign a task or ask anything'
                }
                value={editorValue}
                onChange={doc => setDraft({ version: 1, doc })}
                onSend={() => void send(draftText)}
                toolbarAddon={
                  <div className="flex min-h-7 min-w-0 flex-1 items-center justify-end gap-2">
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <InputGroupButton
                              type="submit"
                              size="icon"
                              variant={canSend ? 'default' : 'secondary'}
                              aria-label="Send message"
                              aria-busy={thinking}
                              disabled={thinking || !canSend}
                            />
                          }
                        >
                          <ArrowUpIcon size="md" aria-hidden="true" />
                        </TooltipTrigger>
                        <TooltipContent>Send · Enter</TooltipContent>
                      </Tooltip>
                    </div>
                  </div>
                }
              />
            </div>
          </div>
        </InputGroup>
      </form>
    </TooltipProvider>
  );

  if (isEmpty) {
    return (
      <section
        aria-label="Onboarding chat"
        className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 pb-16 sm:px-6"
      >
        <div className="mx-auto flex w-full max-w-2xl flex-col items-center">
          <h1 className="mb-7 text-center text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
            What can I do for you?
          </h1>
          <div className="w-full">{composer}</div>
          <div
            className="mt-4 flex flex-wrap items-center justify-center gap-2"
            role="group"
            aria-label="Suggested tasks"
          >
            {starterPrompts.map(item => (
              <Button
                key={item.id}
                type="button"
                variant="outline"
                size="md"
                shape="pill"
                disabled={thinking}
                onClick={() => void send(item.prompt)}
              >
                <BrandIcon brand={item.brand} size="inline" />
                {item.label}
              </Button>
            ))}
          </div>
          <div className="mt-6 w-full empty:hidden">
            {!visitorReady && <AuthVerification action="public_guide" onToken={onToken} />}
          </div>
        </div>
      </section>
    );
  }

  return (
    <PendingQuestionsProvider>
      <section aria-label="Onboarding chat" className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {learning && (
          <HelloLearningCard
            status={learning}
            onViewBrief={handleViewBrief}
            onRetry={handleRetryLearning}
            onDismiss={handleDismissLearning}
          />
        )}
        <div
          role="region"
          aria-label="Conversation"
          tabIndex={0}
          className="conversation-timeline min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 sm:px-6"
        >
          <div className="mx-auto flex min-h-full w-full max-w-2xl flex-col space-y-6 py-8 sm:py-10">
            <h1 className="sr-only">What can I do for you?</h1>
            <ol aria-label="Messages" aria-live="polite" className="space-y-6">
              {chat.messages.map((message, index) => (
                <li key={index} className="space-y-3">
                  {message.role === 'assistant' && message.knowledge ? (
                    <div ref={index === lastKnowledge ? briefRef : undefined}>
                      <HelloKnowledgeCard
                        knowledge={message.knowledge}
                        primaryTool={primaryTool}
                        accountOpen={lastAccountPrompt >= 0}
                        onConnect={() => handleOpenAccount(message.knowledge?.companyName)}
                      />
                    </div>
                  ) : message.role === 'assistant' ? (
                    <AgentMessage>{message.text}</AgentMessage>
                  ) : (
                    <UserMessage>{message.text}</UserMessage>
                  )}
                  {message.role === 'assistant' && message.blueprint && (
                    <HelloBlueprintCard blueprint={message.blueprint} superseded={index !== lastBlueprint} />
                  )}
                  {message.role === 'assistant' && index === lastBusinessPrompt && (
                    <HelloBusinessCard
                      ref={businessCardRef}
                      getVisitor={resolveVisitor}
                      onConfirmBusiness={handleConfirmBusiness}
                      onSkip={handleSkipBusiness}
                      onOpenAccount={handleOpenAccount}
                    />
                  )}
                  {message.role === 'assistant' && index === lastAccountPrompt && (
                    <HelloAccountCard
                      chat={chat}
                      initialWorkspaceName={chat.companyName}
                      focusNonce={accountFocusNonce}
                    />
                  )}
                </li>
              ))}
              {thinking && (
                <li aria-busy="true">
                  <ToolActivity variant="transcript" items={[]} active activityLabel="Thinking" />
                </li>
              )}
            </ol>
            <div ref={end} />
          </div>
        </div>

        <footer className="shrink-0 px-4 pt-2 pb-3 sm:px-6">
          <div className="mx-auto w-full max-w-2xl space-y-2">
            <QuestionDock onReturnFocus={() => input.current?.focus()} />
            {composer}
            <p className="hidden text-center text-xs text-muted-foreground sm:block">
              TulipFarm can make mistakes. Check important details.
            </p>
            <div className="w-full empty:hidden">
              {!visitorReady && <AuthVerification action="public_guide" onToken={onToken} />}
            </div>
          </div>
        </footer>
      </section>
    </PendingQuestionsProvider>
  );
}
