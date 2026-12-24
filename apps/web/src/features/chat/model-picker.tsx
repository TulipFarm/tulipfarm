import { Fragment, type ReactNode } from 'react';
import { ChevronDownIcon, CoinsIcon, KeyIcon } from '@tulipfarm/icons';
import { BrandIcon, type Brand } from '@tulipfarm/sprout/brand-icon';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { InputGroupButton } from '@tulipfarm/sprout/input-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@tulipfarm/sprout/tooltip';
import type { PlanProvider } from '@/features/models/chatgpt-plan-api';
import type { ComposerModel } from './composer';
import { planUsageStatus } from './plan-usage';
import type { PlanAccountChoice } from './plan-account';

export type ModelSource = PlanProvider | 'credits';

const sourceOrder: readonly ModelSource[] = [
  'chatgpt',
  'claude',
  'copilot',
  'byok-anthropic',
  'byok-openai',
  'byok-google',
  'byok-xai',
  'byok-openai-compatible',
  'credits',
];

const sources: Record<ModelSource, { name: string; hint: string; brand: Brand | null }> = {
  chatgpt: { name: 'ChatGPT plan', hint: 'Counts toward your plan', brand: 'openai' },
  claude: { name: 'Claude plan', hint: 'Counts toward your plan', brand: 'claude' },
  copilot: { name: 'GitHub Copilot plan', hint: 'Counts toward your plan', brand: 'github' },
  'byok-anthropic': { name: 'Anthropic API key', hint: 'Billed to your API key', brand: 'claude' },
  'byok-openai': { name: 'OpenAI API key', hint: 'Billed to your API key', brand: 'openai' },
  'byok-google': { name: 'Google AI Studio key', hint: 'Billed to your API key', brand: 'gemini' },
  'byok-xai': { name: 'xAI API key', hint: 'Billed to your API key', brand: 'grok' },
  'byok-openai-compatible': { name: 'Custom API key', hint: 'Billed to your API key', brand: null },
  credits: { name: 'Workspace credits', hint: 'Uses workspace credits', brand: null },
};

const sourceOf = (model: ComposerModel): ModelSource => model.plan ?? 'credits';

const sourceHint = (model: ComposerModel) =>
  `${sources[sourceOf(model)].hint}${model.planFee ? ', plus a small credit fee' : ''}`;

const planBilling = (groups: readonly ModelGroup[]) => {
  const offers = groups.flatMap(group => group.offers.filter(offer => offer.plan));
  if (!offers.some(offer => offer.planFee)) return 'Billed to your connected account';
  return offers.every(offer => offer.planFee)
    ? 'Billed to your connected account, plus a small credit fee'
    : 'Billed to your connected account. Plans also have a small credit fee.';
};

const usageOf = (model: ComposerModel) =>
  model.plan && model.planUsage ? planUsageStatus(model.plan, model.planUsage) : null;

export type ModelGroup = { key: string; model: ComposerModel; offers: ComposerModel[] };

const vendorOrder: readonly (Brand | null)[] = ['claude', 'openai', 'gemini', 'grok'];

const vendorRank = (brand: Brand | null) => {
  const index = vendorOrder.indexOf(brand);
  return index === -1 ? vendorOrder.length : index;
};

const groupCost = (group: ModelGroup) => {
  let max = -1;
  for (const offer of group.offers) {
    if (typeof offer.cost === 'number' && offer.cost > max) max = offer.cost;
  }
  return max;
};

const groupQuality = (group: ModelGroup) => {
  let max = -1;
  for (const offer of group.offers) {
    if (typeof offer.quality === 'number' && offer.quality > max) max = offer.quality;
  }
  return max;
};

function groupByVendor(groups: readonly ModelGroup[]): ModelGroup[][] {
  const sorted = [...groups].sort(
    (a, b) =>
      vendorRank(a.model.brand) - vendorRank(b.model.brand) ||
      Number(Boolean(a.model.disabled)) - Number(Boolean(b.model.disabled)) ||
      groupCost(b) - groupCost(a) ||
      groupQuality(b) - groupQuality(a) ||
      a.model.label.localeCompare(b.model.label),
  );
  const buckets: ModelGroup[][] = [];
  for (const group of sorted) {
    const prev = buckets[buckets.length - 1];
    if (prev && vendorRank(prev[0]!.model.brand) === vendorRank(group.model.brand)) {
      prev.push(group);
    } else {
      buckets.push([group]);
    }
  }
  return buckets;
}

const modelKey = (label: string) => label.toLowerCase().replace(/[^a-z0-9]/g, '');

