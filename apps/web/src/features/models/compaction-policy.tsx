import { useCallback, useMemo, useState } from 'react';
import { CheckboxField, Field } from '@tulipfarm/sprout/field';
import { Form, FormFooter, FormSection } from '@tulipfarm/sprout/form';
import { Input } from '@tulipfarm/sprout/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { UnsavedChanges } from '@/features/tables/feedback';
import { compactionApi, type CompactionPolicy, type CompactionPolicyCommand } from './compaction-api';
import { compactionCommand, compactionDraft, compactionErrors, type CompactionDraft } from './compaction-draft';
import {
  ModelSettingsLoadState,
  ModelSettingsRefreshFeedback,
  ModelSettingsSaveFeedback,
  modelSettingsSubmitState,
  useWorkspaceModelSettings,
} from './settings-section';

export function CompactionPolicySection({
  workspaceId,
  admin,
  writable,
  accessVersion,
}: {
  workspaceId: string;
  admin: boolean;
  writable: boolean;
  accessVersion: number;
}) {
  const api = useMemo(() => compactionApi(workspaceId), [workspaceId]);
  const [showErrors, setShowErrors] = useState(false);
  const clearErrors = useCallback(() => setShowErrors(false), []);
  const { load, draft, save, refreshing, readError, dirty, busy, retry, reload, update, reset, send } =
    useWorkspaceModelSettings<CompactionPolicy, CompactionDraft, CompactionPolicyCommand>({
      api,
      accessVersion,
      draftOf: compactionDraft,
      mergeRefreshed: (current, refreshed) => ({ ...current, budgetFamilies: refreshed.budgetFamilies }),
      conflictCode: 'compaction-policy-revision-conflict',
      loadFallbackMessage: 'Couldn’t load compaction settings. Check your connection, then retry.',
      onSaved: clearErrors,
      onReload: clearErrors,
    });

  if (load.kind !== 'ready')
    return (
      <ModelSettingsLoadState
        sectionLabel="Conversation compaction"
        settingsName="compaction settings"
        load={load}
        refreshing={refreshing}
        onRetry={retry}
      />
    );
  const policy = load.data;
  const families = policy.budgetFamilies;
  const name = (id: string | null) => families.find(family => family.id === id)?.name ?? id;
  const refreshFeedback = (
    <ModelSettingsRefreshFeedback
      settingsName="compaction settings"
      refreshing={refreshing}
      readError={readError}
      dirty={dirty}
      onRetry={retry}
    />
  );
  if (!admin || !draft)
    return (
      <>
        {refreshFeedback}
        <FormSection
          title="Conversation compaction"
          description="Keeps long chats within the model context by summarizing earlier messages. Applies to every chat in this workspace."
        >
          <dl className="grid gap-2 text-sm">
            <div>
              <dt className="inline text-muted-foreground">Automatic: </dt>
              <dd className="inline">
                {policy.automatic
                  ? `On, from ${policy.triggerPercent}% down to ${policy.targetPercent}% of the model context`
                  : 'Off. People can still run /compact.'}
              </dd>
            </div>
            <div>
              <dt className="inline text-muted-foreground">Summary model: </dt>
              <dd className="inline">
                {name(policy.modelFamilyId)}
                {policy.fallbackFamilyId ? `, then ${name(policy.fallbackFamilyId)}` : ''}
              </dd>
            </div>
          </dl>
          <p className="text-sm text-muted-foreground">Only workspace admins can change compaction settings.</p>
        </FormSection>
      </>
    );

  const errors = compactionErrors(draft, families);
  const visible = showErrors ? errors : {};
  const invalidCount = Object.keys(errors).length;

  return (
    <>
      <UnsavedChanges dirty={dirty} />
      {refreshFeedback}
      <Form
        label="Conversation compaction"
        disabled={busy || !writable || refreshing || !!readError}
        onSubmit={() => {
          if (busy || !writable || refreshing || readError) return;
          if (invalidCount) {
            setShowErrors(true);
            return 'invalid';
          }
          if (!dirty || save.kind === 'conflict') return;
          void send(save.kind === 'uncertain' ? save.command : compactionCommand(draft, policy.revision));
        }}
      >
        <div className="grid gap-4">
          <FormSection
            title="Conversation compaction"
            description="Keeps long chats within the model context by summarizing earlier messages. Applies to every chat in this workspace."
          >
            <CheckboxField
              id="compaction-automatic"
              label="Compact automatically"
              helper="Summarize earlier messages when a chat reaches the trigger. People can always run /compact."
              checked={draft.automatic}
              onCheckedChange={automatic => update({ automatic })}
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                id="compaction-trigger"
                label="Trigger"
                required
                helper="Percent of the model context that starts compaction."
                error={visible.trigger}
              >
                <Input
                  inputMode="numeric"
                  value={draft.trigger}
                  onChange={event => update({ trigger: event.target.value })}
                />
              </Field>
              <Field
                id="compaction-target"
                label="Target"
                required
                helper="Percent of the model context to compact down to."
                error={visible.target}
              >
                <Input
                  inputMode="numeric"
                  value={draft.target}
                  onChange={event => update({ target: event.target.value })}
                />
              </Field>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                id="compaction-model"
                label="Summary model"
                required
                helper="An approved budget model writes summaries and handoffs."
                error={visible.model}
              >
                <Select value={draft.model} onValueChange={value => update({ model: value ?? '' })}>
                  <SelectTrigger width="full">
                    <SelectValue placeholder="Choose a model">{name(draft.model)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {families.map(family => (
                      <SelectItem key={family.id} value={family.id} disabled={!family.enabled}>
                        {family.name}
                        {family.enabled ? '' : ' (unavailable)'}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field
                id="compaction-fallback"
                label="Fallback summary model"
                optional
                helper="Used only when the summary model is unavailable."
                error={visible.fallback}
              >
                <Select value={draft.fallback} onValueChange={value => update({ fallback: value ?? '' })}>
                  <SelectTrigger width="full">
                    <SelectValue>{draft.fallback ? name(draft.fallback) : 'No fallback'}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">No fallback</SelectItem>
                    {families.map(family => (
                      <SelectItem
                        key={family.id}
                        value={family.id}
                        disabled={!family.enabled || family.id === draft.model}
                      >
                        {family.name}
                        {family.enabled ? '' : ' (unavailable)'}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
            <Field
              id="compaction-prompt"
              label="Handoff instructions"
              optional
              counter={`${draft.prompt.trim().length.toLocaleString()} / 2,000`}
              helper="Shapes the handoff written by /compact, such as the audience or format. A /compact message can add its own."
              error={visible.prompt}
            >
              <Textarea rows={3} value={draft.prompt} onChange={event => update({ prompt: event.target.value })} />
            </Field>
          </FormSection>
          <FormFooter
            dirty={dirty}
            note="Summaries use only approved budget models and never switch to a larger model."
            submit={{
              label: 'Save compaction settings',
              pendingLabel: 'Saving compaction settings…',
              state: modelSettingsSubmitState({
                settingsName: 'compaction settings',
                busy,
                writable,
                refreshing,
                readError,
                conflict: save.kind === 'conflict',
              }),
            }}
            cancel={{
              kind: 'reset',
              label: 'Discard changes',
              onReset: () => {
                reset(policy);
                setShowErrors(false);
              },
            }}
            error={
              showErrors && invalidCount
                ? `Fix ${invalidCount} ${invalidCount === 1 ? 'field' : 'fields'} to save compaction settings.`
                : undefined
            }
          >
            <ModelSettingsSaveFeedback
              save={save}
              savedMessage="Compaction settings saved."
              settingsName="compaction settings"
              onReload={reload}
            />
          </FormFooter>
        </div>
      </Form>
    </>
  );
}
