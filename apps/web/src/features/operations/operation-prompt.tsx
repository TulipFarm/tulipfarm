import { useState, type ReactNode } from 'react';
import { Button } from '@tulipfarm/sprout/button';
import { Field } from '@tulipfarm/sprout/field';
import { Input } from '@tulipfarm/sprout/input';
import { Textarea } from '@tulipfarm/sprout/textarea';
import {
  operationExamples,
  maximumThreshold,
  operationDefinitionSchema,
  quoteRule,
  suggestedRule,
  type OperationDefinition,
} from '@tulipfarm/workspaces/operation-contracts';

const examples = Object.entries(operationExamples).map(([kind, value]) =>
  operationDefinitionSchema.parse({ kind, ...value }),
);

export function OperationPrompt({
  initial,
  draft,
  onDraftChange,
  busy,
  disabled,
  onPreview,
  onSkip,
  children,
}: {
  initial?: OperationDefinition | string | null | undefined;
  draft?: { title: string; threshold: string } | undefined;
  onDraftChange?: (draft: { title: string; threshold: string }) => void;
  busy: boolean;
  disabled: boolean;
  onPreview: (operation: OperationDefinition) => void;
  onSkip?: () => void;
  children?: ReactNode;
}) {
  const [local, setLocal] = useState({
    title: typeof initial === 'string' ? initial : (initial?.title ?? ''),
    threshold: typeof initial === 'object' && initial?.metric === quoteRule.metric ? String(initial.threshold) : '',
  });
  const { title, threshold } = draft ?? local;
  const change = onDraftChange ?? setLocal;
  const example = examples.find(item => item.title.toLowerCase() === title.trim().toLowerCase());
  const quote = /supplier quotes?|vendor quotes?/i.test(title);
  const rule = operationDefinitionSchema.safeParse(
    example ?? {
      kind: 'custom',
      title,
      ...(quote && threshold.trim() ? { ...quoteRule, threshold: Number(threshold) } : suggestedRule),
    },
  );
  return (
    <form
      className="space-y-5"
      onSubmit={event => {
        event.preventDefault();
        if (!busy && !disabled && rule.success) onPreview(rule.data);
      }}
    >
      <h1 className="text-2xl font-semibold tracking-tight">What would you like to run?</h1>
      <Textarea
        aria-label="Describe your operation"
        placeholder="Review supplier quotes and flag unusually high prices"
        maxLength={300}
        value={title}
        disabled={busy}
        onChange={event => change({ title: event.target.value, threshold })}
      />
      <div className="flex flex-wrap gap-2">
        {examples.map(item => (
          <Button
            key={item.kind}
            type="button"
            variant="outline"
            disabled={busy}
            aria-pressed={example?.kind === item.kind}
            onClick={() => change({ title: item.title, threshold: '' })}
          >
            {item.title}
          </Button>
        ))}
      </div>
      {quote && !example && (
        <div className="space-y-3">
          <Field optional id="threshold" label="How far above the expected price should we flag a quote (%)?">
            <Input
              id="threshold"
              type="number"
              min={0}
              max={maximumThreshold}
              step="any"
              value={threshold}
              disabled={busy}
              onChange={event => change({ title, threshold: event.target.value })}
            />
          </Field>
        </div>
      )}
      <p className="text-sm text-muted-foreground">
        Try two sample cases in a private draft. Nothing will be sent or changed in your connected tools.
      </p>
      {children}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={disabled || busy || !rule.success}>
          {busy ? 'Saving…' : 'Run with sample data'}
        </Button>
        {onSkip && (
          <Button type="button" variant="ghost" disabled={disabled || busy} onClick={onSkip}>
            Skip for now
          </Button>
        )}
      </div>
    </form>
  );
}
