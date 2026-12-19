import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import {
  AddIcon,
  ArrowUpRightIcon,
  CalendarIcon,
  ChartBarIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  DownloadIcon,
  FilterIcon,
  KeyIcon,
  SlidersIcon,
  UserIcon,
  WalletIcon,
} from '@tulipfarm/icons';
import type {
  UsageConnection,
  UsageDimension,
  UsageFilterDimension,
  UsageMeasure,
  UsageMeasures,
  UsageReport,
} from '@tulipfarm/workspace-storage/model-usage-contracts';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { ButtonGroup } from '@tulipfarm/sprout/button-group';
import { cardVariants } from '@tulipfarm/sprout/card';
import { Calendar, type DateRange } from '@tulipfarm/sprout/calendar';
import { CategoryChart, type ChartRow, type UsageSeries } from '@tulipfarm/sprout/chart';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { Input } from '@tulipfarm/sprout/input';
import { Popover, PopoverContent, PopoverTrigger } from '@tulipfarm/sprout/popover';
import { Progress } from '@tulipfarm/sprout/progress';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@tulipfarm/sprout/sheet';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { Table, type TableColumn, type TableState } from '@tulipfarm/sprout/table';
import { Tabs, TabsList, TabsTrigger } from '@tulipfarm/sprout/tabs';
import { ToggleGroup, ToggleGroupItem } from '@tulipfarm/sprout/toggle-group';
import { ModelRead } from '@/features/models/read';
import { creditLevel } from '@/lib/credit-balance';
import { planLabels, planUsageUrls } from '@/features/chat/reply-failure-copy';
import { timeAgo } from '@/features/chat/plan-usage';
import { useMemberDirectory } from '@/features/secrets/queries';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@tulipfarm/sprout/collapsible';
import { ExecutionBudgetsSettings } from '@/features/settings/execution-budgets';
import { AssignmentLimitsForm, limitsApi, type AssignmentLimits } from '@/features/tables/assignment-limits';
import { usageSearchSchema, type UsageSearch } from './search.ts';
import { useUsageReport } from './queries.ts';
import { usageDimensions, type Member, type UsageDimensions } from './usage-dimensions.tsx';
import { ResourceSection } from './usage-resource-section.tsx';
import {
  UsageBreakdownChart,
  type BreakdownLegendItem,
  type BreakdownRow,
  type BreakdownSegment,
} from './usage-breakdown-chart.tsx';
import { brandTone, chartPaletteColor, fallbackTone, seriesBrandColor } from './usage-chart-theme.ts';
import {
  DEFAULT_CREDITS_PER_USD,
  addMeasures,
  creditsToUsd,
  dateOf,
  dimensionKeys,
  earliestDay,
  emptyMeasures,
  encodeFilters,
  filterKeys,
  formatNumber,
  formatUsd,
  formatUsdInput,
  isTime,
  localDate,
  measureInfo,
  measureKeys,
  resolveUsdCap,
  pivot,
  presets,
  projectMonthlyUsd,
  rangeDays,
  readExplorerState,
  reportQuery,
  searchRows,
  sortRows,
  totalOf,
  usageCsv,
  type ExplorerState,
  type PivotRow,
  type Preset,
} from './usage-model.ts';

type SetSearch = (next: Partial<UsageSearch>) => void;
function useSetSearch(): SetSearch {
  const navigate = useNavigate({ from: '/$workspaceSlug/settings/usage' });
  return next =>
    void navigate({
      search: previous => {
        const merged: Record<string, string | undefined> = { ...previous, ...next };
        for (const [key, value] of Object.entries(merged)) if (!value) delete merged[key];
        return merged;
      },
      replace: true,
      resetScroll: false,
    });
}

type Context = {
  state: ExplorerState;
  set: SetSearch;
  custom: SetSearch;
  report: UsageReport;
  dims: UsageDimensions;
};

export function UsageExplorer({ workspaceId }: { workspaceId: string }) {
  const raw = useSearch({ from: '/$workspaceSlug/settings/usage' });
  const search = useMemo(() => usageSearchSchema.parse(raw), [raw]);
  const state = useMemo(() => readExplorerState(search), [search]);
  const query = useMemo(() => reportQuery(state), [state]);
  const { state: read, refresh } = useUsageReport(workspaceId, query);
  const directory = useMemberDirectory(workspaceId);
  const members = useMemo(() => {
    const list = directory.state.kind === 'ready' ? directory.state.data : [];
    return new Map<string, Member>(list.map(member => [member.id, member]));
  }, [directory.state]);
  const [last, setLast] = useState<{ report: UsageReport; groups: UsageDimension[] } | null>(null);
  if (read.kind === 'ready' && last?.report !== read.data) setLast({ report: read.data, groups: query.group });
  if (read.kind === 'loading' && last)
    return (
      <Explorer
        workspaceId={workspaceId}
        report={last.report}
        groups={last.groups}
        state={state}
        members={members}
        updating
      />
    );
  return (
    <ModelRead state={read} refresh={refresh} label="usage">
      {report => (
        <Explorer workspaceId={workspaceId} report={report} groups={query.group} state={state} members={members} />
      )}
    </ModelRead>
  );
}

