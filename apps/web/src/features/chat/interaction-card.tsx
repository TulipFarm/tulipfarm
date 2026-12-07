import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, HelpCircleIcon } from '@tulipfarm/icons';
import { useQuestionDockEntry } from './pending-question';
import { useQuestionAutoFocus, useQuestionKeyboardShortcuts } from './question-dock-keyboard';
import { useResultAttention } from './canvas-state';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { ChoiceList } from '@tulipfarm/sprout/choice-list';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@tulipfarm/sprout/combobox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@tulipfarm/sprout/collapsible';
import { ChatConfirmation, type ConfirmationState } from '@tulipfarm/sprout/chat-confirmation';
import { Kbd } from '@tulipfarm/sprout/kbd';
import { Label } from '@tulipfarm/sprout/label';
import { Form, FormFooter } from '@tulipfarm/sprout/form';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { UnsavedChanges } from '@/features/tables/feedback';
import { SecretRequestCard } from '@/features/secrets/request-card';
import { textError, type ConversationApi } from './conversation-api';
import { useConversationCommand } from './conversation-state';
import { useConversationInteraction, useConversationChanges } from './queries';
import {
  approvalDetails,
  effectSchema,
  interactionPending,
  isQuestion,
  type QuestionRequest,
  type InteractionCommand,
  type InteractionReference,
} from './interaction-contracts';
import './conversation.css';

