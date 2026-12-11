import { useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { workspaceMemberFields, workspaceMemberLabel } from '@tulipfarm/tables/workspace-members';
import { Button } from '@tulipfarm/sprout/button';
import { Field } from '@tulipfarm/sprout/field';
import { AudiencePicker, type AudienceOption } from '@tulipfarm/sprout/share';
import { recentTargetsStorageKey } from '@/components/sharing/recent-targets';
import { useCursorPages } from '@/lib/use-cursor-pages';
import { tableApi, type TableDefinition } from './api';
import { TableRead } from './feedback';
import { useMemberDirectory, useTableQueryResult, useTableRowsById } from './hooks';
import { useDebouncedValue } from './references';

type Props = {
  workspaceId: string;
  workspaceSlug: string;
  id: string;
  value: string;
  onChange: (id: string) => void;
  disabled: boolean;
  error?: string | undefined;
  helper?: string | undefined;
};

export function WorkspaceMemberPicker(props: Props) {
  const read = useMemberDirectory(props.workspaceId);
  return (
    <TableRead state={read.state} refresh={read.refresh}>
      {data => (
        <MemberChoices
          workspaceId={props.workspaceId}
          workspaceSlug={props.workspaceSlug}
          id={props.id}
          value={props.value}
          onChange={props.onChange}
          error={props.error}
          helper={props.helper}
          disabled={props.disabled || read.state.kind !== 'ready' || !!read.state.error || read.state.refreshing}
          table={{ id: data.tableId, revision: data.revision }}
        />
      )}
    </TableRead>
  );
}

function MemberChoices({
  workspaceId,
  workspaceSlug,
  id,
  value,
  onChange,
  disabled,
  error,
  helper = 'Choose the person this invitation grants access to. Email alone never links a member.',
  table,
}: Props & { table: Pick<TableDefinition, 'id' | 'revision'> }) {
  const api = useMemo(() => tableApi(workspaceId), [workspaceId]);
  const [term, setTerm] = useState('');
  const search = useDebouncedValue(term.trim());
  const pages = useCursorPages(`${table.revision}/${search}`);
  const read = useTableQueryResult(api, table, {
    query: {
      version: 2,
      mode: 'rows',
      where: null,
      sort: [{ fieldId: workspaceMemberFields.name, direction: 'asc' }],
      limit: 50,
      ...(search ? { search } : {}),
      ...(pages.after ? { after: pages.after } : {}),
    },
  });
  const selected = useTableRowsById(api, table, value ? [value] : []);
  const current = selected.state.kind === 'ready' ? selected.state.data[0] : undefined;
  const currentEmail = current?.values[workspaceMemberFields.contactEmail];
  const selectedOption = useMemo<AudienceOption | null>(() => {
    if (!value) return null;
    if (current) {
      return {
        key: `person:${current.id}`,
        kind: 'person',
        id: current.id,
        label: workspaceMemberLabel(current.values),
        subtitle: currentEmail?.kind === 'text' ? currentEmail.value : undefined,
      };
    }
    return {
      key: `person:${value}`,
      kind: 'person',
      id: value,
      label: selected.state.kind === 'loading' ? 'Loading member…' : 'Selected member unavailable',
    };
  }, [current, currentEmail, selected.state.kind, value]);

  const data = read.state.kind === 'ready' && read.state.data.mode === 'rows' ? read.state.data : null;
  const options = useMemo<AudienceOption[]>(() => {
    const records = data?.records ?? [];
    const mapped: AudienceOption[] = records.map(record => {
      const email = record.values[workspaceMemberFields.contactEmail];
      return {
        key: `person:${record.id}`,
        kind: 'person',
        id: record.id,
        label: workspaceMemberLabel(record.values),
        subtitle: email?.kind === 'text' ? email.value : undefined,
      };
    });
    if (selectedOption && !mapped.some(item => item.id === selectedOption.id)) {
      return [selectedOption, ...mapped];
    }
    return mapped;
  }, [data?.records, selectedOption]);

  const loading = read.state.kind === 'loading' || (read.state.kind === 'ready' && read.state.refreshing);
  const locked = disabled || read.state.kind === 'error';
  const emptyText = search
    ? 'No members match this search. Clear it or try another name.'
    : 'No member rows are ready on this page.';

  return (
    <div className="space-y-2">
      <Field id={id} label="Workspace member" required disabled={disabled} error={error} helper={helper}>
        <AudiencePicker
          id={id}
          label="Workspace member"
          placeholder="Search workspace members…"
          emptyText={emptyText}
          loadingText="Searching members…"
          options={options}
          value={selectedOption}
          storageKey={recentTargetsStorageKey(workspaceId)}
          maxRecommended={3}
          maxVisible={50}
          loading={loading}
          disabled={locked}
          onQueryChange={setTerm}
          onChange={option => onChange(option?.id ?? '')}
        />
      </Field>
      <TableRead state={read.state} refresh={read.refresh}>
        {result =>
          result.mode !== 'rows' ? (
            <p role="alert" className="text-sm text-destructive">
              The member list changed.{' '}
              <Button variant="link" size="sm" onClick={pages.first}>
                Load first page
              </Button>
            </p>
          ) : null
        }
      </TableRead>
      {value && selected.state.kind !== 'ready' && selected.state.kind !== 'loading' && (
        <Button variant="outline" size="sm" onClick={() => void selected.refresh()}>
          Retry selected member
        </Button>
      )}
      {(pages.after || data?.nextCursor) && (
        <div className="flex gap-2">
          <Button variant="outline" size="sm" disabled={locked || !pages.after} onClick={pages.previous}>
            Previous members
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={locked || !data?.nextCursor}
            onClick={() => {
              if (data?.nextCursor) pages.next(data.nextCursor);
            }}
          >
            Next members
          </Button>
        </div>
      )}
      <p className="text-sm text-muted-foreground">
        Not listed?{' '}
        <Button
          variant="link"
          size="sm"
          nativeButton={false}
          render={<Link to="/$workspaceSlug/members" params={{ workspaceSlug }} />}
        >
          Add them on Members first
        </Button>
      </p>
    </div>
  );
}
