import type { HelloBlueprint } from '@tulipfarm/agents/onboarding-helper';
import { PlugIcon } from '@tulipfarm/icons';
import { BrandIcon, type Brand } from '@tulipfarm/sprout/brand-icon';
import { integrations } from '@/features/integrations/catalog';

const defaultApprovalNote = 'Agents ask before they send, share or delete. You can change this in Settings.';

const aliasBrands: Record<string, Brand> = {
  calendar: 'google-calendar',
  drive: 'google-drive',
  sheets: 'google-sheets',
  docs: 'google-docs',
  slides: 'google-slides',
  email: 'gmail',
  openai: 'openai',
};

function brandFor(appName: string): Brand | null {
  const normalized = appName.trim().toLowerCase();
  const direct = integrations.find(
    item => item.id === normalized || item.name.toLowerCase() === normalized || item.brand === normalized,
  );
  if (direct) return direct.brand;
  for (const [alias, brand] of Object.entries(aliasBrands)) {
    if (normalized === alias || normalized.includes(alias)) return brand;
  }
  const partial = integrations.find(
    item => normalized.includes(item.name.toLowerCase()) || item.name.toLowerCase().includes(normalized),
  );
  return partial?.brand ?? null;
}

export function HelloBlueprintCard({ blueprint, superseded }: { blueprint: HelloBlueprint; superseded: boolean }) {
  return (
    <div className={superseded ? 'space-y-1.5 opacity-60' : 'space-y-1.5'}>
      <div className="flex flex-wrap items-center gap-1.5" aria-label="Suggested tools">
        {blueprint.connections.map(connection => {
          const brand = brandFor(connection.app);
          return (
            <span
              key={`${connection.app}:${connection.where}`}
              className="inline-flex items-center gap-1.5 rounded-full border bg-muted/35 px-2.5 py-1 text-xs font-medium text-foreground"
            >
              {brand ? (
                <BrandIcon brand={brand} size="inline" />
              ) : (
                <PlugIcon size="xs" aria-hidden="true" className="text-muted-foreground" />
              )}
              <span>{connection.app}</span>
            </span>
          );
        })}
      </div>
      <p className="text-xs text-muted-foreground">{blueprint.approval ?? defaultApprovalNote}</p>
    </div>
  );
}
