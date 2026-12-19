import { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import { Button } from '@tulipfarm/sprout/button';
import { Input } from '@tulipfarm/sprout/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson } from '@/lib/http';
import { DEFAULT_CREDITS_PER_USD, formatUsdInput, resolveUsdCap } from '@/features/usage/usage-model';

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

export function AssignmentLimitsSettings({ workspaceId, agentId }: { workspaceId: string; agentId: string }) {
  const api = useMemo(() => limitsApi(workspaceId), [workspaceId]);
  const [saved, setSaved] = useState<AssignmentLimits | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    api
      .read(controller.signal)
      .then(setSaved)
      .catch(() => {
        if (!controller.signal.aborted) setError('Couldn’t load assignment limits. Refresh to try again.');
      });
    return () => controller.abort();
  }, [api]);
  if (error)
    return (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    );
  if (!saved || !saved.agents.some(agent => agent.agentId === agentId)) return null;
  return (
    <AssignmentLimitsForm
      api={api}
      saved={saved}
      onSaved={setSaved}
      saving={saving}
      setSaving={setSaving}
      agentId={agentId}
    />
  );
}

function limitsDraft(limits: AssignmentLimits): Record<string, string> {
  return {
    workspace: String(limits.workspace),
    timeZone: limits.timeZone,
    ...Object.fromEntries(
      limits.agents.flatMap(agent => [
        [`${agent.agentId}:concurrent`, String(agent.concurrent)],
        [`${agent.agentId}:daily`, agent.dailyRuns === null ? '' : String(agent.dailyRuns)],
        [
          `${agent.agentId}:credits`,
          agent.dailyCredits === null ? '' : formatUsdInput(agent.dailyCredits, limits.creditsPerUsd),
        ],
      ]),
    ),
  };
}

export function AssignmentLimitsForm({
  api,
  saved,
  onSaved,
  saving,
  setSaving,
  agentId,
}: {
  api: ReturnType<typeof limitsApi>;
  saved: AssignmentLimits;
  onSaved: (limits: AssignmentLimits) => void;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  agentId?: string;
}) {
  const [draft, setDraft] = useState(() => limitsDraft(saved));
  const [showAgents, setShowAgents] = useState(!!agentId);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const creditsPerUsd = saved.creditsPerUsd;
  const next = {
    workspace: whole(draft.workspace ?? '', 1, 100),
    timeZone: draft.timeZone ?? saved.timeZone,
    dailyCredits: saved.dailyCredits,
    agents: saved.agents.map(agent => {
      const runs = optional(draft[`${agent.agentId}:daily`], 10000);
      const spend = resolveUsdCap(draft[`${agent.agentId}:credits`], agent.dailyCredits, creditsPerUsd);
      return {
        ...agent,
        concurrent: whole(draft[`${agent.agentId}:concurrent`] ?? '', 1, 20),
        dailyRuns: runs.value,
        dailyCredits: spend.value,
        dailyInvalid: runs.invalid || spend.invalid,
      };
    }),
  };
  const invalid = next.workspace === null || next.agents.some(agent => agent.concurrent === null || agent.dailyInvalid);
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
  const visibleAgents = saved.agents.filter(agent => !agentId || agent.agentId === agentId);
  return (
    <SettingsGroup title="Agent task limits" titleId="assignment-limits-heading">
      {!agentId && (
        <>
          <SettingsRow
            label="Agents working at once"
            description="Maximum assigned tasks all agents in this workspace can run at the same time (1 to 100)."
          >
            {field('workspace', 'Agents working at once')}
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
              if (invalid || next.workspace === null) return;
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
                  onSaved(limits);
                  setDraft(limitsDraft(limits));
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
