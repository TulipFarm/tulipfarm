import { GlobeIcon, LockIcon } from '@tulipfarm/icons';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';

export type GeneralAccessMode = 'restricted' | 'workspace';

export function GeneralAccess({
  value = 'restricted',
  onChange,
  disabled = false,
  restrictedLabel = 'Restricted',
  restrictedDescription = 'Only people and teams with access can use this',
  workspaceLabel = 'Everyone in workspace',
  workspaceDescription = 'Anyone in this workspace can use this',
  roleLabel,
  heading = 'General access',
}: {
  value?: GeneralAccessMode;
  onChange?: ((next: GeneralAccessMode) => void) | undefined;
  disabled?: boolean;
  restrictedLabel?: string;
  restrictedDescription?: string;
  workspaceLabel?: string;
  workspaceDescription?: string;
  roleLabel?: string | undefined;
  heading?: string;
}) {
  const isWorkspace = value === 'workspace';
  const label = isWorkspace ? workspaceLabel : restrictedLabel;
  const description = isWorkspace ? workspaceDescription : restrictedDescription;

  return (
    <div className="space-y-2">
      <h4 className="text-sm font-medium">{heading}</h4>
      <div className="flex items-center justify-between gap-3 py-1">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
            {isWorkspace ? <GlobeIcon size="md" aria-hidden="true" /> : <LockIcon size="md" aria-hidden="true" />}
          </div>
          <div className="min-w-0 space-y-0.5">
            {onChange ? (
              <div className="w-fit">
                <Select
                  value={value}
                  disabled={disabled}
                  onValueChange={next => {
                    if (next === 'restricted' || next === 'workspace') onChange(next);
                  }}
                >
                  <SelectTrigger size="sm" aria-label={heading}>
                    <SelectValue>{label}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="restricted">{restrictedLabel}</SelectItem>
                    <SelectItem value="workspace">{workspaceLabel}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            ) : (
              <p className="text-sm font-medium">{label}</p>
            )}
            <p className="text-xs text-muted-foreground">{description}</p>
          </div>
        </div>
        {isWorkspace && roleLabel && <span className="shrink-0 text-sm text-muted-foreground">{roleLabel}</span>}
      </div>
    </div>
  );
}
