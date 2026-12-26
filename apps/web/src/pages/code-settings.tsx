import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { ChevronDownIcon, ChevronRightIcon, LockIcon, SettingsIcon } from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandIcon, BrandTile, type Brand } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import { Combobox, ComboboxInput, ComboboxContent, ComboboxList, ComboboxItem } from '@tulipfarm/sprout/combobox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@tulipfarm/sprout/dialog';
import { planModelOfFamily } from '@tulipfarm/config/plan-models';
import type { ModelCatalogFamily } from '@tulipfarm/config/model-catalog';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@tulipfarm/sprout/sheet';
import { Input } from '@tulipfarm/sprout/input';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import {
  defaultMemberCodeSettings,
  type AgentModels,
  type CodeModeAvailability,
  type MemberCodeSettings,
} from '@tulipfarm/agents/code-session-contracts';
import type { CodingAgent } from '@tulipfarm/agents/coding-run-contracts';
import { useAssistantName } from '@/features/chat/bud-context';
import { codeSessionApi } from '@/features/code-sessions/api';
import { defaultCodeSessionDraft, PiGlyph } from '@/features/code-sessions/CodeSessionSetup';
import { useModelCatalog } from '@/features/models/use-model-catalog';
import { ProviderDescription, ProviderPanel, providerDetails } from '@/features/models/provider-panel';
import { useFlag } from '@/lib/feature-flags';
import { workspaceRoute } from '@/router';

const DEFAULT_HARNESS_AUTO = 'auto';
const DEFAULT_GITHUB_AUTO = 'auto';

type SubscriptionPanelProvider = 'chatgpt' | 'claude' | 'copilot';

type HarnessMeta = {
  agent: CodingAgent;
  label: string;
  description?: string;
  brand: Brand | null;
  provider: SubscriptionPanelProvider | null;
};

const HARNESS_CATALOG: readonly HarnessMeta[] = [
  {
    agent: 'claude-code',
    label: 'Claude Code',
    brand: 'claude',
    provider: 'claude',
  },
  {
    agent: 'codex',
    label: 'Codex',
    brand: 'openai',
    provider: 'chatgpt',
  },
  {
    agent: 'copilot',
    label: 'Copilot CLI',
    brand: 'github',
    provider: 'copilot',
  },
  {
    agent: 'pi',
    label: 'Pi',
    description: 'Uses workspace credits',
    brand: null,
    provider: null,
  },
];

const BUDGET_OPTIONS: readonly { minutes: number; label: string }[] = [
  { minutes: 30, label: '30 minutes' },
  { minutes: 60, label: '1 hour' },
  { minutes: 120, label: '2 hours' },
  { minutes: 240, label: '4 hours' },
  { minutes: 480, label: '8 hours' },
  { minutes: 720, label: '12 hours' },
  { minutes: 1440, label: '24 hours' },
];

type PullRequestMode = 'ask' | 'auto-draft' | 'auto-ready';

const pullRequestModes: { value: PullRequestMode; label: string }[] = [
  { value: 'ask', label: 'Ask in Inbox first' },
  { value: 'auto-draft', label: 'Open automatically as draft' },
  { value: 'auto-ready', label: 'Open automatically as ready' },
];

function pullRequestModeOf(settings: MemberCodeSettings): PullRequestMode {
  if (!settings.openPullRequests) return 'ask';
  return settings.openAsDraft ? 'auto-draft' : 'auto-ready';
}

function cleanAgentModels(models: AgentModels): AgentModels {
  const cleaned: AgentModels = {};
  for (const harness of HARNESS_CATALOG) {
    const value = models[harness.agent]?.trim();
    if (value) cleaned[harness.agent] = value;
  }
  return cleaned;
}

type SaveState = { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; message: string };