function Explorer({
  workspaceId,
  report,
  groups,
  state: urlState,
  members,
  updating,
}: {
  workspaceId: string;
  report: UsageReport;
  groups: UsageDimension[];
  state: ExplorerState;
  members: ReadonlyMap<string, Member>;
  updating?: boolean;
}) {
  const set = useSetSearch();
  const state = { ...urlState, groups };
  const dims = useMemo(() => usageDimensions(report, members), [report, members]);
  const context: Context = { state, set, custom: next => set({ view: 'custom', ...next }), report, dims };
  const rows = useMemo(
    () =>
      searchRows(
        pivot(report, groups, (dimension, value) => dims[dimension].name(value)),
        state.query,
      ),
    [report, groups, dims, state.query],
  );
  const [controlsOpen, setControlsOpen] = useState(false);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const filterCount = Object.values(state.filters).filter(values => values?.length).length;
  const showCustomizeBar = customizeOpen || state.preset === 'custom' || filterCount > 0 || state.query.length > 0;
  const computeResources = useMemo(
    () => report.resources.filter(resource => resource.category === 'compute'),
    [report.resources],
  );
  const storageResources = useMemo(
    () => report.resources.filter(resource => resource.category === 'storage'),
    [report.resources],
  );

  const selectPreset = (value: string, mobile = false) => {
    if (value === 'custom') {
      if (mobile) setControlsOpen(true);
      else setCustomizeOpen(true);
      return set({ view: 'custom' });
    }
    if (!mobile) setCustomizeOpen(false);
    set({
      view: value === 'operations' ? undefined : (value as Preset),
      group: undefined,
      cols: undefined,
      measure: undefined,
      sort: undefined,
      chart: undefined,
    });
  };
  const customizeLabel = `Customize${filterCount ? ` (${filterCount})` : ''}`;

  return (
    <div className="space-y-6" aria-busy={updating}>
      <SourceSummary
        workspaceId={workspaceId}
        context={context}
        rows={rows}
        headerActions={
          <div className="flex flex-wrap items-center gap-2">
            <RangePicker context={context} />
            <Button variant="ghost" size="sm" disabled={!rows.length} onClick={() => downloadCsv(rows, context)}>
              <DownloadIcon size="sm" aria-hidden />
              Export
            </Button>
          </div>
        }
      />

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="hidden min-w-0 max-w-full overflow-x-auto sm:block">
            <Tabs value={state.preset} onValueChange={value => selectPreset(value)}>
              <TabsList variant="line" aria-label="Saved views">
                {(Object.keys(presets) as Exclude<Preset, 'custom'>[]).map(key => (
                  <TabsTrigger key={key} value={key}>
                    {presets[key].label}
                  </TabsTrigger>
                ))}
                {state.preset === 'custom' && <TabsTrigger value="custom">Custom</TabsTrigger>}
              </TabsList>
            </Tabs>
          </div>

          <div className="flex w-full items-center justify-between gap-2 sm:hidden">
            <Select value={state.preset} onValueChange={value => value && selectPreset(value, true)}>
              <SelectTrigger size="sm" width="fit" aria-label="Usage view">
                <SelectValue>{state.preset === 'custom' ? 'Custom' : presets[state.preset].label}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(presets) as Exclude<Preset, 'custom'>[]).map(key => (
                  <SelectItem key={key} value={key}>
                    {presets[key].label}
                  </SelectItem>
                ))}
                {state.preset === 'custom' && <SelectItem value="custom">Custom</SelectItem>}
              </SelectContent>
            </Select>
            <Button variant="outline" size="sm" onClick={() => setControlsOpen(true)}>
              <SlidersIcon size="sm" aria-hidden />
              {customizeLabel}
            </Button>
          </div>

          <div className="hidden items-center gap-2 md:flex">
            <Button
              variant={showCustomizeBar ? 'secondary' : 'ghost'}
              size="sm"
              aria-expanded={showCustomizeBar}
              onClick={() => setCustomizeOpen(open => !open)}
            >
              <SlidersIcon size="sm" aria-hidden />
              {customizeLabel}
            </Button>
          </div>
          <div className="hidden items-center gap-2 sm:flex md:hidden">
            <Button variant="outline" size="sm" onClick={() => setControlsOpen(true)}>
              <SlidersIcon size="sm" aria-hidden />
              {customizeLabel}
            </Button>
          </div>
        </div>

        {showCustomizeBar && (
          <div className="hidden flex-wrap items-center gap-2 rounded-lg border bg-muted/30 p-2.5 md:flex">
            <Controls context={context} />
          </div>
        )}
        <FilterChips context={context} />
        <Sheet open={controlsOpen} onOpenChange={setControlsOpen}>
          <SheetContent side="bottom">
            <SheetHeader>
              <SheetTitle>Group and filter</SheetTitle>
              <SheetDescription>Choose how to break down usage, and which rows to keep.</SheetDescription>
            </SheetHeader>
            <SheetBody>
              <div className="flex flex-col items-stretch gap-3 pb-6">
                <Controls context={context} stacked />
                <FilterChips context={context} />
              </div>
            </SheetBody>
          </SheetContent>
        </Sheet>
      </div>

      {report.rows.length ? (
        <>
          <ExplorerChart context={context} showMeasurePicker={showCustomizeBar} />
          <ExplorerTable rows={rows} context={context} />
        </>
      ) : (
        <StatePanel
          kind="empty"
          icon={ChartBarIcon}
          title={
            filterCount
              ? 'No usage matches these filters'
              : report.resources.length
                ? 'No model usage in this range'
                : 'No usage in this range'
          }
          description={filterCount ? 'Remove a filter or choose a longer time range.' : 'Try a different date range.'}
        >
          {filterCount > 0 && (
            <Button variant="outline" onClick={() => context.custom({ filter: undefined })}>
              Clear filters
            </Button>
          )}
        </StatePanel>
      )}

      {computeResources.length > 0 && (
        <ResourceSection
          id="usage-compute"
          title="Compute"
          description="Sandboxes, browser sessions, and agent or workflow runs paid from your TulipFarm budget."
          eventsLabel="Charges"
          eventsHint="Number of billed runs, sandbox windows, or browser sessions in this range."
          resources={computeResources}
        />
      )}

      {storageResources.length > 0 && (
        <ResourceSection
          id="usage-storage"
          title="Storage"
          description="Database, file, and published app storage metered daily from your TulipFarm budget."
          eventsLabel="Days billed"
          eventsHint="Number of UTC days this storage source was metered in this range."
          resources={storageResources}
        />
      )}

      {report.truncated && (
        <p className="max-w-prose text-sm text-muted-foreground">
          Showing the busiest groups only. Add a filter or choose fewer groups to see the rest; totals and the chart
          cover everything.
        </p>
      )}
    </div>
  );
}

