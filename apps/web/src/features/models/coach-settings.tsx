import { useMemo, useState } from 'react';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@tulipfarm/sprout/combobox';
import { Field } from '@tulipfarm/sprout/field';
import { Form, FormFooter, FormSection } from '@tulipfarm/sprout/form';
import type { CoachModelChoice, CoachModelUnavailableReason } from '@tulipfarm/agents/coach-settings-contracts';
import { UnsavedChanges } from '@/features/tables/feedback';
import { coachSettingsApi, type CoachSettings, type CoachSettingsCommand } from './coach-settings-api';
import {
  ModelSettingsLoadState,
  ModelSettingsRefreshFeedback,
  ModelSettingsSaveFeedback,
  modelSettingsSubmitState,
  useWorkspaceModelSettings,
} from './settings-section';

type Draft = { model: string };

const sourceLabels: Record<CoachModelChoice['source'], string> = {
  workspace: 'Workspace model',
  subscription: 'AI plan',
  byok: 'API key',
};
const unavailableLabels: Record<CoachModelUnavailableReason, string> = {
  'limits-not-set': 'Coach’s limits aren’t set up',
  'personal-plan': 'Coach can’t check its spend limit on a plan or key',
  'turned-off': 'Turned off in Access',
  'not-served': 'Not available right now',
  'input-limit': 'Can’t read as much as Coach sends',
  'output-limit': 'Can’t write as much as Coach needs',
  'price-unknown': 'Has no price Coach can check',
  'spend-limit': 'Costs more than Coach’s spend limit',
};
const detailOf = (model: CoachModelChoice) =>
  model.source === 'workspace'
    ? model.unavailableReason
      ? unavailableLabels[model.unavailableReason]
      : sourceLabels.workspace
    : `${sourceLabels[model.source]}${model.unavailableReason ? ` · ${unavailableLabels[model.unavailableReason]}` : ''}`;

