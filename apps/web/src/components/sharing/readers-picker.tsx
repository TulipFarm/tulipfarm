import { useMemo, useState } from 'react';
import { CloseIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { AudienceAvatar } from '@/components/sharing/audience-avatar';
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

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-medium">People with access</h4>
          {selectedRows.length > filterThreshold && (
            <div className="w-48">
              <SearchField
                label="Filter people with access"
                placeholder="Filter"
                value={filterQuery}
                onChange={setFilterQuery}
              />
            </div>
          )}
        </div>

        <ul className="space-y-1" aria-label="People with access">
          <li className="flex items-center justify-between gap-3 py-1.5">
            <div className="flex min-w-0 items-center gap-3">
              <AudienceAvatar kind="person" id="owner" name="You" />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">You</p>
              </div>
            </div>
            <span className="shrink-0 text-sm text-muted-foreground">Owner</span>
          </li>
          {visibleRows.map(row => (
            <li key={row.id} className="flex items-center justify-between gap-3 py-1.5">
              <div className="flex min-w-0 items-center gap-3">
                <AudienceAvatar kind="person" id={row.id} name={row.name} image={row.image} />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{row.name}</p>
                  {row.email && <p className="truncate text-xs text-muted-foreground">{row.email}</p>}
                </div>
              </div>
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={disabled}
                aria-label={`Remove ${row.name}`}
                onClick={() => onChange(selectedIds.filter(id => id !== row.id))}
              >
                <CloseIcon size="md" aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>

        {selectedRows.length > 0 && visibleRows.length === 0 && (
          <p className="text-sm text-muted-foreground">No people match your filter.</p>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        {selectedIds.length} {selectedIds.length === 1 ? 'reader' : 'readers'} selected, plus you.
        {atLimit ? ` Maximum ${maxReaders} readers reached.` : ''}
        {footerNote ? ` ${footerNote}` : ''}
      </p>
    </div>
  );
}