export function InteractionCard({
  api,
  chatId,
  reference,
}: {
  api: ConversationApi;
  chatId: string;
  reference: InteractionReference;
}) {
  const requestId = reference.kind === 'request' ? reference.requestId : reference.approvalId;
  const kind = reference.kind === 'request' ? 'request' : 'approval';
  const changes = useConversationChanges();
  const [reviewed, setReviewed] = useState(false);
  const write = useConversationCommand(api, () => {});
  const writeDenied = write.state.kind === 'rejected' && [401, 403, 404].includes(write.state.status);
  const read = useConversationInteraction(api, chatId, reference, !writeDenied);
  const region = useRef<HTMLDivElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const submittedHere = useRef(false);
  const interaction = read.state.kind === 'ready' ? read.state.data : null;
  const pending = interaction !== null && interactionPending(interaction);
  const secrets = interaction?.kind === 'information' && !isQuestion(interaction.request);
  const dockable = kind === 'request' && pending && !writeDenied && interaction?.kind === 'information';
  const dock = useQuestionDockEntry(dockable, dockable ? { id: requestId, prompt: interaction.request.prompt } : null);
  useEffect(() => {
    if (dock || kind !== 'request' || !pending || secrets) return;
    const frame = requestAnimationFrame(() => region.current?.scrollIntoView({ block: 'nearest' }));
    return () => cancelAnimationFrame(frame);
  }, [dock, kind, pending, secrets]);
  useResultAttention(
    `interaction:${kind}:${requestId}`,
    pending,
    kind === 'request' ? 'Your answer is needed' : 'An action needs your review',
  );
  const wasPending = useRef(false);
  useEffect(() => {
    if (writeDenied || read.state.kind === 'unavailable') return;
    if (!pending && submittedHere.current && read.state.kind === 'ready') {
      result.current?.focus();
      submittedHere.current = false;
    }
    if (wasPending.current && !pending && read.state.kind === 'ready') void changes.interaction(chatId);
    wasPending.current = pending;
  }, [pending, read.state.kind, changes, chatId, writeDenied]);
  const unavailable = read.state.kind === 'unavailable' || writeDenied;
  const refresh = async () => {
    await read.refresh();
    setReviewed(true);
  };
  const busy = read.state.kind === 'loading' || (read.state.kind === 'ready' && read.state.refreshing);
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;
  const rejected = write.state.kind === 'rejected';
  useEffect(() => {
    if (rejected) void latestRefresh.current();
  }, [rejected]);
  const locked = write.locked || write.state.kind === 'accepted' || read.state.kind !== 'ready' || !!read.state.error;
  const blockedReason =
    read.state.kind === 'ready' && read.state.error
      ? 'Try again below to enable your answer.'
      : write.state.kind === 'uncertain'
        ? 'Retry your saved response below to confirm the outcome.'
        : write.state.kind === 'accepted'
          ? 'Your response is saved. Waiting for the updated request.'
          : 'Checking the request, then you can review your retained answer.';
  const submit = (command: InteractionCommand) => {
    if (locked || !pending) return;
    submittedHere.current = region.current?.contains(document.activeElement) ?? false;
    setReviewed(false);
    void write.submit(command);
  };
  if (unavailable)
    return (
      <StatePanel
        kind="unavailable"
        title="Request unavailable"
        description="This request is missing or your current access does not allow it. Its details have been cleared."
      />
    );
  const stalled = pending && read.state.kind === 'ready' && !!read.state.error;
  const metadata = read.state.kind === 'ready' && ((kind === 'approval' && pending) || stalled) && (
    <div
      data-slot="request-status"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 text-xs text-muted-foreground"
    >
      {kind === 'approval' && pending && interaction && (
        <div className="min-w-0">
          <Collapsible>
            <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>Details</CollapsibleTrigger>
            <CollapsibleContent>
              <p className="max-w-sm py-1">
                Request revision {interaction.request.revision}. Expires{' '}
                {new Date(interaction.request.expiresAt).toLocaleString()}.
              </p>
              <p className="max-w-sm py-1">
                Only this card records your approval. Your current permission is checked when you decide.
              </p>
            </CollapsibleContent>
          </Collapsible>
        </div>
      )}
      {stalled && (
        <>
          <span role="status" className="min-w-0 flex-1">
            Could not check this request
          </span>
          <Button
            size="sm"
            variant="link"
            aria-busy={busy}
            disabled={busy || write.state.kind === 'sending'}
            onClick={() => void refresh()}
          >
            Try again
          </Button>
        </>
      )}
    </div>
  );
  const content = (
    <div
      ref={region}
      aria-label={kind === 'request' ? 'Information request' : 'Table approval'}
      className={kind === 'request' && pending ? 'space-y-1' : 'space-y-3'}
    >
      <UnsavedChanges dirty={pending && (write.state.kind === 'sending' || write.state.kind === 'uncertain')} />
      {read.state.kind === 'loading' && (
        <div role="status" aria-label="Loading request" className="space-y-3">
          <Skeleton />
          <Skeleton />
          <span className="sr-only">Loading request…</span>
        </div>
      )}
      {read.state.kind === 'error' && (
        <StatePanel
          kind="error"
          title="Could not load request"
          description="The current request state is unknown. Check your connection and retry."
        >
          <Button variant="outline" onClick={() => void refresh()}>
            Retry loading request
          </Button>
        </StatePanel>
      )}
      {interaction && (
        <>
          <div ref={result} tabIndex={-1}>
            {interaction.kind === 'information' ? (
              isQuestion(interaction.request) ? (
                <InformationCard
                  request={interaction.request}
                  locked={locked}
                  blockedReason={blockedReason}
                  sending={write.state.kind === 'sending'}
                  dock={
                    dock
                      ? {
                          index: dock.index,
                          count: dock.count,
                          collapsed: dock.collapsed,
                          focusRequest: dock.focusRequest,
                          step: dock.step,
                          collapse: dock.collapse,
                        }
                      : undefined
                  }
                  submit={answer =>
                    submit({
                      kind: 'answer',
                      chatId,
                      requestId,
                      commandId: crypto.randomUUID(),
                      responseId: crypto.randomUUID(),
                      expectedRevision: interaction.request.revision,
                      answer,
                    })
                  }
                  cancel={() =>
                    submit({
                      kind: 'cancel-request',
                      chatId,
                      requestId,
                      commandId: crypto.randomUUID(),
                      expectedRevision: interaction.request.revision,
                    })
                  }
                />
              ) : (
                <SecretRequestCard
                  request={interaction.request}
                  dock={
                    dock
                      ? {
                          index: dock.index,
                          count: dock.count,
                          collapsed: dock.collapsed,
                          focusRequest: dock.focusRequest,
                          step: dock.step,
                          collapse: dock.collapse,
                        }
                      : undefined
                  }
                  onSettled={async () => {
                    await read.refresh();
                  }}
                />
              )
            ) : (
              <ChatConfirmation
                title={interaction.request.prompt}
                description="Review these changes before approving."
                details={approvalDetails(interaction.request)}
                disabled={locked || !effectSchema.safeParse(interaction.request.action.effect).success}
                state={confirmationState(interaction.request.resolution?.status, write.state)}
                onDecision={decision =>
                  submit({
                    kind: 'decide',
                    chatId,
                    requestId,
                    commandId: crypto.randomUUID(),
                    expectedRevision: interaction.request.revision,
                    decision,
                  })
                }
              />
            )}
          </div>
          {read.state.kind === 'ready' && read.state.error && (
            <Alert variant="destructive">
              <AlertDescription>
                Could not refresh this request. Your input is retained. Try again before submitting.
              </AlertDescription>
            </Alert>
          )}
        </>
      )}
      {write.state.kind === 'sending' && (
        <p role="status" className="sr-only">
          Saving your response…
        </p>
      )}
      {write.state.kind === 'accepted' && pending && (
        <p role="status" className="text-xs text-muted-foreground">
          Response saved. Updating…
        </p>
      )}
      {pending && (write.state.kind === 'uncertain' || write.state.kind === 'rejected') && (
        <div className="space-y-2">
          <Alert variant="destructive">
            <AlertDescription>
              {write.state.kind === 'uncertain'
                ? 'We could not confirm the outcome. Your exact response is retained in this tab. Retry it without creating another decision.'
                : write.state.message}
            </AlertDescription>
          </Alert>
          {write.state.kind === 'uncertain' ? (
            <Button
              variant="outline"
              onClick={() => {
                if (write.state.kind === 'uncertain') void write.submit(write.state.command);
              }}
            >
              Retry same response
            </Button>
          ) : (
            reviewed &&
            read.state.kind === 'ready' &&
            !read.state.error &&
            !read.state.refreshing && (
              <Button
                variant="outline"
                onClick={() => {
                  setReviewed(false);
                  write.reset();
                }}
              >
                Review retained response
              </Button>
            )
          )}
        </div>
      )}
      {metadata}
    </div>
  );

  if (dock && dock.target) return dock.active ? createPortal(content, dock.target) : null;
  return content;
}

