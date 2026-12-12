import { useMemo } from 'react';
import { CheckboxField, Field } from '@tulipfarm/sprout/field';
import { Form, FormFooter, FormSection } from '@tulipfarm/sprout/form';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { UnsavedChanges } from '@/features/tables/feedback';
import { imageSettingsApi, type ImageSettings, type ImageSettingsCommand } from './image-settings-api';
import {
  ModelSettingsLoadState,
  ModelSettingsRefreshFeedback,
  ModelSettingsSaveFeedback,
  modelSettingsSubmitState,
  useWorkspaceModelSettings,
} from './settings-section';

type Draft = { recognition: string; image: string; generation: boolean };

const draftOf = (settings: ImageSettings): Draft => ({
  recognition: settings.recognitionFamilyId ?? '',
  image: settings.defaultImageModelId ?? '',
  generation: settings.generationEnabled,
});

export function ImageSettingsSection({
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
  const api = useMemo(() => imageSettingsApi(workspaceId), [workspaceId]);
  const { load, draft, save, refreshing, readError, dirty, busy, retry, reload, update, reset, send } =
    useWorkspaceModelSettings<ImageSettings, Draft, ImageSettingsCommand>({
      api,
      accessVersion,
      draftOf,
      mergeRefreshed: (current, refreshed) => ({
        ...current,
        recognitionFamilies: refreshed.recognitionFamilies,
        imageModels: refreshed.imageModels,
      }),
      conflictCode: 'image-settings-revision-conflict',
      loadFallbackMessage: 'Couldn’t load image settings. Check your connection, then retry.',
    });

  if (load.kind !== 'ready')
    return (
      <ModelSettingsLoadState
        sectionLabel="Images"
        settingsName="image settings"
        load={load}
        refreshing={refreshing}
        onRetry={retry}
      />
    );
  const settings = load.data;
  const recognitionName = (id: string | null) =>
    settings.recognitionFamilies.find(family => family.id === id)?.name ?? id;
  const imageName = (id: string | null) => settings.imageModels.find(image => image.id === id)?.name ?? id;
  const defaultLabel = (saved: string | null, name: string | null) =>
    saved ? 'Catalog default' : name ? `Default (${name})` : 'Default (none available)';
  const recognitionDefault = defaultLabel(
    settings.recognitionFamilyId,
    recognitionName(settings.effective.recognitionFamilyId),
  );
  const imageDefault = defaultLabel(settings.defaultImageModelId, imageName(settings.effective.defaultImageModelId));
  const unavailable = (chosen: string | null, effective: string | null) => chosen !== null && effective === null;
  const refreshFeedback = (
    <ModelSettingsRefreshFeedback
      settingsName="image settings"
      refreshing={refreshing}
      readError={readError}
      dirty={dirty}
      onRetry={retry}
    />
  );
  const description =
    'Choose the model that reads attached images and the model that creates images. Applies to every chat and agent in this workspace.';
  if (!admin || !draft)
    return (
      <>
        {refreshFeedback}
        <FormSection title="Images" description={description}>
          <dl className="grid gap-2 text-sm">
            <div>
              <dt className="inline text-muted-foreground">Reads images: </dt>
              <dd className="inline">
                {recognitionName(settings.effective.recognitionFamilyId) ?? 'No model available'}
              </dd>
            </div>
            <div>
              <dt className="inline text-muted-foreground">Creates images: </dt>
              <dd className="inline">
                {settings.generationEnabled
                  ? (imageName(settings.effective.defaultImageModelId) ?? 'No model available')
                  : 'Off'}
              </dd>
            </div>
          </dl>
          <p className="text-sm text-muted-foreground">Only workspace admins can change image settings.</p>
        </FormSection>
      </>
    );

  const command = (): ImageSettingsCommand => ({
    requestId: crypto.randomUUID(),
    expectedRevision: settings.revision,
    recognitionFamilyId: draft.recognition || null,
    defaultImageModelId: draft.image || null,
    generationEnabled: draft.generation,
  });

  return (
    <>
      <UnsavedChanges dirty={dirty} />
      {refreshFeedback}
      <Form
        label="Images"
        disabled={busy || !writable || refreshing || !!readError}
        onSubmit={() => {
          if (busy || !writable || refreshing || readError) return;
          if (!dirty || save.kind === 'conflict') return;
          void send(save.kind === 'uncertain' ? save.command : command());
        }}
      >
        <div className="grid gap-4">
          <FormSection title="Images" description={description}>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field
                id="image-recognition-model"
                label="Model that reads images"
                optional
                helper="Describes attached images and images inside files for models that can’t read them."
                error={
                  unavailable(settings.recognitionFamilyId, settings.effective.recognitionFamilyId) &&
                  draft.recognition === settings.recognitionFamilyId
                    ? 'This model is unavailable, so images are not read. Choose another.'
                    : undefined
                }
              >
                <Select value={draft.recognition} onValueChange={value => update({ recognition: value ?? '' })}>
                  <SelectTrigger width="full">
                    <SelectValue>
                      {draft.recognition ? recognitionName(draft.recognition) : recognitionDefault}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">{recognitionDefault}</SelectItem>
                    {settings.recognitionFamilies.map(family => (
                      <SelectItem key={family.id} value={family.id} disabled={!family.enabled}>
                        {family.name}
                        {family.enabled ? '' : ' (unavailable)'}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field
                id="image-default-model"
                label="Default image model"
                optional
                helper="Creates images for models that don’t have their own image model."
                error={
                  unavailable(settings.defaultImageModelId, settings.effective.defaultImageModelId) &&
                  draft.image === settings.defaultImageModelId
                    ? 'This image model is unavailable, so images can’t be created with it. Choose another.'
                    : undefined
                }
              >
                <Select value={draft.image} onValueChange={value => update({ image: value ?? '' })}>
                  <SelectTrigger width="full">
                    <SelectValue>{draft.image ? imageName(draft.image) : imageDefault}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">{imageDefault}</SelectItem>
                    {settings.imageModels.map(image => (
                      <SelectItem key={image.id} value={image.id} disabled={!image.enabled}>
                        {image.name}
                        {image.enabled ? '' : ' (unavailable)'}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            </div>
            <CheckboxField
              id="image-generation"
              label="Create images"
              helper="Lets chats and agents create and edit images. Turning this off doesn’t remove images already created."
              checked={draft.generation}
              onCheckedChange={generation => update({ generation })}
            />
          </FormSection>
          <FormFooter
            dirty={dirty}
            note="A model never switches to another image model on its own."
            submit={{
              label: 'Save image settings',
              pendingLabel: 'Saving image settings…',
              state: modelSettingsSubmitState({
                settingsName: 'image settings',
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
              onReset: () => reset(settings),
            }}
          >
            <ModelSettingsSaveFeedback
              save={save}
              savedMessage="Image settings saved."
              settingsName="image settings"
              onReload={reload}
            />
          </FormFooter>
        </div>
      </Form>
    </>
  );
}
