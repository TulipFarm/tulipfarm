import { useCallback, useMemo, useState } from 'react';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@tulipfarm/sprout/combobox';
import { CheckboxField, Field } from '@tulipfarm/sprout/field';
import { Form, FormFooter, FormSection } from '@tulipfarm/sprout/form';
import { Input } from '@tulipfarm/sprout/input';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { sameAsChatModel } from '@tulipfarm/agents/compaction-policy-contracts';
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

type Family = CompactionPolicy['budgetFamilies'][number];

const sourceLabels: Record<NonNullable<Family['source']>, string> = {
  workspace: 'Workspace model',
  subscription: 'Coding plan',
  byok: 'API key',
};
const firstChoices: Record<string, { name: string; detail?: string }> = {
  [sameAsChatModel]: { name: 'Same as chat model', detail: 'Uses the model each chat is using' },
  '': { name: 'No fallback' },
};
const nameIn = (families: Family[]) => (id: string) =>
  firstChoices[id]?.name ?? families.find(family => family.id === id)?.name ?? id;
const detailOf = (family: Family) => (family.enabled ? sourceLabels[family.source ?? 'workspace'] : 'Unavailable');

function SummaryModelPicker({
  value,
  first,
  families,
  exclude,
  onChange,
}: {
  value: string;
  first: string;
  families: Family[];
  exclude?: string;
  onChange: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const byId = new Map(families.map(family => [family.id as string, family]));
  const nameOf = nameIn(families);
  const needle = query.trim().toLowerCase();
  const listed = [...families]
    .sort((a, b) => Number(b.enabled) - Number(a.enabled))
    .filter(family => family.id !== exclude)
    .map(family => family.id as string);
  const items = [first, ...(value !== first && !byId.has(value) ? [value] : []), ...listed].filter(id => {
    const family = byId.get(id);
    return `${nameOf(id)} ${id} ${family ? detailOf(family) : ''}`.toLowerCase().includes(needle);
  });
  return (
    <Combobox<string>
      value={value}
      items={items}
      filter={null}
      itemToStringLabel={nameOf}
      onInputValueChange={(text, details) => setQuery(details.reason === 'input-change' ? text : '')}
      onOpenChange={open => {
        if (!open) setQuery('');
      }}
      onValueChange={next => {
        if (next !== null) onChange(next);
      }}
    >
      <ComboboxInput placeholder="Search models" />
      <ComboboxContent>
        <ComboboxEmpty>No matching models.</ComboboxEmpty>
        <ComboboxList>
          {(id: string) => {
            const family = byId.get(id);
            const detail = family ? detailOf(family) : firstChoices[id]?.detail;
            return (
              <ComboboxItem key={id} value={id} disabled={id !== first && !family?.enabled}>
                <span className="grid min-w-0">
                  <span className="wrap-anywhere">{nameOf(id)}</span>
                  {detail && <span className="text-xs text-muted-foreground">{detail}</span>}
                </span>
              </ComboboxItem>
            );
          }}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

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
  const name = nameIn(families);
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

  const planChosen = ['subscription', 'byok'].includes(
    families.find(family => family.id === draft.model)?.source ?? 'workspace',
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
                helper={
                  draft.model === sameAsChatModel
                    ? 'Each chat’s current model writes its summaries and handoffs.'
                    : planChosen
                      ? 'Used only in chats of members who can use this plan or key. Other chats use the fallback.'
                      : 'Writes summaries and handoffs for every chat.'
                }
                error={visible.model}
              >
                <SummaryModelPicker
                  value={draft.model}
                  first={sameAsChatModel}
                  families={families}
                  onChange={model => update({ model, ...(draft.fallback === model ? { fallback: '' } : {}) })}
                />
              </Field>
              <Field
                id="compaction-fallback"
                label="Fallback summary model"
                optional
                helper="Used when the summary model is unavailable or fails."
                error={visible.fallback}
              >
                <SummaryModelPicker
                  value={draft.fallback}
                  first=""
                  families={families}
                  exclude={draft.model}
                  onChange={fallback => update({ fallback })}
                />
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