function HarnessModelPicker({
  harness,
  families,
  value,
  disabled,
  onChange,
}: {
  harness: HarnessMeta & Pick<CodeModeAvailability['agents'][number], 'models'>;
  families: readonly ModelCatalogFamily[];
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [query, setQuery] = useState('');
  const models = new Map([['', 'Provider default']]);
  if (harness.provider) {
    for (const model of harness.models ?? []) models.set(model.slug, model.label);
  } else {
    for (const family of families) {
      if (family.available && !planModelOfFamily(family.id)) models.set(family.id, family.displayName);
    }
  }
  if (value && !models.has(value)) models.set(value, `${value} (custom)`);
  const custom = query.trim();
  const items = [...models.keys()].filter(id => `${id} ${models.get(id)}`.toLowerCase().includes(custom.toLowerCase()));
  if (custom && !models.has(custom)) items.push(custom);
  return (
    <Combobox<string>
      disabled={disabled}
      value={value}
      items={items}
      filter={null}
      itemToStringLabel={id => models.get(id) ?? id}
      onInputValueChange={(text, details) => setQuery(details.reason === 'input-change' ? text : '')}
      onOpenChange={open => {
        if (!open) setQuery('');
      }}
      onValueChange={next => {
        if (next !== null) onChange(next);
      }}
    >
      <ComboboxInput
        aria-label={`${harness.label} default model`}
        placeholder="Search or enter model ID"
        maxLength={120}
      />
      <ComboboxContent>
        <ComboboxList>
          {(id: string) => (
            <ComboboxItem key={id} value={id}>
              <span className="wrap-anywhere">{models.get(id) ?? `Use model ID “${id}”`}</span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

export function CodeSettingsPage() {
  const assistantName = useAssistantName();
  const { workspace } = workspaceRoute.useRouteContext();
  const codeSessionsEnabled = useFlag('code-sessions');
  const api = useMemo(() => codeSessionApi(workspace.id), [workspace.id]);
  const [settings, setSettings] = useState<MemberCodeSettings>(defaultMemberCodeSettings);
  const [baseline, setBaseline] = useState<MemberCodeSettings | null>(null);
  const catalog = useModelCatalog(workspace.id);
  const dirty = baseline !== null && JSON.stringify(settings) !== JSON.stringify(baseline);
  const [availability, setAvailability] = useState<CodeModeAvailability | null>(null);
  const [loading, setLoading] = useState(true);
  const [save, setSave] = useState<SaveState>({ kind: 'idle' });
  const [setup, setSetup] = useState<{ provider: SubscriptionPanelProvider; label: string; manage: boolean } | null>(
    null,
  );
  function closeSetup(open: boolean) {
    if (open) return;
    setSetup(null);
    void loadAvailability();
    void catalog.refresh();
  }
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const loadAvailability = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const avail = await api.availability(signal);
        if (!signal?.aborted) setAvailability(avail);
        return avail;
      } catch {
        return null;
      }
    },
    [api],
  );

  useEffect(() => {
    if (!codeSessionsEnabled) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setBaseline(null);
    setAvailability(null);
    setSave({ kind: 'idle' });
    void loadAvailability(controller.signal).then(avail => {
      if (controller.signal.aborted) return;
      if (avail) {
        setSettings(avail.settings);
        setBaseline(avail.settings);
        setLoading(false);
        return;
      }
      void api
        .getSettings(controller.signal)
        .then(loaded => {
          if (controller.signal.aborted) return;
          setSettings(loaded);
          setBaseline(loaded);
          setLoading(false);
        })
        .catch(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    });
    return () => controller.abort();
  }, [api, codeSessionsEnabled, loadAvailability]);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!dirty || save.kind === 'saving') return;
    setSave({ kind: 'saving' });
    const payload: MemberCodeSettings = {
      ...settings,
      branchPrefix: settings.branchPrefix.trim(),
      reviewers: [],
      defaultBaseBranch: settings.defaultBaseBranch?.trim() || null,
      agentModels: cleanAgentModels(settings.agentModels),
    };
    try {
      const saved = await api.updateSettings(payload);
      setSettings(saved);
      setBaseline(saved);
      setSave({ kind: 'saved' });
    } catch (error) {
      setSave({ kind: 'error', message: error instanceof Error ? error.message : 'Could not save code settings.' });
    }
  }

  const agentAvailabilityById = useMemo(() => {
    const map = new Map<CodingAgent, CodeModeAvailability['agents'][number]>();
    for (const entry of availability?.agents ?? []) {
      map.set(entry.agent, entry);
    }
    return map;
  }, [availability?.agents]);

  const harnessOptions = useMemo(
    () =>
      HARNESS_CATALOG.map(harness => {
        const status = agentAvailabilityById.get(harness.agent);
        return {
          ...harness,
          available: status?.available ?? false,
          reason: status?.reason ?? null,
          models: status?.models,
        };
      }),
    [agentAvailabilityById],
  );

  const selectedDefaultHarness: CodingAgent | typeof DEFAULT_HARNESS_AUTO =
    settings.defaultAgent ?? DEFAULT_HARNESS_AUTO;
  const selectedDefaultHarnessLabel =
    selectedDefaultHarness === DEFAULT_HARNESS_AUTO
      ? 'Automatic'
      : (HARNESS_CATALOG.find(item => item.agent === selectedDefaultHarness)?.label ?? selectedDefaultHarness);

  const effective = availability && defaultCodeSessionDraft({ ...availability, settings }).codingAgent;
  const active = harnessOptions.find(option => option.available && option.agent === effective);
  const selectedBudgetLabel =
    BUDGET_OPTIONS.find(option => option.minutes === settings.defaultBudgetMinutes)?.label ??
    `${settings.defaultBudgetMinutes} minutes`;

  const githubAccounts = availability?.githubAccounts ?? [];
  const selectedGithubAccount = settings.defaultGithubAccount ?? DEFAULT_GITHUB_AUTO;
  const selectedGithubLabel =
    selectedGithubAccount === DEFAULT_GITHUB_AUTO ? 'Automatic (most recent)' : `@${selectedGithubAccount}`;

  if (!codeSessionsEnabled) {
    if (!baseline)
      return (
        <PageContent>
          <PageHeader titleId="code-settings-heading" focusable title="Code" />
          {loading ? (
            <p role="status">Loading code settings…</p>
          ) : (
            <p role="alert">Could not load code settings. Reload the page to try again.</p>
          )}
        </PageContent>
      );

    return (
      <PageContent>
        <PageHeader titleId="code-settings-heading" focusable title="Code" />
        <div className="space-y-2 pb-20 pt-2">
          <p aria-hidden="true" className="text-xl font-semibold tracking-tight text-foreground">
            Code
          </p>
          <p className="text-sm text-muted-foreground">Code sessions are not enabled for {workspace.name}.</p>
        </div>
      </PageContent>
    );
  }

  return (
    <PageContent>
      <PageHeader titleId="code-settings-heading" focusable title="Code" />
      <form onSubmit={onSubmit} className="space-y-6 pb-20 pt-2">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <p aria-hidden="true" className="text-xl font-semibold tracking-tight text-foreground">
              Code
            </p>
            <Badge variant="secondary">
              <LockIcon size="xs" aria-hidden="true" />
              Private to you · {workspace.name}
            </Badge>
          </div>
        </div>

        <SettingsGroup title="Coding harnesses" titleId="code-harnesses-heading">
          {harnessOptions.map(harness => (
            <div key={harness.agent} className="flex min-h-14 flex-wrap items-center gap-2 px-4 py-3 text-sm">
              <div className="flex min-w-0 flex-1 items-center gap-2 font-medium">
                {harness.brand ? (
                  <BrandIcon brand={harness.brand} size="sm" />
                ) : (
                  <BrandTile size="sm">
                    <PiGlyph />
                  </BrandTile>
                )}
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  {harness.label}
                  {harness.available && (
                    <Badge variant="secondary">{harness.provider ? 'Connected' : 'Built-in'}</Badge>
                  )}
                  {harness.description && (
                    <p className="text-xs font-normal text-muted-foreground">{harness.description}</p>
                  )}
                </div>
              </div>
              {harness.available ? (
                <div className="order-last min-w-0 w-full lg:order-none lg:w-60">
                  <HarnessModelPicker
                    harness={harness}
                    families={catalog.state.kind === 'ready' ? catalog.state.data.families : []}
                    value={settings.agentModels[harness.agent] ?? ''}
                    disabled={loading || save.kind === 'saving'}
                    onChange={nextValue => {
                      setSettings(current => {
                        const nextModels: AgentModels = { ...current.agentModels };
                        if (nextValue) {
                          nextModels[harness.agent] = nextValue;
                        } else {
                          delete nextModels[harness.agent];
                        }
                        return { ...current, agentModels: nextModels };
                      });
                    }}
                  />
                </div>
              ) : null}
              {harness.provider ? (
                <Button
                  type="button"
                  size={harness.available ? 'icon-sm' : 'md'}
                  variant={harness.available ? 'ghost' : 'outline'}
                  aria-label={harness.available ? `Manage ${harness.label}` : `Connect ${harness.label}`}
                  title={harness.available ? `Manage ${harness.label}` : undefined}
                  onClick={() => {
                    if (harness.provider)
                      setSetup({ provider: harness.provider, label: harness.label, manage: harness.available });
                  }}
                >
                  {harness.available ? <SettingsIcon size="sm" aria-hidden="true" /> : 'Connect'}
                </Button>
              ) : (
                <span aria-hidden="true" className="hidden w-7 lg:block pointer-coarse:w-11" />
              )}
            </div>
          ))}
        </SettingsGroup>

        <SettingsGroup title="Session defaults" titleId="code-session-defaults-heading">
          <SettingsRow
            label="Default harness"
            description={
              !availability
                ? 'Could not check harness availability.'
                : !active
                  ? 'No harness available.'
                  : settings.defaultAgent === active.agent
                    ? 'Used for new code sessions.'
                    : settings.defaultAgent
                      ? `Unavailable. New sessions use ${active.label}.`
                      : `Currently ${active.label}`
            }
          >
            <div className="w-full sm:w-60">
              <Select
                value={selectedDefaultHarness}
                disabled={loading || save.kind === 'saving'}
                onValueChange={next => {
                  if (next === DEFAULT_HARNESS_AUTO) {
                    setSettings(current => ({ ...current, defaultAgent: null }));
                    return;
                  }
                  const match = HARNESS_CATALOG.find(item => item.agent === next)?.agent;
                  if (match) setSettings(current => ({ ...current, defaultAgent: match }));
                }}
              >
                <SelectTrigger width="full" aria-label="Default harness">
                  <SelectValue>{selectedDefaultHarnessLabel}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_HARNESS_AUTO}>Automatic</SelectItem>
                  {harnessOptions.map(option => (
                    <SelectItem
                      key={option.agent}
                      value={option.agent}
                      disabled={!option.available && option.agent !== selectedDefaultHarness}
                    >
                      {option.available ? option.label : `${option.label} · Not connected`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </SettingsRow>

          <SettingsRow label="Time budget" description="Sessions pause when this limit is reached.">
            <div className="w-full sm:w-60">
              <Select
                value={String(settings.defaultBudgetMinutes)}
                disabled={loading || save.kind === 'saving'}
                onValueChange={next => {
                  const minutes = Number(next);
                  if (Number.isInteger(minutes) && minutes >= 15 && minutes <= 1440) {
                    setSettings(current => ({ ...current, defaultBudgetMinutes: minutes }));
                  }
                }}
              >
                <SelectTrigger width="full" aria-label="Time budget">
                  <SelectValue>{selectedBudgetLabel}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {BUDGET_OPTIONS.map(option => (
                    <SelectItem key={option.minutes} value={String(option.minutes)}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </SettingsRow>

          <SettingsRow label="GitHub account" description="For cloning, pushing and opening pull requests.">
            <div className="flex flex-wrap items-center justify-end gap-2">
              {githubAccounts.length > 0 ? (
                <div className="w-full sm:w-60">
                  <Select
                    value={selectedGithubAccount}
                    disabled={loading || save.kind === 'saving'}
                    onValueChange={next => {
                      if (next === DEFAULT_GITHUB_AUTO) {
                        setSettings(current => ({ ...current, defaultGithubAccount: null }));
                      } else {
                        setSettings(current => ({ ...current, defaultGithubAccount: next }));
                      }
                    }}
                  >
                    <SelectTrigger width="full" aria-label="GitHub account">
                      <SelectValue>{selectedGithubLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={DEFAULT_GITHUB_AUTO}>Automatic (most recent)</SelectItem>
                      {githubAccounts.map(account => (
                        <SelectItem key={account.id} value={account.login}>
                          @{account.login}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  nativeButton={false}
                  render={<Link to="/$workspaceSlug/integrations" params={{ workspaceSlug: workspace.slug }} />}
                >
                  Connect GitHub
                </Button>
              )}
            </div>
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup title="Branches & pull requests" titleId="code-branches-heading">
          <SettingsRow
            label="Branch prefix"
            description={<span className="wrap-anywhere">Example: {settings.branchPrefix.trim()}/fix-login</span>}
          >
            <div className="w-full sm:w-60">
              <Input
                aria-label="Branch prefix"
                value={settings.branchPrefix}
                disabled={loading || save.kind === 'saving'}
                onChange={event => setSettings({ ...settings, branchPrefix: event.target.value })}
              />
            </div>
          </SettingsRow>
          <SettingsRow
            label="Pull requests"
            description={`After verification passes. In Auto permission mode, ${assistantName} opens and merges pull requests without asking.`}
          >
            <div className="w-full sm:w-60">
              <Select
                value={pullRequestModeOf(settings)}
                disabled={loading || save.kind === 'saving'}
                onValueChange={next => {
                  if (next === 'ask') {
                    setSettings(current => ({ ...current, openPullRequests: false }));
                  } else if (next === 'auto-draft') {
                    setSettings(current => ({ ...current, openPullRequests: true, openAsDraft: true }));
                  } else if (next === 'auto-ready') {
                    setSettings(current => ({ ...current, openPullRequests: true, openAsDraft: false }));
                  }
                }}
              >
                <SelectTrigger width="full" aria-label="Pull requests">
                  <SelectValue>
                    {pullRequestModes.find(option => option.value === pullRequestModeOf(settings))?.label}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {pullRequestModes.map(option => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </SettingsRow>
          <div className="px-2 py-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen(open => !open)}
            >
              {advancedOpen ? (
                <ChevronDownIcon size="sm" aria-hidden="true" />
              ) : (
                <ChevronRightIcon size="sm" aria-hidden="true" />
              )}
              <span>Advanced</span>
            </Button>
          </div>

          {advancedOpen ? (
            <SettingsRow label="Default base branch" description="Leave empty to use each repository's default branch.">
              <div className="w-full sm:w-60">
                <Input
                  aria-label="Default base branch"
                  placeholder="Repository default"
                  value={settings.defaultBaseBranch ?? ''}
                  disabled={loading || save.kind === 'saving'}
                  onChange={event =>
                    setSettings({
                      ...settings,
                      defaultBaseBranch: event.target.value || null,
                    })
                  }
                />
              </div>
            </SettingsRow>
          ) : null}
        </SettingsGroup>

        {dirty ? (
          <div className="sticky bottom-3 z-10 flex flex-wrap items-center gap-2 rounded-xl border bg-card-raised p-3 shadow-md">
            <div className="mr-auto text-sm" role="status">
              {save.kind === 'error' ? <span className="text-destructive">{save.message}</span> : 'Unsaved changes'}
            </div>
            <Button
              type="button"
              variant="outline"
              disabled={save.kind === 'saving'}
              onClick={() => {
                setSettings(baseline);
                setSave({ kind: 'idle' });
              }}
            >
              Discard
            </Button>
            <Button type="submit" disabled={loading || save.kind === 'saving'}>
              {save.kind === 'saving' ? 'Saving…' : 'Save changes'}
            </Button>
          </div>
        ) : (
          save.kind === 'saved' && (
            <span role="status" className="text-sm text-muted-foreground">
              Changes saved.
            </span>
          )
        )}
      </form>

      {setup && !setup.manage ? (
        <Dialog open onOpenChange={closeSetup}>
          <DialogContent size="form">
            <DialogHeader>
              <DialogTitle>Connect {setup.label}</DialogTitle>
              <DialogDescription>
                Use your {providerDetails[setup.provider].name} plan for {setup.label} sessions.
              </DialogDescription>
            </DialogHeader>
            <ProviderPanel workspaceId={workspace.id} provider={setup.provider} header={false} />
          </DialogContent>
        </Dialog>
      ) : null}
      <Sheet open={!!setup?.manage} onOpenChange={closeSetup}>
        <SheetContent size="lg" closeLabel="Close harness setup">
          {setup?.manage ? (
            <>
              <SheetHeader>
                <SheetTitle>Manage {setup.label}</SheetTitle>
                <SheetDescription>
                  <ProviderDescription workspaceId={workspace.id} provider={setup.provider} />
                </SheetDescription>
              </SheetHeader>
              <SheetBody>
                <ProviderPanel workspaceId={workspace.id} provider={setup.provider} header={false} />
              </SheetBody>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </PageContent>
  );
}