function confirmationState(
  status: 'approved' | 'rejected' | 'cancelled' | 'expired' | undefined,
  write: ReturnType<typeof useConversationCommand>['state'],
): ConfirmationState {
  if (status) return { kind: status };
  if (write.kind === 'sending' && write.command.kind === 'decide' && write.command.decision !== 'cancel')
    return { kind: 'submitting', decision: write.command.decision };
  return { kind: 'pending' };
}

type QuestionDockProps = {
  index: number;
  count: number;
  collapsed: boolean;
  focusRequest: number;
  step: (delta: -1 | 1) => void;
  collapse: () => void;
};

function InformationCard({
  request,
  locked,
  blockedReason,
  sending,
  dock,
  submit,
  cancel,
}: {
  request: QuestionRequest;
  locked: boolean;
  blockedReason: string;
  sending: boolean;
  dock?: QuestionDockProps | undefined;
  submit: (answer: Extract<InteractionCommand, { kind: 'answer' }>['answer']) => void;
  cancel: () => void;
}) {
  const id = useId();
  const panelRef = useRef<HTMLElement>(null);
  const arrowNavRef = useRef(false);
  const [text, setText] = useState('');
  const [choices, setChoices] = useState<string[]>([]);
  const [typed, setTyped] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const isSingleChoice = request.answerSchema.kind === 'choices' && !request.answerSchema.multiple;
  const pending = request.status === 'pending';
  const textAnswer = request.answerSchema.kind === 'text' || typed;
  const validation = textAnswer ? textError(text) : choices.length ? null : 'Choose an answer.';
  const blankText = textAnswer && !text.trim();
  const error = attempted ? (blankText ? 'Enter your answer.' : validation) : null;
  const answer = request.response?.answer;
  const labels = new Map(
    request.answerSchema.kind === 'choices'
      ? request.answerSchema.choices.map(choice => [choice.id, choice.label])
      : [],
  );
  const recordedAnswer = answer
    ? answer.kind === 'text'
      ? answer.text
      : answer.kind === 'secrets'
        ? undefined
        : answer.choiceIds.map(id => labels.get(id) ?? 'Unavailable choice').join(', ')
    : undefined;

  useQuestionAutoFocus(panelRef, pending && !!dock && !dock.collapsed, dock?.focusRequest ?? 0, request.id);

  if (!pending)
    return (
      <section aria-labelledby={`${id}-title`} className="space-y-1">
        <div
          data-slot="choice-summary"
          className="relative flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 pl-6 text-sm"
        >
          <span className="absolute top-0.5 left-0 text-muted-foreground">
            <HelpCircleIcon size="md" aria-hidden="true" />
          </span>
          <h4 id={`${id}-title`} className="min-w-0 text-muted-foreground">
            <QuestionPrompt>{request.prompt}</QuestionPrompt>
          </h4>
          {recordedAnswer && (
            <span className="inline-flex min-w-0 items-start gap-1 rounded-lg bg-secondary px-2 py-0.5 text-xs font-medium text-secondary-foreground">
              <CheckIcon aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
              <span className="min-w-0 whitespace-pre-wrap break-words">{recordedAnswer}</span>
            </span>
          )}
        </div>
        {request.status !== 'answered' && (
          <p role="status" className="pl-6 text-xs text-muted-foreground">
            {request.status === 'expired'
              ? 'This request expired without an answer.'
              : 'This request was cancelled without an answer.'}
          </p>
        )}
      </section>
    );

  const isChoiceList =
    request.answerSchema.kind === 'choices' &&
    !(request.answerSchema.searchable && !request.answerSchema.multiple) &&
    !typed;
  const maxNumberShortcut =
    request.answerSchema.kind === 'choices' ? Math.min(request.answerSchema.choices.length, 9) : 0;

  useQuestionKeyboardShortcuts(!!dock && !dock.collapsed && !locked, {
    containerRef: panelRef,
    disabled: locked,
    multiple: request.answerSchema.kind === 'choices' ? request.answerSchema.multiple : false,
    optionIds:
      isChoiceList && request.answerSchema.kind === 'choices'
        ? request.answerSchema.choices.map(choice => choice.id)
        : undefined,
    allowTextShortcut: isChoiceList && request.answerSchema.kind === 'choices' && !!request.answerSchema.allowText,
    textMode: typed,
    allowEnterInCombobox: choices.length > 0,
    onSelectOption: chosenId => {
      if (isSingleChoice) {
        setChoices([chosenId]);
        setTyped(false);
        submit({ kind: 'choices', choiceIds: [chosenId] });
        return;
      }
      setChoices(current =>
        current.includes(chosenId) ? current.filter(item => item !== chosenId) : [...current, chosenId],
      );
    },
    onOpenText: () => setTyped(true),
    onExitText: () => setTyped(false),
    onCollapse: dock?.collapse,
    onStep: dock && dock.count > 1 ? dock.step : undefined,
  });

  return (
    <section
      ref={panelRef}
      aria-labelledby={`${id}-title`}
      onKeyDownCapture={event => {
        if (
          event.key === 'ArrowUp' ||
          event.key === 'ArrowDown' ||
          event.key === 'ArrowLeft' ||
          event.key === 'ArrowRight'
        ) {
          arrowNavRef.current = true;
        }
      }}
      onPointerDownCapture={() => {
        arrowNavRef.current = false;
      }}
      className={
        dock
          ? 'question-panel question-panel-docked space-y-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-card-foreground shadow-sm'
          : 'question-panel space-y-1 rounded-xl border border-border bg-card px-3 py-2 text-card-foreground'
      }
    >
      <UnsavedChanges dirty={!!text || choices.length > 0} />
      {dock && (
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <span>Question</span>
            {dock.count > 1 && (
              <div className="flex items-center gap-0.5">
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Previous question"
                  title="Previous question ([)"
                  onClick={() => dock.step(-1)}
                >
                  <ChevronLeftIcon size="sm" aria-hidden="true" />
                </Button>
                <span className="px-1 tabular-nums">
                  {dock.index + 1}/{dock.count}
                </span>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Next question"
                  title="Next question (])"
                  onClick={() => dock.step(1)}
                >
                  <ChevronRightIcon size="sm" aria-hidden="true" />
                </Button>
              </div>
            )}
          </div>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Minimize question"
            title="Minimize (Esc)"
            onClick={dock.collapse}
          >
            <ChevronDownIcon size="sm" aria-hidden="true" />
          </Button>
        </div>
      )}
      <h4 id={`${id}-title`} className="min-w-0 whitespace-pre-wrap break-words text-sm font-medium">
        <QuestionPrompt>{request.prompt}</QuestionPrompt>
      </h4>
      <Form
        disabled={locked}
        onSubmit={() => {
          if (locked) return;
          setAttempted(true);
          if (validation || blankText) return 'invalid';
          submit(textAnswer ? { kind: 'text', text } : { kind: 'choices', choiceIds: choices });
        }}
      >
        {request.answerSchema.kind === 'text' ? (
          <div className="space-y-2">
            <div className={dock ? 'sr-only' : undefined}>
              <Label htmlFor={`${id}-answer`}>Your answer</Label>
            </div>
            <Textarea
              id={`${id}-answer`}
              placeholder="Type your answer…"
              value={text}
              disabled={locked}
              aria-describedby={`${id}-error`}
              aria-invalid={!!error}
              onChange={event => setText(event.target.value)}
            />
            <div id={`${id}-error`}>{error && <p className="text-sm text-destructive">{error}</p>}</div>
          </div>
        ) : request.answerSchema.searchable && !request.answerSchema.multiple && !typed ? (
          <SearchableChoice
            id={id}
            options={request.answerSchema.choices}
            value={choices[0] ?? null}
            disabled={locked}
            error={error ?? undefined}
            onChange={value => {
              setChoices(value ? [value] : []);
              if (value && !locked) submit({ kind: 'choices', choiceIds: [value] });
            }}
          />
        ) : (
          <ChoiceList
            layout="compact"
            legend={request.answerSchema.multiple ? 'Choose one or more answers' : 'Choose one answer'}
            multiple={request.answerSchema.multiple}
            options={request.answerSchema.choices}
            value={typed ? [] : choices}
            disabled={locked}
            error={!typed ? (error ?? undefined) : undefined}
            onChange={value => {
              const fromArrow = arrowNavRef.current;
              arrowNavRef.current = false;
              setChoices(value);
              setTyped(false);
              if (isSingleChoice && !fromArrow && value[0] && !locked) {
                submit({ kind: 'choices', choiceIds: [value[0]] });
              }
            }}
            textOption={
              request.answerSchema.allowText
                ? {
                    id: `${id}-custom`,
                    value: text,
                    active: typed,
                    onChange: value => {
                      setText(value);
                      setTyped(true);
                    },
                    onFocus: () => setTyped(true),
                    error: typed ? error : null,
                  }
                : undefined
            }
          />
        )}
        <FormFooter
          layout="compact"
          summary={
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {request.answerSchema.kind === 'choices' && request.answerSchema.allowText && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={locked}
                  aria-expanded={typed}
                  aria-controls={`${id}-custom`}
                  onClick={() => setTyped(!typed)}
                >
                  {typed ? 'Use a listed answer' : 'Other answer'}
                </Button>
              )}
              {dock && (
                <span className="hidden items-center gap-2 text-xs text-muted-foreground sm:inline-flex">
                  {isChoiceList && maxNumberShortcut > 0 && (
                    <span className="inline-flex items-center gap-1">
                      <Kbd variant="outline">{maxNumberShortcut > 1 ? `1–${maxNumberShortcut}` : '1'}</Kbd>
                      <span>select</span>
                    </span>
                  )}
                  {isChoiceList && request.answerSchema.kind === 'choices' && request.answerSchema.allowText && (
                    <span className="inline-flex items-center gap-1">
                      <Kbd variant="outline">O</Kbd>
                      <span>other</span>
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1">
                    <Kbd variant="outline">↵</Kbd>
                    <span>continue</span>
                  </span>
                  {textAnswer && (
                    <span className="inline-flex items-center gap-1">
                      <Kbd variant="outline">⇧↵</Kbd>
                      <span>newline</span>
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1">
                    <Kbd variant="outline">Esc</Kbd>
                    <span>{typed ? 'choices' : 'hide'}</span>
                  </span>
                </span>
              )}
            </div>
          }
          dirty={!!text || choices.length > 0}
          submit={{
            label: 'Continue',
            pendingLabel: 'Saving response…',
            state: sending ? { kind: 'busy' } : locked ? { kind: 'blocked', reason: blockedReason } : { kind: 'ready' },
          }}
          error={error ? 'Choose or enter an answer to continue.' : undefined}
        >
          <Button variant="ghost" size="sm" disabled={locked} onClick={cancel}>
            Skip
          </Button>
        </FormFooter>
      </Form>
    </section>
  );
}

function SearchableChoice({
  id,
  options,
  value,
  disabled,
  error,
  onChange,
}: {
  id: string;
  options: { id: string; label: string }[];
  value: string | null;
  disabled: boolean;
  error?: string | undefined;
  onChange: (id: string | null) => void;
}) {
  const items = options.map(option => ({ value: option.id, label: option.label }));
  return (
    <div className="space-y-2">
      <Combobox
        items={items}
        value={items.find(item => item.value === value) ?? null}
        disabled={disabled}
        onValueChange={item => onChange(item?.value ?? null)}
      >
        <ComboboxInput id={`${id}-search`} aria-label="Search answers" placeholder="Search…" showClear />
        <ComboboxContent>
          <ComboboxEmpty>No match.</ComboboxEmpty>
          <ComboboxList>
            {(item: (typeof items)[number]) => (
              <ComboboxItem key={item.value} value={item}>
                {item.label}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
}

function QuestionPrompt({ children }: { children: string }) {
  return (
    <span className="sprout-message-response text-sm leading-5 text-inherit [&>*]:mt-0">
      <Markdown
        remarkPlugins={[remarkGfm]}
        allowedElements={['a', 'br', 'code', 'del', 'em', 'strong']}
        unwrapDisallowed
        skipHtml
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {children}
      </Markdown>
    </span>
  );
}
