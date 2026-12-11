import { useId, useMemo, useState } from 'react';
import {
  AudiencePicker as SproutAudiencePicker,
  type AudienceOption as SproutAudienceOption,
} from '@tulipfarm/sprout/share';
import { readRecentTargets, recentTargetsStorageKey, recordRecentTarget } from '@/components/sharing/recent-targets';

export type AudienceOption = SproutAudienceOption & {
  recommended?: boolean | undefined;
};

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
  const storageKey = recentTargetsStorageKey(workspaceId);
  const [recentKeys, setRecentKeys] = useState<string[]>(() => readRecentTargets(workspaceId));
  const mergedRecentKeys = useMemo(() => {
    const seen = new Set<string>(recentKeys);
    const extras = options.filter(option => option.recommended && !seen.has(option.key)).map(option => option.key);
    return extras.length > 0 ? [...recentKeys, ...extras] : recentKeys;
  }, [options, recentKeys]);

  return (
    <SproutAudiencePicker
      id={id}
      options={options}
      storageKey={storageKey}
      recentKeys={mergedRecentKeys}
      maxRecommended={5}
      maxVisible={50}
      disabled={disabled}
      label={label}
      placeholder={placeholder}
      emptyText={emptyText}
      onSelect={option => {
        setRecentKeys(recordRecentTarget(workspaceId, option.key));
        onSelect(option);
      }}
    />
  );
}
