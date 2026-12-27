import { useEffect, useRef, useState } from 'react';
import { assistantNameMax, assistantNameSchema } from '@tulipfarm/conversations/bud-contracts';
import { CheckIcon, ChevronDownIcon, ChevronUpIcon, EditIcon, HelpCircleIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { ChoiceList } from '@tulipfarm/sprout/choice-list';
import { Field } from '@tulipfarm/sprout/field';
import { Form, FormFooter } from '@tulipfarm/sprout/form';
import { Input } from '@tulipfarm/sprout/input';
import { Kbd } from '@tulipfarm/sprout/kbd';
import { useBud } from './bud-context';
import { invalidAssistantName, unsavedAssistantName } from './assistant-name-errors';
import { useQuestionAutoFocus, useQuestionKeyboardShortcuts } from './question-dock-keyboard';

const examplesAfter = 3000;

export function NamingCard({ onReturnFocus }: { onReturnFocus?: (() => void) | undefined }) {
  const assistant = useBud();
  const panelRef = useRef<HTMLElement>(null);
  const arrowNavRef = useRef(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const names = assistant?.state?.nameSuggestions ?? null;
  const background = assistant?.background;
  const loading = !names;

  useEffect(() => {
    if (!loading || !background) return;
    const timer = window.setInterval(() => void background({ kind: 'example-names' }), examplesAfter);
    return () => window.clearInterval(timer);
  }, [loading, background]);

  const save = async (name: string) => {
    if (saving || !assistant) return;
    const parsed = assistantNameSchema.safeParse(name);
    if (!parsed.success) {
      setError(invalidAssistantName);
      return;
    }
    setSaving(true);
    setError(undefined);
    const next = await assistant.command({ kind: 'name', name: parsed.data }, { silent: true });
    setSaving(false);
    if (next) onReturnFocus?.();
    else setError(unsavedAssistantName);
  };
  const skip = async () => {
    if (saving || !assistant) return;
    setSaving(true);
    setError(undefined);
    const next = await assistant.command({ kind: 'skip-name' }, { silent: true });
    setSaving(false);
    if (next) onReturnFocus?.();
    else setError(unsavedAssistantName);
  };
  const pick = (name: string, submit: boolean) => {
    setPicked([name]);
    setTyped('');
    setError(undefined);
    if (submit) void save(name);
  };
  const collapse = () => {
    setCollapsed(true);
    requestAnimationFrame(() => onReturnFocus?.());
  };

  useQuestionAutoFocus(panelRef, !collapsed, focusRequest, loading ? 'loading' : 'ready');
  useQuestionKeyboardShortcuts(!collapsed, {
    containerRef: panelRef,
    disabled: saving,
    optionIds: names ?? undefined,
    onSelectOption: name => pick(name, true),
    onCollapse: collapse,
  });

  if (!assistant) return null;
  const value = typed.trim() || picked[0] || '';

  if (collapsed)
    return (
      <div className="question-dock-collapsed flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-sm text-card-foreground shadow-sm">
        <span className="shrink-0 text-muted-foreground">
          <HelpCircleIcon size="sm" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1 truncate font-medium">Name your assistant</span>
        <Button
          size="sm"
          variant="ghost"
          aria-label="Expand question"
          onClick={() => {
            setCollapsed(false);
            setFocusRequest(count => count + 1);
          }}
        >
          <ChevronUpIcon size="sm" aria-hidden="true" />
          Answer
        </Button>
      </div>
    );

  return (
    <section
      ref={panelRef}
      aria-label="Name your assistant"
      onKeyDownCapture={event => {
        if (event.key.startsWith('Arrow')) arrowNavRef.current = true;
      }}
      onPointerDownCapture={() => {
        arrowNavRef.current = false;
      }}
      className="question-panel question-panel-docked space-y-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-sm text-card-foreground shadow-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="font-medium">Name your assistant</p>
        <Button size="icon-sm" variant="ghost" aria-label="Minimize question" title="Minimize (Esc)" onClick={collapse}>
          <ChevronDownIcon size="sm" aria-hidden="true" />
        </Button>
      </div>
      <Form label="Name your assistant" disabled={saving} onSubmit={() => void save(value)}>
        {names ? (
          <ChoiceList
            layout="compact"
            legend="Suggested names"
            options={names.map(name => ({ id: name, label: name }))}
            value={picked}
            onChange={next => {
              const fromArrow = arrowNavRef.current;
              arrowNavRef.current = false;
              if (next[0]) pick(next[0], !fromArrow);
            }}
            disabled={saving}
          />
        ) : (
          <p role="status" className="text-muted-foreground">
            Finding name ideas…
          </p>
        )}
        <div className="naming-own" data-checked={typed.trim() ? '' : undefined}>
          <span aria-hidden="true" className="naming-own-mark">
            {typed.trim() ? <CheckIcon size="xs" /> : <EditIcon size="xs" />}
          </span>
          <Field id="assistant-name" label="Assistant name" labelVisibility="screen-reader" optional error={error}>
            <Input
              value={typed}
              placeholder="Type your own"
              autoComplete="off"
              maxLength={assistantNameMax}
              onChange={event => {
                setTyped(event.target.value);
                setPicked([]);
                setError(undefined);
              }}
            />
          </Field>
        </div>
        <FormFooter
          layout="compact"
          summary={
            <span className="hidden items-center gap-2 text-xs text-muted-foreground sm:inline-flex">
              {names && (
                <span className="inline-flex items-center gap-1">
                  <Kbd variant="outline">1–{names.length}</Kbd>
                  <span>select</span>
                </span>
              )}
              <span className="inline-flex items-center gap-1">
                <Kbd variant="outline">↵</Kbd>
                <span>save</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd variant="outline">Esc</Kbd>
                <span>hide</span>
              </span>
            </span>
          }
          dirty={!!value}
          submit={{
            label: 'Save name',
            pendingLabel: 'Saving name…',
            state: saving ? { kind: 'busy' } : { kind: 'ready' },
          }}
        >
          <Button size="sm" variant="ghost" disabled={saving} onClick={() => void skip()}>
            Skip
          </Button>
        </FormFooter>
      </Form>
    </section>
  );
}