export function CoachSettingsSection({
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
  const api = useMemo(() => coachSettingsApi(workspaceId), [workspaceId]);
  const [query, setQuery] = useState('');
  const { load, draft, save, refreshing, readError, dirty, busy, retry, reload, update, reset, send } =
    useWorkspaceModelSettings<CoachSettings, Draft, CoachSettingsCommand>({
      api,
      accessVersion,
      draftOf: settings => ({ model: settings.modelId ?? '' }),
      mergeRefreshed: (current, refreshed) => ({
        ...current,
        models: refreshed.models,
        limitsSet: refreshed.limitsSet,
      }),
      conflictCode: 'coach-settings-revision-conflict',
      loadFallbackMessage: 'Couldn’t load Coach settings. Check your connection, then retry.',
    });

  if (load.kind !== 'ready')
    return (
      <ModelSettingsLoadState
        sectionLabel="Coach"
        settingsName="Coach settings"
        load={load}
        refreshing={refreshing}
        onRetry={retry}
      />
    );
  const settings = load.data;
  const models = new Map(settings.models.map(model => [model.id, model]));
  const defaultName = settings.deploymentModelName ? `Default (${settings.deploymentModelName})` : 'Default (no model)';
  const nameOf = (id: string) => (id === '' ? defaultName : (models.get(id)?.name ?? id));
  const saved = settings.modelId ? models.get(settings.modelId) : undefined;
  const fallbackNote = settings.deploymentModelName
    ? `Coach uses ${settings.deploymentModelName} instead.`
    : 'Coach shows only suggestions that need no model.';
  const savedProblem = saved?.unavailableReason
    ? `This model can’t be used: ${unavailableLabels[saved.unavailableReason]}. ${fallbackNote}`
    : undefined;
  const refreshFeedback = (
    <ModelSettingsRefreshFeedback
      settingsName="Coach settings"
      refreshing={refreshing}
      readError={readError}
      dirty={dirty}
      onRetry={retry}
    />
  );
  const description = 'Choose the model that writes the suggestions in each member’s Inbox.';
  if (!admin || !draft)
    return (
      <>
        {refreshFeedback}
        <FormSection title="Coach" description={description}>
          <dl className="text-sm">
            <dt className="inline text-muted-foreground">Coach model: </dt>
            <dd className="inline">{nameOf(settings.modelId ?? '')}</dd>
          </dl>
          {savedProblem && <p className="text-sm text-muted-foreground">{savedProblem}</p>}
          <p className="text-sm text-muted-foreground">Only workspace admins can change Coach settings.</p>
        </FormSection>
      </>
    );

  const needle = query.trim().toLowerCase();
  const items = [
    ...(defaultName.toLowerCase().includes(needle) ? [''] : []),
    ...[...settings.models]
      .sort((a, b) => Number(a.unavailableReason !== null) - Number(b.unavailableReason !== null))
      .filter(model => `${model.name} ${model.id} ${detailOf(model)}`.toLowerCase().includes(needle))
      .map(model => model.id),
  ];
  const helper = !settings.limitsSet
    ? 'Your operator hasn’t set Coach’s spend and size limits for this server, so no other model can be chosen yet.'
    : draft.model
      ? 'Used the next time Coach writes suggestions. If this model stops working, the default is used.'
      : settings.deploymentModelName
        ? 'Coach uses the model your operator chose.'
        : 'Your operator hasn’t chosen a model, so Coach shows only suggestions that need none.';

  return (
    <>
      <UnsavedChanges dirty={dirty} />
      {refreshFeedback}
      <Form
        label="Coach"
        disabled={busy || !writable || refreshing || !!readError}
        onSubmit={() => {
          if (busy || !writable || refreshing || readError) return;
          if (!dirty || save.kind === 'conflict') return;
          void send(
            save.kind === 'uncertain'
              ? save.command
              : {
                  requestId: crypto.randomUUID(),
                  expectedRevision: settings.revision,
                  modelId: draft.model || null,
                },
          );
        }}
      >
        <div className="grid gap-4">
          <FormSection title="Coach" description={description}>
            <Field
              id="coach-model"
              label="Coach model"
              optional
              helper={helper}
              error={draft.model === (settings.modelId ?? '') ? savedProblem : undefined}
            >
              <Combobox<string>
                value={draft.model}
                items={items}
                filter={null}
                itemToStringLabel={nameOf}
                onInputValueChange={(text, details) => setQuery(details.reason === 'input-change' ? text : '')}
                onOpenChange={open => {
                  if (!open) setQuery('');
                }}
                onValueChange={next => {
                  if (next !== null) update({ model: next });
                }}
              >
                <ComboboxInput placeholder="Search models" />
                <ComboboxContent>
                  <ComboboxEmpty>No matching models.</ComboboxEmpty>
                  <ComboboxList>
                    {(id: string) => {
                      const model = models.get(id);
                      return (
                        <ComboboxItem key={id} value={id} disabled={Boolean(model?.unavailableReason)}>
                          <span className="grid min-w-0">
                            <span className="wrap-anywhere">{nameOf(id)}</span>
                            {model && <span className="text-xs text-muted-foreground">{detailOf(model)}</span>}
                          </span>
                        </ComboboxItem>
                      );
                    }}
                  </ComboboxList>
                </ComboboxContent>
              </Combobox>
            </Field>
          </FormSection>
          <FormFooter
            dirty={dirty}
            submit={{
              label: 'Save Coach settings',
              pendingLabel: 'Saving Coach settings…',
              state: modelSettingsSubmitState({
                settingsName: 'Coach settings',
                busy,
                writable,
                refreshing,
                readError,
                conflict: save.kind === 'conflict',
              }),
            }}
            cancel={{ kind: 'reset', label: 'Discard changes', onReset: () => reset(settings) }}
          >
            <ModelSettingsSaveFeedback
              save={save}
              savedMessage="Coach settings saved."
              settingsName="Coach settings"
              onReload={reload}
            />
          </FormFooter>
        </div>
      </Form>
    </>
  );
}
