import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { ModelCatalog, ModelCatalogFamily } from '@tulipfarm/config/model-catalog';
import { planModelOfFamily } from '@tulipfarm/config/plan-models';
import { Button } from '@tulipfarm/sprout/button';
import { ArrowUpRightIcon } from '@tulipfarm/icons';
import { useModelCatalog } from '@/features/models/use-model-catalog';
import type { ComposerModel } from './composer';
import { familyCost } from '@/features/models/family-cost';
import { modelBrand } from '@/features/models/model-brand';
import { modelLogo } from '@/features/models/model-logo';
import { ModelSetupLink, noModelsConfigured } from '@/features/models/model-setup';
import { isByokProvider } from '@/features/models/byok-plan-api';
import { familyPlan } from '@/features/models/chatgpt-plan-api';
import { planUsageStatus } from './plan-usage';

function composerModel(
  family: ModelCatalogFamily,
  { defaultChatFamilyId, planFee = false }: Pick<ModelCatalog, 'defaultChatFamilyId' | 'planFee'> = {},
): ComposerModel {
  const plan = familyPlan(family);
  return {
    id: family.id,
    label: family.displayName,
    logo: modelLogo(family.vendor),
    brand: modelBrand(family.vendor),
    cost: familyCost(family),
    speed: family.speed,
    quality: family.quality,
    isDefault: Boolean(defaultChatFamilyId && family.id === defaultChatFamilyId),
    ...(plan ? { plan, planUsage: family.planUsage ?? undefined, planFee: planFee && !isByokProvider(plan) } : {}),
    disabled: !family.available,
    ...(!family.available
      ? {
          unavailableReason:
            family.unavailableReason === 'model-family-paused' ? 'temporarily unavailable' : 'disabled in workspace',
        }
      : {}),
  };
}

const dismissedKey = (workspaceId: string) => `tulipfarm:replaced-model-notice:${workspaceId}`;

function dismissedNotice(workspaceId: string) {
  try {
    return window.localStorage.getItem(dismissedKey(workspaceId));
  } catch {
    return null;
  }
}

const lastModelKey = (workspaceId: string, userId: string) => `tulipfarm:last-model:${workspaceId}:${userId}`;

function storedLastModel(key: string) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function useChatModels(
  workspaceId: string,
  user: { id: string },
  preferWorkspaceDefault = false,
  options: { plans?: boolean } = {},
) {
  const catalog = useModelCatalog(workspaceId);
  const [selected, setSelected] = useState<ComposerModel | null>(null);
  const [picked, setPicked] = useState<{ key: string; id: string } | null>(null);
  const [acknowledged, setAcknowledged] = useState(() => dismissedNotice(workspaceId));
  const selectedIn = useRef(workspaceId);
  const defaultRequested = useRef(false);
  const defaultApplied = useRef(false);
  const { state } = catalog;
  const plans = options.plans ?? true;
  const families = useMemo(
    () => (state.kind === 'ready' ? state.data.families.filter(family => plans || !familyPlan(family)) : []),
    [state, plans],
  );
  const key = lastModelKey(workspaceId, user.id);
  const saved = useMemo(() => (picked?.key === key ? picked.id : storedLastModel(key)), [picked, key]);
  useEffect(() => {
    if (preferWorkspaceDefault) defaultRequested.current = true;
    if (state.kind !== 'ready') return;
    const listed = (id: string | null | undefined) => families.find(family => family.id === id);
    const savedFamily = listed(saved);
    const startDefault = defaultRequested.current && !defaultApplied.current;
    const workspaceDefault =
      families.find(family => family.id === state.data.defaultChatFamilyId && family.available) ??
      families.find(family => family.available);
    const first = (!startDefault && savedFamily?.available ? savedFamily : undefined) ?? workspaceDefault;
    const switched = selectedIn.current !== workspaceId;
    selectedIn.current = workspaceId;
    setSelected(previous => {
      const current = switched ? null : previous;
      if (!startDefault && current && listed(current.id)?.available) return current;
      const replacement = current ? workspaceDefault : first;
      return replacement ? composerModel(replacement) : null;
    });
    if (startDefault) defaultApplied.current = true;
  }, [workspaceId, state, families, saved, preferWorkspaceDefault]);
  useEffect(() => setAcknowledged(dismissedNotice(workspaceId)), [workspaceId]);
  const readyCatalog = state.kind === 'ready' ? state.data : undefined;
  const current = families.find(family => family.id === selected?.id);
  const model = state.kind === 'unavailable' ? null : current ? composerModel(current, readyCatalog) : selected;
  const ready = state.kind === 'ready';
  const choices = families
    .map(family => composerModel(family, readyCatalog))
    .sort(
      (a, b) =>
        Number(!!a.disabled) - Number(!!b.disabled) ||
        Number(!a.plan) - Number(!b.plan) ||
        Number(!a.isDefault) - Number(!b.isDefault),
    );
  const savedUnavailable =
    ready &&
    !!saved &&
    saved !== acknowledged &&
    (plans || !planModelOfFamily(saved)) &&
    !families.some(family => family.id === saved && family.available);
  return {
    ...catalog,
    model,
    choices: ready ? choices : [],
    replacedModel: savedUnavailable && model && !model.disabled && model.id !== saved ? model.label : null,
    usable: ready && !!current?.available,
    select: (id: string) => {
      const family = families.find(item => item.id === id && item.available);
      if (ready && family) {
        setSelected(composerModel(family));
        setAcknowledged(saved);
        setPicked({ key, id });
        try {
          window.localStorage.setItem(key, id);
        } catch {}
      }
    },
    sent: () => {
      setAcknowledged(saved);
    },
    dismissReplacedModel: () => {
      if (!saved) return;
      setAcknowledged(saved);
      try {
        window.localStorage.setItem(dismissedKey(workspaceId), saved);
      } catch {}
    },
  };
}

