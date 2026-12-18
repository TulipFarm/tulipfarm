import { useEffect, useState } from 'react';
import { CheckIcon } from '@tulipfarm/icons';
import type { OutputStyle } from '@tulipfarm/conversations/bud-contracts';
import { Button } from '@tulipfarm/sprout/button';
import { Label } from '@tulipfarm/sprout/label';
import { RadioGroup, RadioGroupItem } from '@tulipfarm/sprout/radio-group';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { BudRequestError, request } from '@/features/chat/bud-api';

const styles: { value: OutputStyle; label: string; description: string; example: string }[] = [
  {
    value: 'plain',
    label: 'Plain',
    description: 'Clear and direct.',
    example: '“Three tasks are overdue. Want me to draft follow-ups?”',
  },
  {
    value: 'warm',
    label: 'Warm',
    description: 'Friendly and encouraging.',
    example: '“Good news — almost everything is on track. Ready to clear these three?”',
  },
  {
    value: 'cool',
    label: 'Cool',
    description: 'Calm and matter-of-fact.',
    example: '“Status: 3 overdue items. Next step: follow-up messages.”',
  },
  {
    value: 'gen-z',
    label: 'Gen Z',
    description: 'Casual, with light slang.',
    example: '“Lowkey 3 tasks slipped past due — want me to ping folks?”',
  },
  {
    value: 'asd-ste100',
    label: 'Simplified English',
    description: 'Short sentences and common words (ASD-STE100).',
    example: '“Three tasks are late. Do you want to send a message?”',
  },
  {
    value: 'custom',
    label: 'Custom',
    description: 'Describe the style in your own words.',
    example: '“Short bullets, British spelling, no filler.”',
  },
];
const customLength = 1000;

type Load = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; style: OutputStyle; custom: string };
type Save = { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; message: string };

export function OutputStyleSetting({ workspaceId }: { workspaceId: string }) {
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [style, setStyle] = useState<OutputStyle>('plain');
  const [custom, setCustom] = useState('');
  const [save, setSave] = useState<Save>({ kind: 'idle' });
  async function read() {
    setLoad({ kind: 'loading' });
    const controller = AbortSignal.timeout(15_000);
    const state = await request(workspaceId, controller)
      .catch(error =>
        error instanceof BudRequestError && error.message === 'bud-not-initialized'
          ? request(workspaceId, controller, { kind: 'bootstrap' })
          : null,
      )
      .catch(() => null);
    if (!state) return setLoad({ kind: 'error' });
    setLoad({ kind: 'ready', style: state.outputStyle, custom: state.outputStyleCustom ?? '' });
    setStyle(state.outputStyle);
    setCustom(state.outputStyleCustom ?? '');
  }
  useEffect(() => {
    void read();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Reload only when the workspace changes.
  }, [workspaceId]);
  async function store(next: OutputStyle, words?: string) {
    setSave({ kind: 'saving' });
    const state = await request(workspaceId, AbortSignal.timeout(15_000), {
      kind: 'settings',
      outputStyle: next,
      ...(words !== undefined && { outputStyleCustom: words }),
    }).catch(() => null);
    if (!state) {
      setSave({ kind: 'error', message: 'We could not save your output style. Your old style is still in place.' });
      return;
    }
    setLoad({ kind: 'ready', style: state.outputStyle, custom: state.outputStyleCustom ?? '' });
    setSave({ kind: 'saved' });
  }
  const saved = load.kind === 'ready' ? load : null;
  const trimmed = custom.trim();
  const customDirty = style === 'custom' && (saved?.style !== 'custom' || trimmed !== saved.custom);
  const saving = save.kind === 'saving';
  return (
    <div className="space-y-4 p-4">
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">Output style</p>
        <p className="text-sm text-muted-foreground">Choose how Bud words replies to you in this workspace.</p>
      </div>
      {load.kind === 'loading' && (
        <p role="status" className="text-sm text-muted-foreground">
          Loading output style…
        </p>
      )}
      {load.kind === 'error' && (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">
            Could not load your output style.
          </p>
          <Button variant="outline" size="sm" onClick={() => void read()}>
            Retry output style
          </Button>
        </div>
      )}
      {saved && (
        <RadioGroup
          aria-label="Output style"
          value={style}
          disabled={saving}
          onValueChange={value => {
            const next = styles.find(item => item.value === value)?.value;
            if (!next || saving) return;
            setStyle(next);
            setSave({ kind: 'idle' });
            if (next !== 'custom') void store(next);
            else if (saved.custom) void store(next);
          }}
        >
          <div className="tone-card-grid">
            {styles.map(item => {
              const selected = style === item.value;
              return (
                <Label key={item.value}>
                  <span
                    className="tone-card-option"
                    data-selected={selected ? 'true' : 'false'}
                    data-disabled={saving ? 'true' : 'false'}
                  >
                    <span className="sr-only">
                      <RadioGroupItem value={item.value} />
                    </span>
                    <span className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-foreground">{item.label}</span>
                      {selected && <CheckIcon size="xs" aria-hidden="true" />}
                    </span>
                    <span className="text-xs text-muted-foreground">{item.description}</span>
                    <span className="mt-1 text-xs italic text-muted-foreground">{item.example}</span>
                  </span>
                </Label>
              );
            })}
          </div>
        </RadioGroup>
      )}
      {saved && style === 'custom' && (
        <form
          className="space-y-2 pt-1"
          onSubmit={event => {
            event.preventDefault();
            if (trimmed && customDirty && !saving) void store('custom', trimmed);
          }}
        >
          <Textarea
            aria-label="Custom output style"
            placeholder="For example: short answers, British spelling, no emoji."
            maxLength={customLength}
            readOnly={saving}
            value={custom}
            onChange={event => {
              setCustom(event.target.value);
              setSave({ kind: 'idle' });
            }}
          />
          <div className="flex flex-wrap items-center justify-end gap-2">
            <p className="mr-auto text-sm text-muted-foreground">
              {trimmed.length} of {customLength} characters.
            </p>
            <Button type="submit" disabled={!trimmed || !customDirty || saving} aria-busy={saving}>
              {saving ? 'Saving style…' : 'Save style'}
            </Button>
          </div>
        </form>
      )}
      {save.kind === 'saved' && (
        <p role="status" className="text-sm text-muted-foreground">
          Output style saved. It applies from your next message.
        </p>
      )}
      {save.kind === 'error' && (
        <p role="alert" className="text-sm text-destructive">
          {save.message}
        </p>
      )}
    </div>
  );
}
