import { useState } from 'react';
import { CheckIcon } from '@tulipfarm/icons';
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

export function OperationExamples({
  value,
  disabled,
  onChoose,
}: {
  value: string;
  disabled: boolean;
  onChoose: (title: string) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {examples.map(item => {
        const selected = item.title.toLowerCase() === value.trim().toLowerCase();
        return (
          <Button
            key={item.kind}
            type="button"
            variant={selected ? 'default' : 'outline'}
            disabled={disabled}
            aria-pressed={selected}
            onClick={() => onChoose(item.title)}
          >
            {selected && <CheckIcon size="sm" aria-hidden="true" />}
            {item.title}
          </Button>
        );
      })}
    </div>
  );
}

export function OperationPrompt({
  busy,
  onPreview,
}: {
  busy: boolean;
  onPreview: (operation: OperationDefinition) => void;
}) {
  const [{ title, threshold }, change] = useState({ title: '', threshold: '' });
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
        if (!busy && rule.success) onPreview(rule.data);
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
      <OperationExamples value={title} disabled={busy} onChoose={title => change({ title, threshold: '' })} />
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
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={busy || !rule.success}>
          {busy ? 'Saving…' : 'Run with sample data'}
        </Button>
      </div>
    </form>
  );
}