export function groupModels(models: readonly ComposerModel[]): ModelGroup[] {
  const groups = new Map<string, ComposerModel[]>();
  for (const model of models) {
    const key = modelKey(model.label);
    groups.set(key, [...(groups.get(key) ?? []), model]);
  }
  return [...groups].map(([key, offers]) => {
    offers.sort((a, b) => sourceOrder.indexOf(sourceOf(a)) - sourceOrder.indexOf(sourceOf(b)));
    return { key, model: offers.find(offer => !offer.disabled) ?? offers[0]!, offers };
  });
}

const unavailable = (model: ComposerModel) => `Unavailable: ${model.unavailableReason ?? 'not offered here'}`;

function UnavailableTag({ model }: { model: ComposerModel }) {
  return (
    <span className="ml-auto shrink-0 pl-3 text-xs text-muted-foreground">
      <span aria-hidden="true">{model.unavailableReason === 'temporarily unavailable' ? 'Paused' : 'Turned off'}</span>
      <span className="sr-only">{unavailable(model)}</span>
    </span>
  );
}

function SourceMark({ source }: { source: ModelSource }) {
  const brand = sources[source].brand;
  if (brand) return <BrandIcon brand={brand} size="inline" />;
  if (source === 'byok-openai-compatible') return <KeyIcon size="sm" aria-hidden="true" />;
  return <CoinsIcon size="md" aria-hidden="true" />;
}

function ModelMark({ model, warning = false }: { model: ComposerModel; warning?: boolean }) {
  const logo = model.brand ? (
    <BrandIcon brand={model.brand} size="inline" />
  ) : (
    <model.logo size={16} aria-hidden="true" />
  );
  if (!warning) return logo;
  return (
    <span className="relative inline-flex">
      {logo}
      <span
        aria-hidden="true"
        className="absolute -top-1 -right-1 size-2 rounded-full bg-warning ring-2 ring-popover"
      />
    </span>
  );
}

function modelHint(model: ComposerModel, medianCost: number | null): string | null {
  const parts: string[] = [];
  if (model.isDefault) parts.push('Recommended');
  if (typeof model.speed === 'number' && model.speed >= 90) parts.push('Fast');
  if (!model.plan && typeof model.cost === 'number' && medianCost !== null && medianCost > 0) {
    if (model.cost <= medianCost * 0.5) parts.push('Low credit cost');
    else if (model.cost >= medianCost * 2.2) parts.push('Higher credit cost');
  }
  return parts.length > 0 ? parts.slice(0, 2).join(' · ') : null;
}

function Row({
  mark,
  label,
  hint,
  children,
}: {
  mark: ReactNode;
  label: string;
  hint?: string | null | undefined;
  children?: ReactNode;
}) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <span className="flex shrink-0">{mark}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{label}</span>
        {hint && (
          <span className="truncate text-xs text-muted-foreground" aria-hidden="true">
            {hint}
          </span>
        )}
      </span>
      {children}
    </span>
  );
}

type Props = {
  model: ComposerModel | null;
  models: readonly ComposerModel[];
  disabled: boolean;
  onModelChange: (id: string) => void;
  account?: PlanAccountChoice | undefined;
};

