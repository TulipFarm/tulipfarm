import { useId, useMemo, useState } from 'react';
import {
  Combobox,
  ComboboxCollection,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxSeparator,
} from '@tulipfarm/sprout/combobox';
import { AudienceAvatar } from '@/components/sharing/audience-avatar';
import { readRecentTargets, recordRecentTarget } from '@/components/sharing/recent-targets';

export type AudienceOption = {
  key: string;
  id: string;
  kind: 'person' | 'team';
  label: string;
  subtitle?: string | undefined;
  image?: string | null | undefined;
  recommended?: boolean | undefined;
};

type AudienceGroup = {
  value: string;
  items: AudienceOption[];
};

const maxRecommended = 5;
const maxVisibleOptions = 50;

function matchesOption(option: AudienceOption, needle: string): boolean {
  if (!needle) return true;
  if (option.label.toLowerCase().includes(needle)) return true;
  return Boolean(option.subtitle?.toLowerCase().includes(needle));
}

export function AudiencePicker({
  workspaceId,
  options,
  onSelect,
  disabled = false,
  label = 'Add people and teams',
  placeholder = 'Add people and teams',
  emptyText = 'No people or teams match.',
}: {
  workspaceId: string;
  options: readonly AudienceOption[];
  onSelect: (option: AudienceOption) => void;
  disabled?: boolean;
  label?: string;
  placeholder?: string;
  emptyText?: string;
}) {
  const id = useId();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [recentKeys, setRecentKeys] = useState<string[]>(() => readRecentTargets(workspaceId));

  const { groups, totalMatches, shownCount } = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matched = options.filter(option => matchesOption(option, needle));
    const recentRank = new Map(recentKeys.map((key, index) => [key, index]));

    const recommendedPool = matched
      .filter(option => option.recommended || recentRank.has(option.key))
      .sort((left, right) => {
        const leftRank = recentRank.get(left.key) ?? Number.MAX_SAFE_INTEGER;
        const rightRank = recentRank.get(right.key) ?? Number.MAX_SAFE_INTEGER;
        if (leftRank !== rightRank) return leftRank - rightRank;
        return left.label.localeCompare(right.label);
      });

    const recommended = recommendedPool.slice(0, maxRecommended);
    const recommendedKeys = new Set(recommended.map(option => option.key));
    const remaining = matched.filter(option => !recommendedKeys.has(option.key));

    let budget = maxVisibleOptions - recommended.length;
    const teams: AudienceOption[] = [];
    const people: AudienceOption[] = [];

    for (const option of remaining) {
      if (budget <= 0) break;
      if (option.kind === 'team') teams.push(option);
      else people.push(option);
      budget -= 1;
    }

    const nextGroups: AudienceGroup[] = [];
    if (recommended.length > 0) nextGroups.push({ value: 'Recommended', items: recommended });
    if (teams.length > 0) nextGroups.push({ value: 'Teams', items: teams });
    if (people.length > 0) nextGroups.push({ value: 'People', items: people });

    return {
      groups: nextGroups,
      totalMatches: matched.length,
      shownCount: recommended.length + teams.length + people.length,
    };
  }, [options, query, recentKeys]);

  const recentSet = useMemo(() => new Set(recentKeys), [recentKeys]);

  return (
    <div className="w-full">
      <Combobox<AudienceOption>
        items={groups}
        value={null}
        open={open}
        onOpenChange={setOpen}
        inputValue={query}
        onInputValueChange={(value, details) => {
          if (details.reason === 'item-press') return;
          setQuery(value);
        }}
        filter={null}
        autoHighlight
        disabled={disabled}
        itemToStringLabel={option => option?.label ?? ''}
        onValueChange={option => {
          if (!option) return;
          setRecentKeys(recordRecentTarget(workspaceId, option.key));
          setQuery('');
          setOpen(false);
          onSelect(option);
        }}
      >
        <ComboboxInput
          id={id}
          aria-label={label}
          placeholder={placeholder}
          disabled={disabled}
          showClear={query.length > 0}
          onClick={() => {
            if (!disabled) setOpen(true);
          }}
        />
        <ComboboxContent>
          <ComboboxEmpty>{emptyText}</ComboboxEmpty>
          <ComboboxList>
            {(group: AudienceGroup, index: number) => (
              <ComboboxGroup key={group.value} items={group.items}>
                {index > 0 && <ComboboxSeparator />}
                <ComboboxLabel>{group.value}</ComboboxLabel>
                <ComboboxCollection>
                  {(option: AudienceOption) => {
                    const meta = option.kind === 'team' ? 'Team' : (option.subtitle ?? 'Person');
                    const hint =
                      group.value === 'Recommended' && recentSet.has(option.key) ? `Recently shared · ${meta}` : meta;
                    return (
                      <ComboboxItem key={option.key} value={option}>
                        <span className="flex min-w-0 items-center gap-2.5">
                          <AudienceAvatar
                            kind={option.kind}
                            id={option.id}
                            name={option.label}
                            image={option.image}
                            size="sm"
                          />
                          <span className="flex min-w-0 flex-col">
                            <span className="truncate">{option.label}</span>
                            <span className="truncate text-xs text-muted-foreground">{hint}</span>
                          </span>
                        </span>
                      </ComboboxItem>
                    );
                  }}
                </ComboboxCollection>
              </ComboboxGroup>
            )}
          </ComboboxList>
          {totalMatches > shownCount && (
            <p className="border-t px-2.5 py-1.5 text-xs text-muted-foreground">
              Showing {shownCount} of {totalMatches} matches. Type to narrow.
            </p>
          )}
        </ComboboxContent>
      </Combobox>
    </div>
  );
}