function SourceSummary({
  workspaceId,
  context,
  rows,
  headerActions,
}: {
  workspaceId: string;
  context: Context;
  rows: PivotRow[];
  headerActions: ReactNode;
}) {
  const { report, state } = context;
  const api = useMemo(() => limitsApi(workspaceId), [workspaceId]);
  const [limits, setLimits] = useState<AssignmentLimits | null>(null);
  const [limitsStatus, setLimitsStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>(
    report.viewer.admin ? 'loading' : 'idle',
  );
  const [limitsRetry, setLimitsRetry] = useState(0);
  const [limitsOpened, setLimitsOpened] = useState(false);
  const [capOpen, setCapOpen] = useState(false);
  const [capDraft, setCapDraft] = useState('');
  const [limitsSaving, setLimitsSaving] = useState(false);
  const [capError, setCapError] = useState<string | null>(null);

  useEffect(() => {
    if (!report.viewer.admin) {
      setLimitsStatus('idle');
      return;
    }
    const controller = new AbortController();
    setLimitsStatus('loading');
    api
      .read(controller.signal)
      .then(data => {
        if (!controller.signal.aborted) {
          setLimits(data);
          setLimitsStatus('ready');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setLimitsStatus('error');
      });
    return () => controller.abort();
  }, [api, report.viewer.admin, limitsRetry]);

  const total = (paidBy: string) =>
    addMeasures(emptyMeasures(), report.options.paidBy?.find(option => option.value === paidBy) ?? emptyMeasures());
  const credits = total('credits');
  const resourceUsd = report.resources.reduce((sum, resource) => sum + resource.billedUsd, 0);
  const modelUsd = credits.billedUsd + total('key').billedUsd;
  const plans = total('plan');
  const keys = total('key');
  const connections = Object.values(report.labels.connections).filter(
    connection => report.viewer.admin || connection.ownerMembershipId === report.viewer.membershipId,
  );
  const limited = connections.filter(connection => connection.status.status === 'limit-reached').length;
  const reconnect = connections.filter(connection => connection.status.status === 'reconnect').length;
  const lowCopilot = connections.filter(connection => {
    const premium = connection.status.premiumRequests;
    return premium && premium.entitlement > 0 && premium.remaining / premium.entitlement < 0.1;
  });
  const days = rangeDays(state).length;
  const open = (paidBy: string) =>
    context.custom({ group: 'connection,model', filter: encodeFilters({ paidBy: [paidBy] }), sort: 'billedUsd:desc' });
  const balance = report.balance;
  const creditsPerUsd = limits?.creditsPerUsd ?? balance.creditsPerUsd ?? DEFAULT_CREDITS_PER_USD;
  const totalSpentUsd = modelUsd + resourceUsd;
  const tulipfarmSpentUsd = credits.billedUsd + resourceUsd;
  const dailyPaceUsd = days > 0 ? totalSpentUsd / days : 0;
  const tulipfarmDailyPaceUsd = days > 0 ? tulipfarmSpentUsd / days : 0;
  const monthlyForecastUsd = projectMonthlyUsd(totalSpentUsd, days);
  const dailyCapUsd = limits?.dailyCredits != null ? creditsToUsd(limits.dailyCredits, creditsPerUsd) : null;
  const parsedCap = resolveUsdCap(capDraft, limits?.dailyCredits ?? null, creditsPerUsd);
  const hasPlanAlert = limited > 0 || reconnect > 0 || lowCopilot.length > 0;
  const showSecondaryStrip = hasPlanAlert || plans.planValueUsd > 0 || keys.billedUsd > 0;

  const topDriver = useMemo(() => {
    const totalRowCost = rows.reduce((sum, row) => sum + row.billedUsd, 0);
    if (totalRowCost <= 0) return null;
    const sorted = [...rows].sort((a, b) => b.billedUsd - a.billedUsd);
    const top = sorted[0];
    if (!top || top.billedUsd <= 0) return null;
    return { label: top.label, share: Math.round((top.billedUsd / totalRowCost) * 100) };
  }, [rows]);

  const balanceLevel = balance.available !== null && balance.grace != null ? creditLevel(balance) : null;
  const overDailyCap = dailyCapUsd !== null && tulipfarmSpentUsd > 0 && tulipfarmDailyPaceUsd > dailyCapUsd;
  const driverSuffix = topDriver ? ` ${topDriver.label} is ${topDriver.share}% of model spend.` : '';
  const capPaceDetail =
    dailyCapUsd !== null
      ? `Averaging ${formatUsd(tulipfarmDailyPaceUsd)}/day on TulipFarm against your ${formatUsd(dailyCapUsd)}/day cap.${driverSuffix}`
      : `Averaging ${formatUsd(dailyPaceUsd)}/day across the last ${days} days.${driverSuffix}`;
  const status = (() => {
    if (balanceLevel === 'stopped') {
      return {
        variant: 'destructive' as const,
        label: 'Paused',
        detail: 'Workspace budget is exhausted — billed agent runs and tasks are paused.',
      };
    }
    if (balanceLevel === 'grace') {
      return {
        variant: 'warning' as const,
        label: 'Grace buffer',
        detail: budgetCaption(balance, creditsPerUsd),
      };
    }
    if (overDailyCap) {
      return {
        variant: 'warning' as const,
        label: 'Over daily cap',
        detail: capPaceDetail,
      };
    }
    if (hasPlanAlert) {
      return {
        variant: 'warning' as const,
        label: 'Action needed',
        detail: `${limited + reconnect + lowCopilot.length} member plan connection${limited + reconnect + lowCopilot.length === 1 ? '' : 's'} need attention.`,
      };
    }
    if (totalSpentUsd > 0) {
      return {
        variant: 'success' as const,
        label: 'On track',
        detail: capPaceDetail,
      };
    }
    return null;
  })();

  const spentCaption =
    modelUsd > 0 && resourceUsd > 0
      ? `${formatUsd(modelUsd)} models · ${formatUsd(resourceUsd)} compute & storage`
      : budgetCaption(balance, creditsPerUsd);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-3">
        {status && (
          <div className="mr-auto flex flex-wrap items-center gap-2 text-sm">
            <Badge variant={status.variant}>{status.label}</Badge>
            <span className="text-muted-foreground">{status.detail}</span>
          </div>
        )}
        {headerActions}
      </div>

      <Collapsible
        onOpenChange={open => {
          if (open) setLimitsOpened(true);
        }}
      >
        <section aria-label="Spend overview" className="grid gap-3 sm:grid-cols-3">
          <SourceCard
            icon={<WalletIcon size="sm" aria-hidden />}
            title={`Spent (${days} days)`}
            value={formatUsd(totalSpentUsd)}
            caption={spentCaption}
          />
          <SourceCard
            icon={<ChartBarIcon size="sm" aria-hidden />}
            title="Projected monthly"
            value={`${formatUsd(monthlyForecastUsd)} / mo`}
            caption={totalSpentUsd > 0 ? `~${formatUsd(dailyPaceUsd)}/day pace across ${days} days` : null}
          />
          <SourceCard
            icon={<SlidersIcon size="sm" aria-hidden />}
            title="Daily spend cap"
            value={
              limitsStatus === 'loading'
                ? 'Loading…'
                : limitsStatus === 'error'
                  ? 'Unavailable'
                  : dailyCapUsd !== null
                    ? `${formatUsd(dailyCapUsd)} / day`
                    : 'No cap'
            }
            caption={
              limitsStatus === 'loading'
                ? 'Checking workspace spend cap.'
                : limitsStatus === 'error'
                  ? 'Couldn’t load the workspace daily cap.'
                  : dailyCapUsd !== null
                    ? `Pauses agent tasks · ${limits?.timeZone.replaceAll('_', ' ') ?? 'UTC'}`
                    : report.viewer.admin
                      ? 'Set a cap to pause assigned agent tasks automatically.'
                      : 'Workspace admins can configure daily spend caps.'
            }
            action={
              report.viewer.admin && (
                <span className="flex flex-wrap items-center gap-x-1">
                  {limitsStatus === 'error' ? (
                    <Button variant="link" size="sm" onClick={() => setLimitsRetry(count => count + 1)}>
                      Retry
                    </Button>
                  ) : limits ? (
                    <Popover
                      open={capOpen}
                      onOpenChange={next => {
                        setCapOpen(next);
                        if (next) {
                          setCapError(null);
                          setCapDraft(
                            limits.dailyCredits === null ? '' : formatUsdInput(limits.dailyCredits, creditsPerUsd),
                          );
                        }
                      }}
                    >
                      <PopoverTrigger disabled={limitsSaving} render={<Button variant="link" size="sm" />}>
                        {dailyCapUsd !== null ? 'Edit cap' : 'Set daily cap'}
                      </PopoverTrigger>
                      <PopoverContent align="start" aria-label="Edit daily spend cap">
                        <div className="w-64 space-y-3 p-1">
                          <div className="space-y-1">
                            <span className="block text-sm font-medium">Daily spend cap ($)</span>
                            <p className="text-xs text-muted-foreground">
                              Assigned agent tasks pause automatically when daily spend hits this amount. Leave blank
                              for no cap.
                            </p>
                          </div>
                          <Input
                            aria-label="Daily spend cap in dollars"
                            inputMode="decimal"
                            placeholder="e.g. 25"
                            value={capDraft}
                            disabled={limitsSaving}
                            onChange={event => {
                              setCapError(null);
                              setCapDraft(event.target.value);
                            }}
                          />
                          {parsedCap.invalid && (
                            <p className="text-xs text-destructive">Enter a dollar amount like 15 or 25.50.</p>
                          )}
                          {capError && <p className="text-xs text-destructive">{capError}</p>}
                          <div className="flex items-center justify-end gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={limitsSaving}
                              onClick={() => setCapOpen(false)}
                            >
                              Cancel
                            </Button>
                            <Button
                              size="sm"
                              disabled={limitsSaving || parsedCap.invalid}
                              onClick={() => {
                                if (!limits || parsedCap.invalid) return;
                                setLimitsSaving(true);
                                setCapError(null);
                                api
                                  .save(
                                    {
                                      ...limits,
                                      dailyCredits: parsedCap.value,
                                    },
                                    AbortSignal.timeout(30_000),
                                  )
                                  .then(updated => {
                                    setLimits(updated);
                                    setCapOpen(false);
                                  })
                                  .catch(() => setCapError('Couldn’t save cap. Try again.'))
                                  .finally(() => setLimitsSaving(false));
                              }}
                            >
                              Save cap
                            </Button>
                          </div>
                        </div>
                      </PopoverContent>
                    </Popover>
                  ) : null}
                  <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>
                    Limits
                    <span className="inline-flex [[aria-expanded=true]_&]:rotate-180">
                      <ChevronDownIcon size="sm" aria-hidden="true" />
                    </span>
                  </CollapsibleTrigger>
                </span>
              )
            }
          />
        </section>
        {report.viewer.admin && limitsOpened && (
          <CollapsibleContent keepMounted>
            <div className="space-y-4 pt-4">
              {limitsStatus === 'error' ? (
                <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
                  Couldn’t load agent task limits.
                  <Button variant="outline" size="sm" onClick={() => setLimitsRetry(count => count + 1)}>
                    Retry agent limits
                  </Button>
                </div>
              ) : limits ? (
                <AssignmentLimitsForm
                  api={api}
                  saved={limits}
                  onSaved={setLimits}
                  saving={limitsSaving}
                  setSaving={setLimitsSaving}
                />
              ) : (
                <p role="status" className="text-sm text-muted-foreground">
                  Loading agent task limits…
                </p>
              )}
              <ExecutionBudgetsSettings workspaceId={workspaceId} creditsPerUsd={creditsPerUsd} />
            </div>
          </CollapsibleContent>
        )}
      </Collapsible>

      {showSecondaryStrip && (
        <section
          aria-label="Additional payment sources"
          className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-lg border px-4 py-2.5 text-sm"
        >
          {(hasPlanAlert || plans.planValueUsd > 0) && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <UserIcon size="sm" aria-hidden />
                Member plans
              </span>
              <span className="font-medium tabular-nums">
                {measureInfo.requests.format(plans.requests)} requests · ≈ {formatUsd(plans.planValueUsd)} value
              </span>
              {limited > 0 && <Badge variant="destructive">{limited} limit reached</Badge>}
              {reconnect > 0 && <Badge variant="warning">{reconnect} reconnect needed</Badge>}
              {lowCopilot.map(connection => (
                <Badge key={connection.id} variant="warning">
                  {copilotOwner(connection, context)}Copilot: {connection.status.premiumRequests!.remaining} left
                </Badge>
              ))}
              <Button variant="link" size="sm" onClick={() => open('plan')}>
                See plan usage
              </Button>
            </div>
          )}
          {keys.billedUsd > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <KeyIcon size="sm" aria-hidden />
                API keys
              </span>
              <span className="font-medium tabular-nums">
                {formatUsd(keys.billedUsd)} est. ({measureInfo.requests.format(keys.requests)} requests)
              </span>
              <Button variant="link" size="sm" onClick={() => open('key')}>
                See API key usage
              </Button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

function budgetCaption(balance: UsageReport['balance'], creditsPerUsd: number) {
  if (balance.available === null) return 'Unlimited workspace budget';
  const availableUsd = formatUsd(Math.max(0, creditsToUsd(balance.available, creditsPerUsd)));
  const grantedUsd = balance.granted !== null ? formatUsd(creditsToUsd(balance.granted, creditsPerUsd)) : null;
  if (balance.grace == null) {
    if (balance.available < 0) return 'Overdrawn workspace budget';
    return grantedUsd ? `${availableUsd} left of ${grantedUsd} budget` : `${availableUsd} budget remaining`;
  }
  const level = creditLevel(balance);
  if (level === 'stopped') return 'Paused: workspace budget exhausted';
  if (level === 'grace') {
    const graceLeft = formatUsd(Math.max(0, creditsToUsd(balance.available + balance.grace, creditsPerUsd)));
    return `Grace · ${graceLeft} grace buffer remaining`;
  }
  return grantedUsd ? `${availableUsd} left of ${grantedUsd} budget` : `${availableUsd} budget remaining`;
}

function SourceCard({
  icon,
  title,
  value,
  caption,
  action,
}: {
  icon: ReactNode;
  title: string;
  value: string;
  caption: string | null;
  action?: ReactNode;
}) {
  return (
    <div className={cardVariants({ size: 'sm', className: 'flex flex-col gap-1 px-4' })}>
      <span className="flex items-center gap-2 text-sm text-muted-foreground">
        {icon} {title}
      </span>
      <span className="text-2xl font-medium tabular-nums">{value}</span>
      {caption && <span className="text-xs text-muted-foreground">{caption}</span>}
      {action && <span className="mt-auto pt-2">{action}</span>}
    </div>
  );
}

function copilotOwner(connection: UsageConnection, context: Context) {
  if (!context.report.viewer.admin || connection.ownerMembershipId === context.report.viewer.membershipId) return '';
  const name = context.dims.member.name(connection.ownerMembershipId);
  return `${name.split(' ')[0]}’s `;
}

function RangePicker({ context }: { context: Context }) {
  const { state, set } = context;
  const [open, setOpen] = useState(false);
  const [pickingCustom, setPickingCustom] = useState(false);
  const [draft, setDraft] = useState<DateRange | undefined>();
  const short = (day: string) => dateOf(day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const label =
    state.range === 'custom'
      ? `${short(state.from)} – ${short(state.to)}`
      : state.range === '7'
        ? 'Last 7 days'
        : state.range === '90'
          ? 'Last 90 days'
          : 'Last 30 days';

  const selectPreset = (range: '7' | '30' | '90') => {
    set({ range: range === '30' ? undefined : range, from: undefined, to: undefined });
    setPickingCustom(false);
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={next => {
        setOpen(next);
        if (next) {
          setPickingCustom(state.range === 'custom');
          setDraft({ from: dateOf(state.from), to: dateOf(state.to) });
        } else {
          setPickingCustom(false);
        }
      }}
    >
      <PopoverTrigger render={<Button variant="outline" size="sm" aria-label="Time range" />}>
        <CalendarIcon size="sm" aria-hidden />
        {label}
        <ChevronDownIcon size="xs" aria-hidden />
      </PopoverTrigger>
      <PopoverContent align="end" size={pickingCustom ? 'picker' : 'menu'} aria-label="Choose a time range">
        {pickingCustom ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <span className="text-xs font-medium text-muted-foreground">Custom date range</span>
              <Button variant="link" size="sm" onClick={() => setPickingCustom(false)}>
                Presets
              </Button>
            </div>
            <Calendar
              mode="range"
              selected={draft}
              onSelect={next => {
                setDraft(next);
                if (next?.from && next.to) {
                  set({ range: 'custom', from: localDate(next.from), to: localDate(next.to) });
                  setOpen(false);
                }
              }}
              disabled={{ before: dateOf(earliestDay()), after: new Date() }}
              defaultMonth={dateOf(state.from)}
            />
          </div>
        ) : (
          <div className="flex w-44 flex-col gap-0.5 p-1">
            {(['7', '30', '90'] as const).map(value => (
              <Button
                key={value}
                variant={state.range === value ? 'secondary' : 'ghost'}
                size="sm"
                onClick={() => selectPreset(value)}
              >
                Last {value} days
              </Button>
            ))}
            <div className="my-1 border-t" />
            <Button
              variant={state.range === 'custom' ? 'secondary' : 'ghost'}
              size="sm"
              onClick={() => {
                setDraft({ from: dateOf(state.from), to: dateOf(state.to) });
                setPickingCustom(true);
              }}
            >
              Custom range…
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

function Controls({ context, stacked }: { context: Context; stacked?: boolean }) {
  const { state, dims } = context;
  const [first, second] = state.groups;
  const field = stacked ? 'flex flex-col gap-1.5' : 'flex items-center gap-2';
  const label = 'text-sm text-muted-foreground';
  const suffix = stacked ? '-sheet' : '';
  return (
    <>
      <div className={field}>
        <span className={label} id={`usage-group-1${suffix}`}>
          Group by
        </span>
        <Select
          value={first}
          onValueChange={value => {
            if (!value) return;
            context.custom({ group: [value, second === value ? undefined : second].filter(Boolean).join(',') });
          }}
        >
          <SelectTrigger size="sm" width={stacked ? 'full' : 'fit'} aria-labelledby={`usage-group-1${suffix}`}>
            <SelectValue>{first ? dims[first].label : ''}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {dimensionKeys.map(key => (
              <SelectItem key={key} value={key}>
                {dims[key].label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className={field}>
        <span className={label} id={`usage-group-2${suffix}`}>
          then by
        </span>
        <Select
          value={second ?? 'none'}
          onValueChange={value => {
            if (!value || !first) return;
            context.custom({ group: value === 'none' ? first : `${first},${value}` });
          }}
        >
          <SelectTrigger size="sm" width={stacked ? 'full' : 'fit'} aria-labelledby={`usage-group-2${suffix}`}>
            <SelectValue>{second ? dims[second].label : 'Nothing'}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="none">Nothing</SelectItem>
            {dimensionKeys
              .filter(key => key !== first)
              .map(key => (
                <SelectItem key={key} value={key}>
                  {dims[key].label}
                </SelectItem>
              ))}
          </SelectContent>
        </Select>
      </div>
      {stacked && (
        <div className={field}>
          <span className={label} id="usage-sort-by">
            Sort by
          </span>
          <Select
            value={state.sorting[0]?.id ?? 'requests'}
            onValueChange={value => value && context.set({ sort: `${value}:${value === 'label' ? 'asc' : 'desc'}` })}
          >
            <SelectTrigger size="sm" width="full" aria-labelledby="usage-sort-by">
              <SelectValue>
                {state.sorting[0]?.id === 'label'
                  ? 'Name'
                  : measureInfo[(state.sorting[0]?.id ?? 'requests') as UsageMeasure]?.label}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="label">Name</SelectItem>
              {measureKeys.map(key => (
                <SelectItem key={key} value={key}>
                  {measureInfo[key].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      <div className={stacked ? 'grid grid-cols-2 gap-2' : 'flex items-center gap-2'}>
        <AddFilter context={context} />
        <ColumnsMenu context={context} />
      </div>
      <div className={stacked ? 'w-full' : 'ml-auto w-56'}>
        <SearchField
          label="Search rows"
          value={state.query}
          onChange={value => context.set({ q: value || undefined })}
        />
      </div>
    </>
  );
}

function setFilter(context: Context, dimension: UsageFilterDimension, values: string[]) {
  context.custom({ filter: encodeFilters({ ...context.state.filters, [dimension]: values }) });
}

function FilterValues({ context, dimension }: { context: Context; dimension: UsageFilterDimension }) {
  const chosen = context.state.filters[dimension] ?? [];
  const options = [...(context.report.options[dimension] ?? [])].sort((a, b) => b.requests - a.requests);
  const values = [
    ...options.map(option => option.value),
    ...chosen.filter(value => !options.some(o => o.value === value)),
  ];
  const info = context.dims[dimension];
  if (!values.length) return <p className="px-2 py-1.5 text-sm text-muted-foreground">No values in this range</p>;
  return (
    <DropdownMenuGroup>
      {values.map(value => (
        <DropdownMenuCheckboxItem
          key={value}
          checked={chosen.includes(value)}
          closeOnClick={false}
          onCheckedChange={checked =>
            setFilter(context, dimension, checked ? [...chosen, value] : chosen.filter(item => item !== value))
          }
        >
          <span className="inline-flex items-center gap-2">
            {info.icon?.(value)}
            {info.name(value)}
          </span>
        </DropdownMenuCheckboxItem>
      ))}
    </DropdownMenuGroup>
  );
}

function AddFilter({ context }: { context: Context }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" />}>
        <AddIcon size="sm" aria-hidden />
        Add filter
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>Filter by</DropdownMenuLabel>
        {filterKeys.map(key => (
          <DropdownMenuSub key={key}>
            <DropdownMenuSubTrigger>{context.dims[key].label}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <FilterValues context={context} dimension={key} />
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ColumnsMenu({ context }: { context: Context }) {
  const { cols } = context.state;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" />}>
        Measures ({cols.length})
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuGroup>
          {measureKeys.map(key => (
            <DropdownMenuCheckboxItem
              key={key}
              checked={cols.includes(key)}
              closeOnClick={false}
              onCheckedChange={checked => {
                const next = measureKeys.filter(item => (item === key ? checked : cols.includes(item)));
                if (next.length) context.custom({ cols: next.join(',') });
              }}
            >
              {measureInfo[key].label}
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function FilterChips({ context }: { context: Context }) {
  const active = (Object.entries(context.state.filters) as [UsageFilterDimension, string[]][]).filter(
    ([, values]) => values.length,
  );
  if (!active.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-muted-foreground">
        <FilterIcon size="sm" aria-hidden />
      </span>
      {active.map(([dimension, values]) => {
        const info = context.dims[dimension];
        const names = values.map(info.name);
        const text = names.length > 2 ? `${names.slice(0, 2).join(', ')} +${names.length - 2}` : names.join(', ');
        return (
          <ButtonGroup key={dimension} aria-label={`${info.label} filter`}>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="outline" size="sm" />}>
                <span className="text-muted-foreground">{info.label}:</span>
                <span className="max-w-52 truncate">{text}</span>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <FilterValues context={context} dimension={dimension} />
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label={`Remove ${info.label} filter`}
              onClick={() => setFilter(context, dimension, [])}
            >
              <CloseIcon size="xs" aria-hidden />
            </Button>
          </ButtonGroup>
        );
      })}
      <Button variant="link" size="sm" onClick={() => context.custom({ filter: undefined })}>
        Clear all
      </Button>
    </div>
  );
}

type Point = { at: string; stack: string | null; measures: UsageMeasures };
const dayLabel = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });

function ExplorerChart({ context, showMeasurePicker }: { context: Context; showMeasurePicker?: boolean }) {
  const { state, report, dims } = context;
  const measure = state.chartMeasure;
  const info = measureInfo[measure];
  const [first, second] = state.groups;
  const timeFirst = isTime(first);
  const mode = timeFirst ? 'time' : state.chartMode;
  const stackDim = mode === 'time' ? (timeFirst ? (isTime(second) ? undefined : second) : first) : second;

  const points = useMemo<Point[]>(() => {
    if (mode === 'time' && !timeFirst)
      return report.series.map(({ date, key, ...measures }) => ({ at: date, stack: key, measures }));
    return report.rows.map(({ keys, ...measures }) => ({
      at: keys[0] ?? '',
      stack: stackDim ? (keys[1] ?? null) : null,
      measures,
    }));
  }, [report, mode, timeFirst, stackDim]);

  const { series, slotOf } = useMemo(() => {
    if (!stackDim)
      return { series: [{ key: 's0', label: info.label, color: chartPaletteColor(0) }], slotOf: () => 's0' };
    const totals = new Map<string, number>();
    for (const point of points)
      if (point.stack !== null) totals.set(point.stack, (totals.get(point.stack) ?? 0) + point.measures[measure]);
    const ranked = [...totals.entries()].filter(([, total]) => total > 0).sort((a, b) => b[1] - a[1]);
    const slots = new Map(ranked.map(([id], index) => [id, `s${Math.min(index, 5)}`]));
    const brandCounts = new Map<string, number>();
    const list: UsageSeries[] = ranked.slice(0, 5).map(([id], index) => {
      const brand = dims[stackDim].brand?.(id) ?? null;
      const seen = brand ? (brandCounts.get(brand) ?? 0) : 0;
      if (brand) brandCounts.set(brand, seen + 1);
      return {
        key: `s${index}`,
        label: dims[stackDim].name(id),
        color: seriesBrandColor(brand, seen, index),
      };
    });
    if (ranked.length > 5) list.push({ key: 's5', label: `${ranked.length - 5} more`, color: chartPaletteColor(5) });
    return { series: list, slotOf: (point: Point) => slots.get(point.stack ?? '') ?? 's5' };
  }, [points, stackDim, measure, dims, info.label]);

  const daily = useMemo(() => {
    const weekly = first === 'week' && mode === 'time';
    const days = weekly ? [...new Set(points.map(point => point.at))].sort() : rangeDays(state);
    const rows = new Map<string, ChartRow>(
      days.map(day => [day, { category: dayLabel.format(new Date(`${day}T00:00:00Z`)) }]),
    );
    for (const point of points) {
      const row = rows.get(point.at);
      if (!row) continue;
      const key = slotOf(point);
      row[key] = ((row[key] as number | undefined) ?? 0) + point.measures[measure];
    }
    return [...rows.values()];
  }, [points, slotOf, measure, first, mode, state.from, state.to]);

  const breakdown = useMemo(() => {
    if (mode !== 'group' || !first)
      return { rows: [] as BreakdownRow[], grandTotal: 0, totalGroups: 0, legend: undefined };
    const firstDim = dims[first];
    const secondDim = second ? dims[second] : null;
    const primaryBranded = Boolean(firstDim.brand);
    const secondaryBranded = Boolean(secondDim?.brand);
    const grouped = new Map<string, { total: number; parts: Map<string, number> }>();
    const stackTotals = new Map<string, number>();
    let grandTotal = 0;

    for (const point of points) {
      const amount = point.measures[measure];
      if (amount <= 0) continue;
      grandTotal += amount;
      const entry = grouped.get(point.at) ?? { total: 0, parts: new Map<string, number>() };
      entry.total += amount;
      if (second && point.stack !== null) {
        entry.parts.set(point.stack, (entry.parts.get(point.stack) ?? 0) + amount);
        stackTotals.set(point.stack, (stackTotals.get(point.stack) ?? 0) + amount);
      }
      grouped.set(point.at, entry);
    }

    const sortedGroups = [...grouped.entries()].sort((a, b) => b[1].total - a[1].total);
    const rankedStacks = [...stackTotals.entries()].sort((a, b) => b[1] - a[1]);
    const stackIndex = new Map(rankedStacks.map(([id], index) => [id, index]));

    const colorBySecondary = Boolean(secondDim) && !primaryBranded;
    const legend: BreakdownLegendItem[] | undefined = colorBySecondary
      ? rankedStacks.slice(0, 5).map(([id], index) => ({
          id,
          label: secondDim!.name(id),
          tone: brandTone(secondDim!.brand?.(id)) ?? fallbackTone(index),
          icon: secondaryBranded ? secondDim!.icon?.(id) : undefined,
        }))
      : undefined;

    const rows: BreakdownRow[] = sortedGroups.slice(0, 8).map(([id, entry], rowIndex) => {
      const rowTone = brandTone(firstDim.brand?.(id)) ?? fallbackTone(rowIndex);
      const segments: BreakdownSegment[] =
        secondDim && entry.parts.size > 0
          ? [...entry.parts.entries()]
              .sort((a, b) => b[1] - a[1])
              .map(([partId, value], partIndex) => {
                const segTone = colorBySecondary
                  ? (brandTone(secondDim.brand?.(partId)) ?? fallbackTone(stackIndex.get(partId) ?? partIndex))
                  : rowTone;
                const shade = colorBySecondary ? 0 : (Math.min(partIndex, 3) as 0 | 1 | 2 | 3);
                return {
                  id: partId,
                  label: secondDim.name(partId),
                  value,
                  tone: segTone,
                  shade,
                };
              })
          : [{ id, label: firstDim.name(id), value: entry.total, tone: rowTone, shade: 0 }];

      return {
        id,
        label: firstDim.name(id),
        total: entry.total,
        tone: rowTone,
        icon: firstDim.icon?.(id),
        segments,
      };
    });

    return { rows, grandTotal, totalGroups: sortedGroups.length, legend };
  }, [points, mode, first, second, measure, dims]);

  const title =
    mode === 'time'
      ? `${info.label} per ${first === 'week' ? 'week' : 'day'}${stackDim ? `, by ${dims[stackDim].label.toLowerCase()}` : ''}`
      : `${info.label} by ${dims[first!].label.toLowerCase()}${second ? `, split by ${dims[second].label.toLowerCase()}` : ''}`;

  return (
    <section aria-labelledby="usage-chart" className="space-y-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 id="usage-chart" className="text-sm font-medium">
            {title}
          </h2>
          {mode === 'group' && breakdown.grandTotal > 0 && (
            <span className="text-xs text-muted-foreground tabular-nums">
              {info.format(breakdown.grandTotal)}{' '}
              {measure === 'billedUsd' && report.resources.length > 0 ? 'model spend' : 'total'}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {showMeasurePicker && (
            <Select value={measure} onValueChange={next => next && context.custom({ measure: next })}>
              <SelectTrigger size="sm" aria-label="Chart measure">
                <SelectValue>{info.label}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {measureKeys.map(key => (
                  <SelectItem key={key} value={key}>
                    {measureInfo[key].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {!timeFirst && (
            <ToggleGroup
              value={[mode]}
              onValueChange={next => next[0] && context.set({ chart: next[0] === 'time' ? 'time' : undefined })}
              variant="outline"
              size="sm"
              aria-label="Chart layout"
            >
              <ToggleGroupItem value="group">Breakdown</ToggleGroupItem>
              <ToggleGroupItem value="time">Daily trend</ToggleGroupItem>
            </ToggleGroup>
          )}
        </div>
      </div>
      {measure === 'planValueUsd' && (
        <p className="text-xs text-muted-foreground">
          Value at list price. Members’ plans pay the provider; any TulipFarm fee shows as credits.
        </p>
      )}
      {mode === 'time' ? (
        <CategoryChart
          rows={daily}
          category="category"
          series={series}
          stack="stacked"
          title={title}
          valueFormatter={info.format}
        />
      ) : (
        <UsageBreakdownChart
          rows={breakdown.rows}
          grandTotal={breakdown.grandTotal}
          totalGroups={breakdown.totalGroups}
          title={title}
          valueFormatter={info.format}
          legend={breakdown.legend}
        />
      )}
    </section>
  );
}

function ConnectionStatus({ value, context }: { value: string; context: Context }) {
  const { report } = context;
  if (value === 'credits')
    return (
      <span className="text-xs text-muted-foreground">
        {report.balance.available === null
          ? 'Unlimited'
          : report.balance.grace != null && creditLevel(report.balance) === 'stopped'
            ? 'Paused: out of credits'
            : report.balance.grace != null && creditLevel(report.balance) === 'grace'
              ? `${formatNumber(report.balance.available + report.balance.grace)} grace credits left`
              : report.balance.available < 0
                ? `${formatNumber(-report.balance.available)} credits overdrawn`
                : `${formatNumber(report.balance.available)} credits left`}
      </span>
    );
  const connection = report.labels.connections[value];
  if (!connection) return null;
  const { status, limitedAt, premiumRequests } = connection.status;
  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      {status === 'reconnect' ? (
        <Badge variant="warning">Reconnect needed</Badge>
      ) : status === 'limit-reached' ? (
        <span className="inline-flex flex-wrap items-center gap-1">
          <Badge variant="destructive">Limit reached</Badge>
          {limitedAt && <span className="text-xs text-muted-foreground">{timeAgo(limitedAt)}</span>}
        </span>
      ) : premiumRequests ? (
        <QuotaBar remaining={premiumRequests.remaining} entitlement={premiumRequests.entitlement} />
      ) : (
        <Badge variant="success">Available</Badge>
      )}
      <Button
        variant="link"
        size="sm"
        nativeButton={false}
        render={<a href={planUsageUrls[connection.provider]} target="_blank" rel="noopener noreferrer" />}
      >
        Manage usage
        <ArrowUpRightIcon size="xs" aria-hidden />
        <span className="sr-only"> on {planLabels[connection.provider]} (opens in a new tab)</span>
      </Button>
    </span>
  );
}

function QuotaBar({ remaining, entitlement }: { remaining: number; entitlement: number }) {
  const share = entitlement > 0 ? Math.min(1, Math.max(0, remaining / entitlement)) : 0;
  const low = share < 0.1;
  return (
    <span className="inline-flex min-w-36 flex-col gap-1">
      <span className="text-xs">
        <span className={low ? 'font-medium text-destructive' : 'font-medium'}>{remaining.toLocaleString()}</span>
        <span className="text-muted-foreground"> of {entitlement.toLocaleString()} premium requests left</span>
      </span>
      <Progress value={Math.round(share * 100)} aria-hidden />
    </span>
  );
}

function RowLabel({ row, context }: { row: PivotRow; context: Context }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      {context.dims[row.dimension].icon?.(row.value)}
      <span className="truncate">{row.label}</span>
    </span>
  );
}

function ExplorerTable({ rows, context }: { rows: PivotRow[]; context: Context }) {
  const { state, dims } = context;
  const [expanded, setExpanded] = useState<TableState['expanded']>({});
  const showStatus = state.groups.includes('connection');
  const columns = useMemo<TableColumn<PivotRow>[]>(
    () => [
      {
        key: 'label',
        header: state.groups.map(key => dims[key].label).join(' › '),
        sort: true,
        pin: 'left',
        width: 240,
        cell: row => <RowLabel row={row} context={context} />,
      },
      ...(showStatus
        ? [
            {
              key: 'value' as const,
              header: 'Status',
              width: 230,
              cell: (row: PivotRow) =>
                row.dimension === 'connection' ? <ConnectionStatus value={row.value} context={context} /> : null,
            },
          ]
        : []),
      ...state.cols.map((key): TableColumn<PivotRow> => ({
        key,
        header: measureInfo[key].label,
        ...(measureInfo[key].hint ? { hint: measureInfo[key].hint } : {}),
        align: 'right',
        width: 116,
        sort: true,
        aggregate: 'sum',
        formatAggregate: measureInfo[key].format,
        cell: row => (
          <span
            className={
              key === 'planValueUsd'
                ? 'text-muted-foreground tabular-nums'
                : key === 'fallbacks' && row.fallbacks
                  ? 'font-medium text-warning tabular-nums'
                  : 'tabular-nums'
            }
          >
            {measureInfo[key].format(row[key])}
          </span>
        ),
      })),
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.groups.join(','), state.cols.join(','), showStatus, dims],
  );
  const allOpen = expanded === true;
  return (
    <section aria-labelledby="usage-table" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h2 id="usage-table" className="text-sm font-medium">
          {rows.length} {rows.length === 1 ? 'row' : 'rows'}
        </h2>
        {state.groups.length > 1 && (
          <span className="hidden md:inline-flex">
            <Button variant="ghost" size="sm" onClick={() => setExpanded(allOpen ? {} : true)}>
              {allOpen ? 'Collapse all' : 'Expand all'}
            </Button>
          </span>
        )}
      </div>
      <MobileRows rows={rows} context={context} />
      <div className="hidden md:block">
        <Table
          key={state.groups.join(',')}
          aria-label="Usage breakdown"
          data={rows}
          columns={columns}
          getRowId={row => row.id}
          getSubRows={row => row.subRows}
          narrow="scroll"
          state={{ sorting: state.sorting, expanded }}
          onStateChange={next => {
            setExpanded(next.expanded);
            const sort = next.sorting[0];
            const current = state.sorting[0];
            if (sort && (sort.id !== current?.id || sort.desc !== current.desc))
              context.set({ sort: `${sort.id}:${sort.desc ? 'desc' : 'asc'}` });
          }}
          empty="No usage matches this search."
        />
      </div>
    </section>
  );
}

function MobileRows({ rows, context }: { rows: PivotRow[]; context: Context }) {
  const { state } = context;
  const [open, setOpen] = useState<Set<string>>(new Set());
  const total = totalOf(rows);
  const [primary, ...rest] = state.cols;
  if (!rows.length) return <p className="text-sm text-muted-foreground md:hidden">No usage matches this search.</p>;
  const values = (row: UsageMeasures, keys: UsageMeasure[]) => (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
      {keys.map(key => (
        <div key={key} className="flex items-baseline justify-between gap-2">
          <dt className="text-muted-foreground">{measureInfo[key].label}</dt>
          <dd className="tabular-nums">{measureInfo[key].format(row[key])}</dd>
        </div>
      ))}
    </dl>
  );
  return (
    <ul className="space-y-2 md:hidden" aria-label="Usage breakdown">
      {sortRows(rows, state.sorting).map(row => {
        const expanded = open.has(row.id);
        return (
          <li key={row.id} className="space-y-2 rounded-lg border p-3">
            <div className="flex items-center justify-between gap-3">
              <span className="min-w-0 font-medium">
                <RowLabel row={row} context={context} />
              </span>
              {primary && (
                <span className="shrink-0 text-right">
                  <span className="block font-medium tabular-nums">{measureInfo[primary].format(row[primary])}</span>
                  <span className="block text-xs text-muted-foreground">{measureInfo[primary].label}</span>
                </span>
              )}
            </div>
            {row.dimension === 'connection' && <ConnectionStatus value={row.value} context={context} />}
            {values(row, rest)}
            {row.subRows?.length ? (
              <div className="border-t pt-2">
                <Button
                  variant="ghost"
                  size="sm"
                  aria-expanded={expanded}
                  onClick={() =>
                    setOpen(current => {
                      const next = new Set(current);
                      if (expanded) next.delete(row.id);
                      else next.add(row.id);
                      return next;
                    })
                  }
                >
                  {expanded ? <ChevronDownIcon size="sm" aria-hidden /> : <ChevronRightIcon size="sm" aria-hidden />}
                  {context.dims[row.subRows[0]!.dimension].label} ({row.subRows.length})
                </Button>
                {expanded && (
                  <ul className="mt-1 space-y-2">
                    {sortRows(row.subRows, state.sorting).map(sub => (
                      <li key={sub.id} className="space-y-1 rounded-md bg-muted/40 p-2">
                        <div className="flex items-center justify-between gap-3 text-sm">
                          <RowLabel row={sub} context={context} />
                          {primary && (
                            <span className="shrink-0 tabular-nums">{measureInfo[primary].format(sub[primary])}</span>
                          )}
                        </div>
                        {sub.dimension === 'connection' && <ConnectionStatus value={sub.value} context={context} />}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}
          </li>
        );
      })}
      <li className="space-y-2 rounded-lg border bg-muted/40 p-3">
        <div className="flex items-center justify-between gap-3 font-medium">
          <span>Total</span>
          {primary && <span className="tabular-nums">{measureInfo[primary].format(total[primary])}</span>}
        </div>
        {values(total, rest)}
      </li>
    </ul>
  );
}

function downloadCsv(rows: PivotRow[], context: Context) {
  const csv = usageCsv(rows, context.state, dimension => context.dims[dimension].label);
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  link.download = `usage-${context.state.from}-to-${context.state.to}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}
