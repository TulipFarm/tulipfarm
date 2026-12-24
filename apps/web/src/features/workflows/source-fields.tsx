import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { providerResourceResultSchema, type ProviderResourceInput } from '@tulipfarm/workflows/contracts';
import { Button } from '@tulipfarm/sprout/button';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@tulipfarm/sprout/combobox';
import { ChoiceGroup, Field } from '@tulipfarm/sprout/field';
import { Input } from '@tulipfarm/sprout/input';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { workflowRequest, WorkflowRequestError } from './api';
import { providerFieldHelp, type ProviderField } from './provider-fields';
import { sourceFailure, type ProviderSource } from './source-catalog';

type Choice = { value: string; label: string };
type Resource = ProviderResourceInput['resource'];
type ResourceDetail = {
  field: Resource;
  label: string;
  parent?: { field: Resource; label: string };
};

const resources: Record<ProviderSource['provider'], ResourceDetail[]> = {
  sheets: [{ field: 'spreadsheetId', label: 'Spreadsheet' }],
  slack: [
    { field: 'teamId', label: 'Slack workspace' },
    { field: 'channelId', label: 'Conversation', parent: { field: 'teamId', label: 'Slack workspace' } },
  ],
  notion: [{ field: 'dataSourceId', label: 'Database' }],
  gmail: [
    { field: 'emailAddress', label: 'Gmail account' },
    { field: 'labelId', label: 'Label', parent: { field: 'emailAddress', label: 'Gmail account' } },
  ],
  forms: [{ field: 'formId', label: 'Form' }],
  jira: [
    { field: 'cloudId', label: 'Jira site' },
    { field: 'projectKey', label: 'Project', parent: { field: 'cloudId', label: 'Jira site' } },
  ],
  hubspot: [{ field: 'portalId', label: 'HubSpot account' }],
};
const valueOf = (source: ProviderSource, field: Resource) =>
  field in source ? String(source[field as keyof ProviderSource]) : '';
const inSentence = (label: string) =>
  /^(Slack|Gmail|Jira|HubSpot)/.test(label) ? label : `${label[0]!.toLowerCase()}${label.slice(1)}`;

