import { useMemo, useState } from 'react';
import { CloseIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { AccessList, AccessListRow } from '@tulipfarm/sprout/share';
import { AudiencePicker, type AudienceOption } from '@/components/sharing/audience-picker';

export type ReaderCandidate = {
  id: string;
  name: string;
  email: string;
  image?: string | null | undefined;
};

const filterThreshold = 5;

export function ReadersPicker({
  workspaceId = 'default',
  candidates,
  selectedIds,
  onChange,
  disabled = false,
  maxReaders = 100,
  footerNote,
}: {
  workspaceId?: string;
  candidates: readonly ReaderCandidate[];
  selectedIds: readonly string[];
  onChange: (nextIds: string[]) => void;
  disabled?: boolean;
  maxReaders?: number;
  footerNote?: string;
}) {
  const [filterQuery, setFilterQuery] = useState('');
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const atLimit = selectedIds.length >= maxReaders;

  const pickerOptions = useMemo<AudienceOption[]>(() => {
    return candidates
      .filter(member => !selectedSet.has(member.id))
      .map(member => ({
        key: `person:${member.id}`,
        id: member.id,
        kind: 'person',
        label: member.name || member.email,
        subtitle: member.name ? member.email : undefined,
        image: member.image,
      }));
  }, [candidates, selectedSet]);

  const selectedRows = useMemo(() => {
    const map = new Map(candidates.map(member => [member.id, member]));
    return selectedIds.map(id => {
      const member = map.get(id);
      return {
        id,
        name: member?.name || member?.email || 'Workspace member',
        email: member?.name ? member.email : '',
        image: member?.image ?? null,
      };
    });
  }, [candidates, selectedIds]);

  const visibleRows = useMemo(() => {
    const needle = filterQuery.trim().toLowerCase();
    if (!needle) return selectedRows;
    return selectedRows.filter(
      row => row.name.toLowerCase().includes(needle) || row.email.toLowerCase().includes(needle),
    );
  }, [filterQuery, selectedRows]);

  if (!candidates.length) {
    return <p className="text-sm text-muted-foreground">No other current workspace members are available.</p>;
  }

  return (
    <div className="space-y-4">
      {pickerOptions.length > 0 && !atLimit && (
        <AudiencePicker
          workspaceId={workspaceId}
          options={pickerOptions}
          onSelect={option => {
            if (!selectedSet.has(option.id) && selectedIds.length < maxReaders) {
              onChange([...selectedIds, option.id]);
            }
          }}
          disabled={disabled}
          label="Add people"
          placeholder="Add people"
        />
      )}

      <AccessList
        title="People with access"
        count={selectedRows.length + 1}
        filterQuery={filterQuery}
        onFilterQueryChange={setFilterQuery}
        filterThreshold={filterThreshold + 1}
        filterLabel="Filter people with access"
        filterPlaceholder="Filter"
      >
        <AccessListRow
          kind="person"
          entityId="owner"
          name="You"
          action={<span className="text-sm text-muted-foreground">Owner</span>}
        />
        {visibleRows.map(row => (
          <AccessListRow
            key={row.id}
            kind="person"
            entityId={row.id}
            name={row.name}
            subtitle={row.email}
            image={row.image}
            action={
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={disabled}
                aria-label={`Remove ${row.name}`}
                onClick={() => onChange(selectedIds.filter(id => id !== row.id))}
              >
                <CloseIcon size="md" aria-hidden="true" />
              </Button>
            }
          />
        ))}
      </AccessList>

      {selectedRows.length > 0 && visibleRows.length === 0 && (
        <p className="text-sm text-muted-foreground">No people match your filter.</p>
      )}

      <p className="text-xs text-muted-foreground">
        {selectedIds.length} {selectedIds.length === 1 ? 'reader' : 'readers'} selected, plus you.
        {atLimit ? ` Maximum ${maxReaders} readers reached.` : ''}
        {footerNote ? ` ${footerNote}` : ''}
      </p>
    </div>
  );
}
