import { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import { Button } from '@tulipfarm/sprout/button';
import { Input } from '@tulipfarm/sprout/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson } from '@/lib/http';
import { DEFAULT_CREDITS_PER_USD, formatUsdInput, parseUsdCap } from '@/features/usage/usage-model';

const credits = z.number().int().min(1).max(1_000_000).nullable();
const limitsSchema = z.object({
  workspace: z.number().int().min(1).max(100),
  timeZone: z.string(),
  dailyCredits: credits,
  creditsPerUsd: z.number().positive().default(DEFAULT_CREDITS_PER_USD),
  agents: z.array(
    z.object({
      agentId: z.uuid(),
      name: z.string(),
      concurrent: z.number().int().min(1).max(20),
      dailyRuns: z.number().int().min(1).max(10000).nullable(),
      dailyCredits: credits,
    }),
  ),
});
export type AssignmentLimits = z.infer<typeof limitsSchema>;

export function limitsApi(workspaceId: string) {
  const url = `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/assignment-limits`;
  async function request(signal: AbortSignal, body?: unknown) {
    const response = await jsonResponse(url, {
      method: body ? 'PUT' : 'GET',
      signal,
      cache: 'no-store',
      ...(body ? { body } : {}),
    });
    if (!response.ok) throw new Error('assignment-limits-failed');
    return limitsSchema.parse(await readJson(response));
  }
  return {
    read: (signal: AbortSignal) => request(signal),
    save: (limits: AssignmentLimits, signal: AbortSignal) =>
      request(signal, {
        workspace: limits.workspace,
        timeZone: limits.timeZone,
        dailyCredits: limits.dailyCredits,
        agents: limits.agents.map(({ agentId, concurrent, dailyRuns, dailyCredits }) => ({
          agentId,
          concurrent,
          dailyRuns,
          dailyCredits,
        })),
      }),
  };
}

const whole = (text: string, min: number, max: number) => {
  const value = Number(text);
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
};
const optional = (text: string | undefined, max: number) => {
  const trimmed = text?.trim() ?? '';
  if (!trimmed) return { value: null, invalid: false };
  const value = whole(trimmed, 1, max);
  return { value, invalid: value === null };
};
const zones = (current: string) => {
  const known = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return [...new Set(['UTC', current, ...known])];
};

export function AssignmentLimitsSettings({ workspaceId, agentId }: { workspaceId: string; agentId?: string }) {
  const api = useMemo(() => limitsApi(workspaceId), [workspaceId]);
  const [saved, setSaved] = useState<AssignmentLimits | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [showAgents, setShowAgents] = useState(!!agentId);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const fill = (limits: AssignmentLimits) => {
    const rate = limits.creditsPerUsd;
    setSaved(limits);
    setDraft({
      workspace: String(limits.workspace),
      timeZone: limits.timeZone,
      credits: limits.dailyCredits === null ? '' : formatUsdInput(limits.dailyCredits, rate),
      ...Object.fromEntries(
        limits.agents.flatMap(agent => [
          [`${agent.agentId}:concurrent`, String(agent.concurrent)],
          [`${agent.agentId}:daily`, agent.dailyRuns === null ? '' : String(agent.dailyRuns)],
          [`${agent.agentId}:credits`, agent.dailyCredits === null ? '' : formatUsdInput(agent.dailyCredits, rate)],
        ]),
      ),
    });
  };
  useEffect(() => {
    const controller = new AbortController();
    api
      .read(controller.signal)
      .then(fill)
      .catch(() => {
        if (!controller.signal.aborted) setError('Couldn’t load assignment limits. Refresh to try again.');
      });
    return () => controller.abort();
  }, [api]);
  if (!saved && !error) return null;
  if (agentId && saved && !saved.agents.some(agent => agent.agentId === agentId)) return null;
  const creditsPerUsd = saved?.creditsPerUsd ?? DEFAULT_CREDITS_PER_USD;
  const resolveCap = (raw: string | undefined, savedCredits: number | null) => {
    const initial = savedCredits === null ? '' : formatUsdInput(savedCredits, creditsPerUsd);
    if ((raw ?? '') === initial) return { value: savedCredits, invalid: false };
    return parseUsdCap(raw, creditsPerUsd);
  };
  const workspaceCredits = resolveCap(draft.credits, saved?.dailyCredits ?? null);
  const next = saved && {
    workspace: whole(draft.workspace ?? '', 1, 100),
    timeZone: draft.timeZone ?? saved.timeZone,
    dailyCredits: workspaceCredits.value,
    agents: saved.agents.map(agent => {
      const runs = optional(draft[`${agent.agentId}:daily`], 10000);
      const spend = resolveCap(draft[`${agent.agentId}:credits`], agent.dailyCredits);
      return {
        ...agent,
        concurrent: whole(draft[`${agent.agentId}:concurrent`] ?? '', 1, 20),
        dailyRuns: runs.value,
        dailyCredits: spend.value,
        dailyInvalid: runs.invalid || spend.invalid,
      };
    }),
  };
  const invalid =
    !next ||
    next.workspace === null ||
    workspaceCredits.invalid ||
    next.agents.some(agent => agent.concurrent === null || agent.dailyInvalid);
  const field = (key: string, label: string, placeholder?: string, inputMode: 'numeric' | 'decimal' = 'numeric') => (
    <Input
      aria-label={label}
      inputMode={inputMode}
      value={draft[key] ?? ''}
      placeholder={placeholder}
      disabled={saving}
      onChange={event => {
        setNotice(null);
        setDraft(previous => ({ ...previous, [key]: event.target.value }));
      }}
    />
  );
  const visibleAgents = saved?.agents.filter(agent => !agentId || agent.agentId === agentId) ?? [];
  return (
    <SettingsGroup title="Agent task limits" titleId="assignment-limits-heading">
      {!agentId && (
        <>
          <SettingsRow
            label="Agents working at once"
            description="Maximum assigned tasks all agents in this workspace can run at the same time (1 to 100)."
          >
            {saved && field('workspace', 'Agents working at once')}
          </SettingsRow>
          <SettingsRow
            label="Daily spend cap ($)"
            description="Maximum dollars assigned agent tasks can spend each day. Tasks pause automatically once reached. Leave empty for no cap."
          >
            {saved && field('credits', 'Daily spend cap in dollars', 'No cap', 'decimal')}
          </SettingsRow>
          <SettingsRow
            label="Day starts in"
            description="Daily run and spend caps reset at midnight in this time zone."
          >
            {saved && (
              <Select
                value={draft.timeZone ?? saved.timeZone}
                disabled={saving}
                onValueChange={value => {
                  if (!value) return;
                  setNotice(null);
                  setDraft(previous => ({ ...previous, timeZone: value }));
                }}
                items={zones(saved.timeZone).map(zone => ({ value: zone, label: zone.replaceAll('_', ' ') }))}
              >
                <SelectTrigger aria-label="Day starts in">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {zones(saved.timeZone).map(zone => (
                    <SelectItem key={zone} value={zone}>
                      {zone.replaceAll('_', ' ')}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </SettingsRow>
        </>
      )}
      {!agentId && visibleAgents.length > 0 && (
        <SettingsRow
          label={`Per-agent limits (${visibleAgents.length})`}
          description="Set concurrent tasks (1–20), daily runs, and daily spend caps ($) for individual agents. Leave daily boxes empty for no cap."
        >
          <Button variant="outline" size="sm" onClick={() => setShowAgents(current => !current)}>
            {showAgents ? 'Hide agent limits' : 'Customize per agent'}
          </Button>
        </SettingsRow>
      )}
      {(showAgents || !!agentId) &&
        visibleAgents.map(agent => (
          <SettingsRow
            key={agent.agentId}
            label={agent.name}
            description={
              agentId
                ? 'Tasks this agent works on at once (1 to 20), plus optional daily run and spend caps ($).'
                : undefined
            }
          >
            <div className="grid grid-cols-3 gap-2">
              <div className="space-y-1">
                <span className="block text-xs text-muted-foreground">At once</span>
                {field(`${agent.agentId}:concurrent`, `${agent.name}, tasks at once`)}
              </div>
              <div className="space-y-1">
                <span className="block text-xs text-muted-foreground">Runs / day</span>
                {field(`${agent.agentId}:daily`, `${agent.name}, runs a day`, 'No cap')}
              </div>
              <div className="space-y-1">
                <span className="block text-xs text-muted-foreground">Daily cap ($)</span>
                {field(`${agent.agentId}:credits`, `${agent.name}, daily spend cap in dollars`, 'No cap', 'decimal')}
              </div>
            </div>
          </SettingsRow>
        ))}
      {saved && (
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <Button
            disabled={saving || invalid}
            onClick={() => {
              if (!next || invalid || next.workspace === null) return;
              setSaving(true);
              setError(null);
              api
                .save(
                  {
                    workspace: next.workspace,
                    timeZone: next.timeZone,
                    dailyCredits: next.dailyCredits,
                    creditsPerUsd,
                    agents: next.agents.map(agent => ({
                      agentId: agent.agentId,
                      name: agent.name,
                      concurrent: agent.concurrent ?? 1,
                      dailyRuns: agent.dailyRuns,
                      dailyCredits: agent.dailyCredits,
                    })),
                  },
                  AbortSignal.timeout(30_000),
                )
                .then(limits => {
                  fill(limits);
                  setNotice('Limits saved.');
                })
                .catch(() => setError('Couldn’t save these limits. Try again.'))
                .finally(() => setSaving(false));
            }}
          >
            Save limits
          </Button>
          {invalid && <span className="text-sm text-muted-foreground">Enter valid numbers within each range.</span>}
          {notice && (
            <span role="status" className="text-sm text-muted-foreground">
              {notice}
            </span>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="px-4 py-3 text-sm text-destructive">
          {error}
        </p>
      )}
    </SettingsGroup>
  );
}