function ChoicePicker({
  choices,
  value,
  onChange,
}: {
  choices: Choice[];
  value: string;
  onChange: (value: string) => void;
}) {
  const labels = new Map(choices.map(choice => [choice.value, choice.label]));
  return (
    <Combobox<string>
      items={choices.map(choice => choice.value)}
      value={value || null}
      itemToStringLabel={item => labels.get(item) ?? item}
      onValueChange={item => item && onChange(item)}
    >
      <ComboboxInput placeholder="Search" />
      <ComboboxContent>
        <ComboboxEmpty>Nothing matches.</ComboboxEmpty>
        <ComboboxList>
          {(item: string) => (
            <ComboboxItem key={item} value={item}>
              {labels.get(item) ?? item}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

function ResourceField({
  workspaceId,
  source,
  detail,
  token,
  error,
  onChange,
}: {
  workspaceId: string;
  source: ProviderSource;
  detail: ResourceDetail;
  token: string;
  error: string | undefined;
  onChange: (value: string) => void;
}) {
  const [list, setList] = useState<{ choices: Choice[]; nextCursor: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState('');
  const request = useRef<AbortController | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const choosing = Boolean(list?.choices.length || list?.nextCursor);
  const wasChoosing = useRef(choosing);
  useEffect(() => () => request.current?.abort(), []);
  useLayoutEffect(() => {
    if (wasChoosing.current === choosing) return;
    wasChoosing.current = choosing;
    container.current?.querySelector('input')?.focus();
  }, [choosing]);
  const value = valueOf(source, detail.field);
  const noun = inSentence(detail.label);
  const parentId = detail.parent && valueOf(source, detail.parent.field);
  const missing = !token
    ? 'Paste the access token first.'
    : detail.parent && !parentId
      ? `Fill in the ${inSentence(detail.parent.label)} first.`
      : null;
  async function load(cursor: string | null) {
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setLoading(true);
    setFailed('');
    try {
      const page = providerResourceResultSchema.parse(
        await workflowRequest(
          `/workspaces/${workspaceId}/workflows/provider-integrations/resources`,
          'POST',
          {
            provider: source.provider,
            token,
            resource: detail.field,
            ...(parentId ? { parentId } : {}),
            ...(source.provider === 'slack' ? { conversation: source.conversation } : {}),
            ...(cursor ? { cursor } : {}),
          },
          controller.signal,
        ),
      );
      if (controller.signal.aborted) return;
      setList(current => ({
        choices: [...(cursor ? (current?.choices ?? []) : []), ...page.items],
        nextCursor: page.nextCursor,
      }));
    } catch (failure) {
      if (controller.signal.aborted) return;
      setFailed(
        failure instanceof WorkflowRequestError && failure.status < 500
          ? sourceFailure(failure)
          : 'The list couldn’t load. Try again, or type it in.',
      );
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  return (
    <div ref={container} className="space-y-2">
      <Field
        label={detail.label}
        required
        helper={choosing ? undefined : providerFieldHelp[detail.field]}
        error={error}
      >
        {list && choosing ? (
          <ChoicePicker choices={list.choices} value={value} onChange={onChange} />
        ) : (
          <Input value={value} autoComplete="off" onChange={event => onChange(event.target.value)} />
        )}
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        {list && choosing ? (
          <>
            {list.nextCursor && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading}
                aria-busy={loading}
                onClick={() => void load(list.nextCursor)}
              >
                {loading && <Spinner aria-hidden="true" />}
                Load more
              </Button>
            )}
            <Button type="button" variant="ghost" size="sm" onClick={() => setList(null)}>
              Type it in instead
            </Button>
          </>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            state={
              missing
                ? { kind: 'blocked', reason: missing }
                : loading
                  ? { kind: 'blocked', reason: 'Loading the list.' }
                  : { kind: 'ready' }
            }
            aria-busy={loading}
            onClick={() => void load(null)}
          >
            {loading && <Spinner aria-hidden="true" />}
            Choose {noun} from a list
          </Button>
        )}
      </div>
      {list && !choosing && (
        <p role="status" className="text-sm text-muted-foreground">
          This token can’t see any. Type it in, or check what the token is allowed to read.
        </p>
      )}
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          {failed}
        </p>
      )}
    </div>
  );
}

export function SourceFields({
  workspaceId,
  source,
  token,
  issues,
  onChange,
}: {
  workspaceId: string;
  source: ProviderSource;
  token: string;
  issues: Partial<Record<ProviderField, string>>;
  onChange: (source: ProviderSource) => void;
}) {
  function pick(field: Resource, value: string) {
    const child = resources[source.provider].find(detail => detail.parent?.field === field);
    onChange({ ...source, [field]: value, ...(child ? { [child.field]: '' } : {}) } as ProviderSource);
  }
  return (
    <>
      {source.provider === 'slack' && (
        <ChoiceGroup
          type="radio"
          legend="Kind of conversation"
          required
          value={source.conversation}
          options={[
            { value: 'public', label: 'Public channel' },
            { value: 'direct', label: 'Direct message' },
          ]}
          onValueChange={conversation => onChange({ ...source, conversation, channelId: '' })}
        />
      )}
      {resources[source.provider].map(detail => (
        <ResourceField
          key={[
            source.provider,
            detail.field,
            token,
            detail.parent ? valueOf(source, detail.parent.field) : '',
            source.provider === 'slack' ? source.conversation : '',
          ].join('|')}
          workspaceId={workspaceId}
          source={source}
          detail={detail}
          token={token}
          error={issues[detail.field]}
          onChange={value => pick(detail.field, value)}
        />
      ))}
      {source.provider === 'sheets' && (
        <>
          <Field label="Cells to read" required helper={providerFieldHelp.range} error={issues.range}>
            <Input value={source.range} onChange={event => onChange({ ...source, range: event.target.value })} />
          </Field>
          <Field
            label="Column that never repeats"
            required
            helper={providerFieldHelp.keyColumn}
            error={issues.keyColumn}
          >
            <Input
              type="number"
              min={0}
              max={99}
              value={Number.isNaN(source.keyColumn) ? '' : source.keyColumn}
              onChange={event => onChange({ ...source, keyColumn: event.target.valueAsNumber })}
            />
          </Field>
        </>
      )}
      {source.provider === 'hubspot' && (
        <ChoiceGroup
          type="radio"
          legend="Records to watch"
          required
          layout="columns"
          value={source.objectType}
          options={[
            { value: 'contacts', label: 'Contacts' },
            { value: 'companies', label: 'Companies' },
            { value: 'deals', label: 'Deals' },
            { value: 'tickets', label: 'Tickets' },
          ]}
          onValueChange={objectType => onChange({ ...source, objectType })}
        />
      )}
    </>
  );
}