type ChatModels = ReturnType<typeof useChatModels>;

export function useChatModelFor(models: ChatModels, chatModel: string | null, chatId: string): ChatModels {
  const [picked, setPicked] = useState<{ chatId: string; id: string; over: string | null } | null>(null);
  const readyCatalog = models.state.kind === 'ready' ? models.state.data : undefined;
  const families = readyCatalog?.families ?? [];
  const id = picked?.chatId === chatId && picked.over === chatModel ? picked.id : chatModel;
  const family = id ? families.find(item => item.id === id && item.available) : undefined;
  const model = useMemo(() => (family ? composerModel(family, readyCatalog) : null), [family, readyCatalog]);
  const { select } = models;
  return useMemo(() => {
    const choose = (next: string) => {
      if (models.choices.some(choice => choice.id === next && !choice.disabled))
        setPicked({ chatId, id: next, over: chatModel });
      select(next);
    };
    return model
      ? { ...models, model, usable: true, replacedModel: null, select: choose }
      : { ...models, select: choose };
  }, [models, model, select, chatId, chatModel]);
}

export function ChatModelStatus({
  catalog,
  slug,
  quiet = false,
}: {
  catalog: ReturnType<typeof useChatModels>;
  slug: string;
  quiet?: boolean;
}) {
  const { state, model } = catalog;
  const busy = state.kind === 'loading' || (state.kind === 'ready' && state.refreshing);
  const failed = state.kind === 'error' || (state.kind === 'ready' && !!state.error);
  const family = state.kind === 'ready' ? state.data.families.find(item => item.id === model?.id) : undefined;
  const empty = state.kind === 'ready' && !state.data.families.length;
  const message = busy
    ? 'Checking available models…'
    : failed
      ? quiet
        ? null
        : 'Could not check model availability. Try again.'
      : state.kind === 'unavailable'
        ? 'Model access is unavailable. Ask a workspace admin.'
        : family && !family.available
          ? family.unavailableReason === 'model-family-paused'
            ? `${family.displayName} is temporarily unavailable. Choose another model.`
            : `${family.displayName} is disabled in this workspace. Choose another model.`
          : empty
            ? `${noModelsConfigured}. An operator needs to set up a model provider.`
            : state.kind === 'ready' && !state.data.families.some(item => item.available)
              ? 'No models are available. Ask a workspace admin.'
              : null;
  const replaced =
    !message && catalog.replacedModel
      ? `Your last model is no longer available. New messages use ${catalog.replacedModel}.`
      : null;
  const plan = family?.available ? familyPlan(family) : null;
  const status = !message && plan && family?.planUsage ? planUsageStatus(plan, family.planUsage) : null;
  const usage = status?.warning ? status : null;
  return (
    <>
      {usage && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
          <p role="status" className="text-warning">
            {usage.status}
          </p>
          <Button
            size="sm"
            variant="ghost"
            nativeButton={false}
            render={<a href={usage.manageUrl} target="_blank" rel="noopener noreferrer" />}
          >
            Manage usage
            <ArrowUpRightIcon size="sm" aria-hidden="true" />
          </Button>
        </div>
      )}
      {replaced && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
          <p role="status">{replaced}</p>
          <Button size="sm" variant="ghost" onClick={catalog.dismissReplacedModel}>
            Dismiss
          </Button>
        </div>
      )}
      {message && (
        <div className={busy ? 'sr-only' : 'flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground'}>
          <p role={failed ? 'alert' : 'status'}>{message}</p>
          {!busy && (
            <>
              {empty && <ModelSetupLink />}
              <Button
                size="sm"
                variant="outline"
                nativeButton={false}
                render={<Link to="/$workspaceSlug/settings/models" params={{ workspaceSlug: slug }} />}
              >
                Model access
              </Button>
            </>
          )}
        </div>
      )}
    </>
  );
}
