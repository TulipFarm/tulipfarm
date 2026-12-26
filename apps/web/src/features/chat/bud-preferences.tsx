import { useRef, useState } from 'react';
import type { BudPreference } from '@tulipfarm/conversations/bud-contracts';
import { ChevronDownIcon, ChevronUpIcon, HelpCircleIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { Field } from '@tulipfarm/sprout/field';
import { Form, FormFooter } from '@tulipfarm/sprout/form';
import { Kbd } from '@tulipfarm/sprout/kbd';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { ChoiceList } from '@tulipfarm/sprout/choice-list';
import { useAssistantName, useBud } from './bud-context';
import { NamingCard } from './naming-card';
import { useQuestionAutoFocus, useQuestionKeyboardShortcuts } from './question-dock-keyboard';

const replyStyles = [
  { id: 'short', label: 'Short answers', value: 'Keep replies short and direct. Lead with the answer.' },
  {
    id: 'detailed',
    label: 'Detailed answers',
    value: 'Give detailed replies with clear explanations and useful examples.',
  },
  { id: 'custom', label: 'Custom', value: '' },
];

function PreferenceCard({
  preference,
  onReturnFocus,
}: {
  preference: BudPreference;
  onReturnFocus?: (() => void) | undefined;
}) {
  const assistantName = useAssistantName();
  const assistant = useBud();
  const panelRef = useRef<HTMLElement>(null);
  const arrowNavRef = useRef(false);
  const [answer, setAnswer] = useState('');
  const [style, setStyle] = useState<string[]>([]);
  const [collapsed, setCollapsed] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const replyStyle = preference.topic === 'reply-style';
  const showTextarea = !replyStyle || style[0] === 'custom';
  const value =
    replyStyle && style[0] !== 'custom' ? (replyStyles.find(item => item.id === style[0])?.value ?? '') : answer.trim();
  const asking = preference.status === 'asking';

  const selectReplyStyle = (chosenId: string, autoSubmit: boolean) => {
    setStyle([chosenId]);
    if (autoSubmit && chosenId !== 'custom' && assistant && !assistant.busy) {
      const chosenValue = replyStyles.find(item => item.id === chosenId)?.value;
      if (chosenValue) void assistant.command({ kind: 'answer-preference', id: preference.id, value: chosenValue });
    }
  };

  useQuestionAutoFocus(panelRef, !!assistant && asking && !collapsed, focusRequest, preference.id);
  useQuestionKeyboardShortcuts(!!assistant && asking && !collapsed, {
    containerRef: panelRef,
    disabled: assistant?.busy,
    optionIds: replyStyle ? replyStyles.map(item => item.id) : undefined,
    textMode: replyStyle && style[0] === 'custom',
    onSelectOption: chosenId => selectReplyStyle(chosenId, true),
    onExitText: replyStyle ? () => setStyle([]) : undefined,
    onCollapse: () => {
      setCollapsed(true);
      requestAnimationFrame(() => onReturnFocus?.());
    },
  });

  if (!assistant) return null;
  const { command, busy } = assistant;

  const collapse = () => {
    setCollapsed(true);
    requestAnimationFrame(() => onReturnFocus?.());
  };
  const expand = () => {
    setCollapsed(false);
    setFocusRequest(count => count + 1);
  };

  if (asking && collapsed) {
    return (
      <div className="question-dock-collapsed flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-sm text-card-foreground shadow-sm">
        <span className="shrink-0 text-muted-foreground">
          <HelpCircleIcon size="sm" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1 truncate font-medium">{preference.question}</span>
        <Button size="sm" variant="ghost" aria-label="Expand question" onClick={expand}>
          <ChevronUpIcon size="sm" aria-hidden="true" />
          Answer
        </Button>
      </div>
    );
  }

  return (
    <section
      ref={panelRef}
      aria-label="Personal preference"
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
        asking
          ? 'question-panel question-panel-docked space-y-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-sm text-card-foreground shadow-sm'
          : 'space-y-2 text-sm'
      }
    >
      {preference.status === 'saved' ? (
        <>
          <p role="status">Remembered for this workspace</p>
          <p>{preference.value}</p>
          {preference.savedRevision !== null && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void command({ kind: 'undo-preference', id: preference.id })}
            >
              Undo
            </Button>
          )}
        </>
      ) : (
        <>
          {asking && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">Question</span>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Minimize question"
                title="Minimize (Esc)"
                onClick={collapse}
              >
                <ChevronDownIcon size="sm" aria-hidden="true" />
              </Button>
            </div>
          )}
          <p className={asking ? 'font-medium' : undefined}>{preference.question}</p>
          {asking ? (
            <Form
              label={`Answer ${assistantName}'s preference question`}
              disabled={busy}
              onSubmit={() => {
                if (value) void command({ kind: 'answer-preference', id: preference.id, value });
              }}
            >
              {replyStyle && (
                <ChoiceList
                  layout="compact"
                  legend="Reply style"
                  options={replyStyles}
                  value={style}
                  onChange={next => {
                    const fromArrow = arrowNavRef.current;
                    arrowNavRef.current = false;
                    if (next[0]) selectReplyStyle(next[0], !fromArrow);
                    else setStyle([]);
                  }}
                  disabled={busy}
                />
              )}
              {showTextarea && (
                <Field
                  id={`bud-answer-${preference.id}`}
                  label="Your preference"
                  required
                  helper="Saved for this workspace. You can undo it."
                >
                  <Textarea value={answer} maxLength={2000} onChange={event => setAnswer(event.target.value)} />
                </Field>
              )}
              <FormFooter
                layout="compact"
                summary={
                  <span className="hidden items-center gap-2 text-xs text-muted-foreground sm:inline-flex">
                    {replyStyle && style[0] !== 'custom' && (
                      <span className="inline-flex items-center gap-1">
                        <Kbd variant="outline">1–{replyStyles.length}</Kbd>
                        <span>select</span>
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1">
                      <Kbd variant="outline">↵</Kbd>
                      <span>save</span>
                    </span>
                    {showTextarea && (
                      <span className="inline-flex items-center gap-1">
                        <Kbd variant="outline">⇧↵</Kbd>
                        <span>newline</span>
                      </span>
                    )}
                    <span className="inline-flex items-center gap-1">
                      <Kbd variant="outline">Esc</Kbd>
                      <span>{replyStyle && style[0] === 'custom' ? 'choices' : 'hide'}</span>
                    </span>
                  </span>
                }
                dirty={!!value}
                submit={{
                  label: 'Save answer',
                  pendingLabel: 'Saving answer...',
                  state: busy
                    ? { kind: 'busy' }
                    : value
                      ? { kind: 'ready' }
                      : { kind: 'blocked', reason: replyStyle ? 'Choose a reply style.' : 'Enter your preference.' },
                }}
              >
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void command({ kind: 'dismiss-preference', id: preference.id })}
                >
                  Skip
                </Button>
              </FormFooter>
            </Form>
          ) : (
            <>
              <p className="rounded-md bg-muted p-2">{preference.value}</p>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void command({ kind: 'accept-preference', id: preference.id })}
                >
                  Remember this
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void command({ kind: 'dismiss-preference', id: preference.id })}
                >
                  Not now
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
export function BudPreferences({
  chatId,
  onReturnFocus,
}: {
  chatId: string;
  onReturnFocus?: (() => void) | undefined;
}) {
  const assistantName = useAssistantName();
  const assistant = useBud();
  if (!assistant) return null;
  const { state, busy, command, error, refresh } = assistant;
  const preference = state?.preferences.find(item => item.conversationId === chatId || state.conversationId === chatId);
  return (
    <div className="space-y-2 empty:hidden">
      {state?.conversationId === chatId && state.naming !== 'asked' && state.onboarding === 'active' && (
        <div className="flex items-center justify-between gap-2 text-sm">
          <p>Let's set up something useful.</p>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void command({ kind: 'skip' })}>
            Skip setup
          </Button>
        </div>
      )}
      {state?.conversationId === chatId && state.naming !== 'asked' && state.onboarding === 'completed' && (
        <div className="flex items-center justify-between gap-2 text-sm">
          <p>You're set up. I'm here whenever you need me.</p>
          <Button size="sm" variant="ghost" onClick={assistant.returnFromSetup}>
            Continue
          </Button>
        </div>
      )}
      {state?.conversationId === chatId && state.naming === 'asked' && <NamingCard onReturnFocus={onReturnFocus} />}
      {preference && state?.naming !== 'asked' && (
        <PreferenceCard key={preference.id} preference={preference} onReturnFocus={onReturnFocus} />
      )}
      {error && (state?.conversationId === chatId || preference) && (
        <div role="alert">
          <p>{error}</p>
          <Button size="sm" variant="ghost" onClick={refresh}>
            Reload {assistantName}
          </Button>
        </div>
      )}
    </div>
  );
}