export function ModelPicker({ model, models, disabled, onModelChange, account }: Props) {
  const groups = groupModels(models);
  const planGroups = groups.filter(group => group.offers.some(offer => offer.plan));
  const creditGroups = groups.filter(group => !group.offers.some(offer => offer.plan));
  const pricedCosts = models
    .filter(item => !item.plan && typeof item.cost === 'number')
    .map(item => item.cost!)
    .sort((a, b) => a - b);
  const medianCost = pricedCosts.length > 0 ? pricedCosts[Math.floor(pricedCosts.length / 2)]! : null;
  const off = disabled || models.length === 0;
  const source = model ? sourceOf(model) : null;
  const accounts = model?.plan && account && account.options.length > 1 ? account : null;
  const accountName = accounts?.options.find(option => option.id === accounts.value)?.label;
  const choose = (id: unknown) => onModelChange(String(id));

  const item = (group: ModelGroup) => {
    if (group.offers.length === 1 || group.offers.every(offer => offer.disabled)) {
      const only = group.offers.length === 1 ? group.offers[0]! : group.model;
      const usage = only.disabled ? null : usageOf(only);
      const selectedPlan =
        !only.disabled && only.id === model?.id && only.plan
          ? accountName
            ? `${sources[only.plan].name} · ${accountName}`
            : sources[only.plan].name
          : null;
      const hint = only.disabled ? null : (selectedPlan ?? modelHint(only, medianCost));
      return (
        <DropdownMenuRadioItem
          key={group.key}
          value={only.id}
          disabled={only.disabled}
          label={only.label}
          aria-label={
            only.plan && !only.disabled
              ? `${only.label}, on ${sources[only.plan].name}${usage ? `, ${usage.status}` : ''}`
              : hint
                ? `${only.label}, ${hint}`
                : undefined
          }
          closeOnClick
        >
          <Row mark={<ModelMark model={only} warning={Boolean(usage?.warning)} />} label={only.label} hint={hint}>
            {only.disabled ? (
              <UnavailableTag model={only} />
            ) : (
              usage?.warning && (
                <span className="ml-auto shrink-0 pl-3 text-xs text-muted-foreground" aria-hidden="true">
                  Limit reached
                </span>
              )
            )}
          </Row>
        </DropdownMenuRadioItem>
      );
    }
    const current = group.offers.find(offer => offer.id === model?.id);
    const warning = Boolean(usageOf(current ?? group.model)?.warning);
    const hint = modelHint(current ?? group.model, medianCost);
    const subline = current
      ? current.plan && accountName
        ? `${sources[sourceOf(current)].name} · ${accountName}`
        : sources[sourceOf(current)].name
      : hint;
    return (
      <DropdownMenuSub key={group.key}>
        <DropdownMenuSubTrigger
          label={group.model.label}
          aria-label={
            current
              ? `${group.model.label}, selected, on ${sources[sourceOf(current)].name}`
              : `${group.model.label}${hint ? `, ${hint}` : ''}, choose where it runs`
          }
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="flex shrink-0">
              <ModelMark model={group.model} warning={warning} />
            </span>
            <span className="flex min-w-0 flex-col">
              <span className="truncate">{group.model.label}</span>
              {subline && (
                <span className="truncate text-xs text-muted-foreground" aria-hidden="true">
                  {subline}
                </span>
              )}
            </span>
          </span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <DropdownMenuGroup>
            <DropdownMenuLabel>Run {group.model.label} on</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={model?.id ?? ''} onValueChange={choose}>
              {group.offers.map(offer => {
                const source = sourceOf(offer);
                const usage = offer.disabled ? null : usageOf(offer);
                return (
                  <DropdownMenuRadioItem
                    key={offer.id}
                    value={offer.id}
                    disabled={offer.disabled}
                    label={sources[source].name}
                    closeOnClick
                  >
                    <span className="flex min-w-0 flex-1 items-start gap-2 py-0.5">
                      <span className="mt-0.5 flex shrink-0">
                        {usage?.warning ? <ModelMark model={offer} warning /> : <SourceMark source={source} />}
                      </span>
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="whitespace-nowrap">{usage?.plan ?? sources[source].name}</span>
                        <span className="text-xs whitespace-nowrap text-muted-foreground">
                          {offer.disabled ? unavailable(offer) : (usage?.status ?? sourceHint(offer))}
                        </span>
                      </span>
                    </span>
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    );
  };

  const section = (label: string, description: string | null, list: ModelGroup[]) => {
    const buckets = groupByVendor(list);
    return (
      buckets.length > 0 && (
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            <span className="flex flex-col gap-0.5">
              <span>{label}</span>
              {description && <span className="text-xs font-normal text-muted-foreground">{description}</span>}
            </span>
          </DropdownMenuLabel>
          <DropdownMenuRadioGroup value={model?.id ?? ''} onValueChange={choose}>
            {buckets.map((bucket, index) => (
              <Fragment key={bucket[0]!.model.brand ?? 'other'}>
                {index > 0 && <DropdownMenuSeparator />}
                {bucket.map(item)}
              </Fragment>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      )
    );
  };

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <InputGroupButton
                  size="md"
                  variant="ghost"
                  disabled={off}
                  aria-label={`Model: ${model?.label ?? 'None'}${source ? `, on ${sources[source].name}` : ''}${accountName ? `, account ${accountName}` : ''}`}
                />
              }
            />
          }
        >
          {model && (
            <span className="hidden sm:flex">
              <ModelMark model={model} />
            </span>
          )}
          <span className="max-w-36 truncate sm:max-w-44">{model?.label ?? 'Model'}</span>
          <ChevronDownIcon size="sm" aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent>AI model that writes replies, and where it runs</TooltipContent>
      </Tooltip>
      <DropdownMenuContent size="menu" side="top" align="end" data-model-picker-menu="">
        {section('Your plans', planBilling(planGroups), planGroups)}
        {planGroups.length > 0 && creditGroups.length > 0 && <DropdownMenuSeparator />}
        {section(
          planGroups.length > 0 ? 'Workspace credits' : 'Model',
          planGroups.length > 0 ? 'Billed to shared workspace credits' : null,
          creditGroups,
        )}
        {accounts && model?.plan && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>{`${sources[model.plan].name.replace(/ plan$/, '')} account`}</DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={accounts.value ?? ''}
                onValueChange={value => {
                  if (typeof value === 'string' && value) accounts.onChange(value);
                }}
              >
                {accounts.options.map(option => (
                  <DropdownMenuRadioItem key={option.id} value={option.id} closeOnClick>
                    <span className="truncate">{option.label}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
