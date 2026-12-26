import { useState } from 'react';
import { assistantNameMax, assistantNameSchema } from '@tulipfarm/conversations/bud-contracts';
import { Button } from '@tulipfarm/sprout/button';
import { Field } from '@tulipfarm/sprout/field';
import { Input } from '@tulipfarm/sprout/input';
import { invalidAssistantName, unsavedAssistantName } from '@/features/chat/assistant-name-errors';
import { useBud } from '@/features/chat/bud-context';

export function AssistantNameSetting() {
  const assistant = useBud();
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  if (!assistant) return null;
  const { state, loading, refresh, command } = assistant;
  if (!state)
    return (
      <div className="space-y-2 p-4">
        {loading ? (
          <p role="status" className="text-sm text-muted-foreground">
            Loading assistant name…
          </p>
        ) : (
          <>
            <p role="alert" className="text-sm text-destructive">
              Could not load your assistant’s name.
            </p>
            <Button variant="outline" size="sm" onClick={refresh}>
              Retry assistant name
            </Button>
          </>
        )}
      </div>
    );
  const value = draft ?? state.name;
  const dirty = value.trim() !== state.name;
  const submit = async () => {
    if (saving || !dirty) return;
    const parsed = assistantNameSchema.safeParse(value);
    if (!parsed.success) {
      setError(invalidAssistantName);
      return;
    }
    setSaving(true);
    setError(undefined);
    const next = await command({ kind: 'name', name: parsed.data }, { silent: true });
    setSaving(false);
    if (!next) {
      setError(unsavedAssistantName);
      return;
    }
    setDraft(null);
    setSaved(next.name);
  };
  return (
    <form
      className="space-y-3 p-4"
      noValidate
      onSubmit={event => {
        event.preventDefault();
        void submit();
      }}
    >
      <Field
        id="assistant-name-setting"
        label="Assistant name"
        required
        helper="Only you see this name. It applies only in this workspace."
        error={error}
      >
        <Input
          value={value}
          autoComplete="off"
          maxLength={assistantNameMax}
          readOnly={saving}
          onChange={event => {
            setDraft(event.target.value);
            setError(undefined);
            setSaved(null);
          }}
        />
      </Field>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {saved && (
          <p role="status" className="mr-auto text-sm text-muted-foreground">
            Your assistant is now called {saved}.
          </p>
        )}
        <Button type="submit" disabled={!dirty || saving} aria-busy={saving}>
          {saving ? 'Saving name…' : 'Save name'}
        </Button>
      </div>
    </form>
  );
}
