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
import { codingAgentLabels } from '@tulipfarm/agents/coding-run-contracts';
import { codingAgentOfModel, type CodingModelChoice } from '@tulipfarm/agents/coding-settings-contracts';
import { UnsavedChanges } from '@/features/tables/feedback';
import { codingSettingsApi, type CodingSettings, type CodingSettingsCommand } from './coding-settings-api';
import {
  ModelSettingsLoadState,
  ModelSettingsRefreshFeedback,
  ModelSettingsSaveFeedback,
  modelSettingsSubmitState,
  useWorkspaceModelSettings,
} from './settings-section';

type Draft = { model: string };

const noDefault = 'No default';
const sourceLabels: Record<CodingModelChoice['source'], string> = {
  workspace: 'Workspace model',
  subscription: 'Coding plan',
  byok: 'API key',
};
const unavailableLabels: Record<NonNullable<CodingModelChoice['unavailableReason']>, string> = {
  'turned-off': 'Turned off in Access',
  'private-endpoint': 'Needs a public HTTPS address on port 443',
  'unsupported-provider': 'Can’t be used for coding',
};
const detailOf = (model: CodingModelChoice) =>
  model.unavailableReason
    ? unavailableLabels[model.unavailableReason]
    : `${sourceLabels[model.source]} · ${codingAgentLabels[model.agent]}`;

export function CodingSettingsSection({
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
  const api = useMemo(() => codingSettingsApi(workspaceId), [workspaceId]);
  const [query, setQuery] = useState('');
  const { load, draft, save, refreshing, readError, dirty, busy, retry, reload, update, reset, send } =
    useWorkspaceModelSettings<CodingSettings, Draft, CodingSettingsCommand>({
      api,
      accessVersion,
      draftOf: settings => ({ model: settings.defaultModelId ?? '' }),
      mergeRefreshed: (current, refreshed) => ({ ...current, models: refreshed.models }),
      conflictCode: 'coding-settings-revision-conflict',
      loadFallbackMessage: 'Couldn’t load coding settings. Check your connection, then retry.',
    });

  if (load.kind !== 'ready')
    return (
      <ModelSettingsLoadState
        sectionLabel="Coding"
        settingsName="coding settings"
        load={load}
        refreshing={refreshing}
        onRetry={retry}
      />
    );
  const settings = load.data;
  const models = new Map(settings.models.map(model => [model.id, model]));
  const nameOf = (id: string) =>
    id === ''
      ? noDefault
      : (models.get(id)?.name ?? (id === settings.defaultModelId ? settings.defaultModelName : null) ?? id);
  const refreshFeedback = (
    <ModelSettingsRefreshFeedback
      settingsName="coding settings"
      refreshing={refreshing}
      readError={readError}
      dirty={dirty}
      onRetry={retry}
    />
  );
  const description =
    'Choose the model that writes code in chats, tasks, workflows, code sessions, and app building. A model named in the request or chosen in a member’s Settings → Code is used first.';
  if (!admin || !draft)
    return (
      <>
        {refreshFeedback}
        <FormSection title="Coding" description={description}>
          <dl className="text-sm">
            <dt className="inline text-muted-foreground">Default coding model: </dt>
            <dd className="inline">
              {settings.defaultModelName ?? noDefault}
              {settings.defaultAgent ? ` · ${codingAgentLabels[settings.defaultAgent]}` : ''}
            </dd>
          </dl>
          <p className="text-sm text-muted-foreground">Only workspace admins can change coding settings.</p>
        </FormSection>
      </>
    );

  const needle = query.trim().toLowerCase();
  const matching = [...settings.models]
    .sort((a, b) => Number(a.unavailableReason !== null) - Number(b.unavailableReason !== null))
    .filter(model => `${model.name} ${model.id} ${detailOf(model)}`.toLowerCase().includes(needle))
    .map(model => model.id);
  const items = [
    ...(noDefault.toLowerCase().includes(needle) ? [''] : []),
    ...(draft.model && !models.has(draft.model) && nameOf(draft.model).toLowerCase().includes(needle)
      ? [draft.model]
      : []),
    ...matching,
  ];
  const chosen = models.get(draft.model);
  const helper = !draft.model
    ? 'Each member’s first available coding plan is used, then Pi.'
    : chosen?.source === 'workspace'
      ? `Runs with ${codingAgentLabels.pi} for every member.`
      : `Runs with ${codingAgentLabels[codingAgentOfModel(draft.model)]} on each member’s own or shared ${
          codingAgentOfModel(draft.model) === 'pi' ? 'key' : 'plan'
        }. Members without one use their next available coding agent.`;

  return (
    <>
      <UnsavedChanges dirty={dirty} />
      {refreshFeedback}
      <Form
        label="Coding"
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
                  defaultModelId: draft.model || null,
                },
          );
        }}
      >
        <div className="grid gap-4">
          <FormSection title="Coding" description={description}>
            <Field
              id="default-coding-model"
              label="Default coding model"
              optional
              helper={helper}
              error={
                draft.model && draft.model === settings.defaultModelId && chosen?.unavailableReason
                  ? `This model can’t be used: ${unavailableLabels[chosen.unavailableReason].toLowerCase()}. Choose another.`
                  : undefined
              }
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
              label: 'Save coding settings',
              pendingLabel: 'Saving coding settings…',
              state: modelSettingsSubmitState({
                settingsName: 'coding settings',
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
              savedMessage="Coding settings saved."
              settingsName="coding settings"
              onReload={reload}
            />
          </FormFooter>
        </div>
      </Form>
    </>
  );
}
