import { useEffect, useMemo, useState } from 'react';
import { z } from 'zod';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@tulipfarm/sprout/collapsible';
import { ChevronDownIcon } from '@tulipfarm/icons';
import { formatUsdInput, resolveUsdCap } from '@/features/usage/usage-model';
import { Input } from '@tulipfarm/sprout/input';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson } from '@/lib/http';

const executionBudgetsSchema = z.object({
  revision: z.number().int().nonnegative(),
  taskToolCalls: z.number().int().min(1).max(20000),
  taskActiveMilliseconds: z.number().int().min(1000).max(86400000),
  taskCredits: z.number().int().min(1).max(200000),
  planSliceToolCalls: z.number().int().min(1).max(20000),
  canManage: z.boolean(),
});

type ExecutionBudgets = z.infer<typeof executionBudgetsSchema>;

function executionBudgetsApi(workspaceId: string) {
  const url = `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/settings/execution-budgets`;
  async function request(signal: AbortSignal, body?: unknown) {
    const response = await jsonResponse(url, {
      method: body ? 'PUT' : 'GET',
      signal,
      cache: 'no-store',
      ...(body ? { body } : {}),
    });
    if (!response.ok) {
      const detail = await readJson(response).catch(() => null);
      const code =
        detail && typeof detail === 'object' && 'error' in detail && typeof detail.error === 'string'
          ? detail.error
          : 'execution-budgets-failed';
      throw new Error(code);
    }
    return executionBudgetsSchema.parse(await readJson(response));
  }
  return {
    read: (signal: AbortSignal) => request(signal),
    save: (
      input: {
        expectedRevision: number;
        taskToolCalls: number;
        taskActiveMilliseconds: number;
        taskCredits: number;
        planSliceToolCalls: number;
      },
      signal: AbortSignal,
    ) => request(signal, input),
  };
}

const parseBoundedInteger = (text: string, min: number, max: number) => {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
};

const millisecondsToMinutes = (milliseconds: number) => Math.max(1, Math.round(milliseconds / 60000));

export function ExecutionBudgetsSettings({
  workspaceId,
  creditsPerUsd,
}: {
  workspaceId: string;
  creditsPerUsd: number;
}) {
  const api = useMemo(() => executionBudgetsApi(workspaceId), [workspaceId]);
  const [saved, setSaved] = useState<ExecutionBudgets | null>(null);
  const [draft, setDraft] = useState({
    taskToolCalls: '',
    taskActiveMinutes: '',
    spendUsd: null as string | null,
    planSliceToolCalls: '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const fill = (budgets: ExecutionBudgets) => {
    setSaved(budgets);
    setDraft({
      taskToolCalls: String(budgets.taskToolCalls),
      taskActiveMinutes: String(millisecondsToMinutes(budgets.taskActiveMilliseconds)),
      spendUsd: null,
      planSliceToolCalls: String(budgets.planSliceToolCalls),
    });
  };

  useEffect(() => {
    const controller = new AbortController();
    api
      .read(controller.signal)
      .then(fill)
      .catch(() => {
        if (!controller.signal.aborted) setError('Could not load execution budgets. Refresh to try again.');
      });
    return () => controller.abort();
  }, [api]);

  if (!saved && !error)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading run limits…
      </p>
    );

  const taskToolCalls = parseBoundedInteger(draft.taskToolCalls, 1, 20000);
  const taskActiveMinutes = parseBoundedInteger(draft.taskActiveMinutes, 1, 1440);
  const savedUsd = saved ? formatUsdInput(saved.taskCredits, creditsPerUsd) : '';
  const spendUsd = draft.spendUsd ?? savedUsd;
  const taskCredits = resolveUsdCap(spendUsd, saved?.taskCredits ?? null, creditsPerUsd).value;
  const spendInvalid = taskCredits === null || taskCredits > 200000;
  const planSliceToolCalls = parseBoundedInteger(draft.planSliceToolCalls, 1, 20000);

  const valid = taskToolCalls !== null && taskActiveMinutes !== null && !spendInvalid && planSliceToolCalls !== null;

  const dirty =
    !!saved &&
    (draft.taskToolCalls !== String(saved.taskToolCalls) ||
      draft.taskActiveMinutes !== String(millisecondsToMinutes(saved.taskActiveMilliseconds)) ||
      spendUsd !== savedUsd ||
      draft.planSliceToolCalls !== String(saved.planSliceToolCalls));

  return (
    <SettingsGroup title="Run limits" titleId="execution-budgets-heading">
      {error && (
        <div className="px-4 py-3">
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        </div>
      )}
      {saved && (
        <form
          onSubmit={async event => {
            event.preventDefault();
            if (!saved.canManage || !valid || !dirty || saving) return;
            setSaving(true);
            setError(null);
            setNotice(null);
            const controller = new AbortController();
            try {
              const next = await api.save(
                {
                  expectedRevision: saved.revision,
                  taskToolCalls,
                  taskActiveMilliseconds:
                    taskActiveMinutes === millisecondsToMinutes(saved.taskActiveMilliseconds)
                      ? saved.taskActiveMilliseconds
                      : taskActiveMinutes * 60000,
                  taskCredits,
                  planSliceToolCalls,
                },
                controller.signal,
              );
              fill(next);
              setNotice('Execution budgets saved.');
            } catch (caught) {
              const code = caught instanceof Error ? caught.message : '';
              setError(
                code === 'workspace-settings-revision-conflict'
                  ? 'Execution budgets changed in another session. Reload to review the latest values.'
                  : 'Could not save execution budgets. Try again.',
              );
            } finally {
              setSaving(false);
            }
          }}
        >
          <SettingsRow
            label="Spend limit per run ($)"
            htmlFor="budget-task-spend"
            description="Applies to agent runs and subagents."
          >
            <div className="w-full sm:w-40">
              <Input
                id="budget-task-spend"
                inputMode="decimal"
                value={spendUsd}
                readOnly={!saved.canManage || saving}
                aria-invalid={spendInvalid}
                aria-describedby={spendInvalid ? 'budget-spend-error' : undefined}
                onChange={event => {
                  const value = event.target.value;
                  setDraft(previous => ({ ...previous, spendUsd: value }));
                  setNotice(null);
                }}
              />
              {spendInvalid && (
                <p id="budget-spend-error" className="mt-1 text-xs text-destructive">
                  Enter a positive amount up to ${formatUsdInput(200000, creditsPerUsd)}.
                </p>
              )}
            </div>
          </SettingsRow>
          <Collapsible>
            <div className="px-4 py-2">
              <CollapsibleTrigger render={<Button type="button" variant="ghost" size="sm" />}>
                Advanced
                <span className="inline-flex [[aria-expanded=true]_&]:rotate-180">
                  <ChevronDownIcon size="sm" aria-hidden="true" />
                </span>
              </CollapsibleTrigger>
            </div>
            <CollapsibleContent>
              <SettingsRow
                label="Default tool calls per run"
                htmlFor="budget-task-tool-calls"
                description="Applies to main agent runs and delegated subagents (1 to 20,000)."
              >
                <div className="w-full sm:w-40">
                  <Input
                    id="budget-task-tool-calls"
                    type="number"
                    min={1}
                    max={20000}
                    value={draft.taskToolCalls}
                    readOnly={!saved.canManage || saving}
                    aria-invalid={taskToolCalls === null}
                    onChange={event => {
                      setDraft(previous => ({ ...previous, taskToolCalls: event.target.value }));
                      setNotice(null);
                    }}
                  />
                </div>
              </SettingsRow>
              <SettingsRow
                label="Active time per run (minutes)"
                htmlFor="budget-task-active-minutes"
                description="Maximum active runtime for main agent runs and subagents (1 to 1,440 minutes)."
              >
                <div className="w-full sm:w-40">
                  <Input
                    id="budget-task-active-minutes"
                    type="number"
                    min={1}
                    max={1440}
                    value={draft.taskActiveMinutes}
                    readOnly={!saved.canManage || saving}
                    aria-invalid={taskActiveMinutes === null}
                    onChange={event => {
                      setDraft(previous => ({ ...previous, taskActiveMinutes: event.target.value }));
                      setNotice(null);
                    }}
                  />
                </div>
              </SettingsRow>
              <SettingsRow
                label="Tool calls per plan slice"
                htmlFor="budget-plan-slice-tool-calls"
                description="Maximum tool calls per specialist work slice in a plan run (1 to 20,000)."
              >
                <div className="w-full sm:w-40">
                  <Input
                    id="budget-plan-slice-tool-calls"
                    type="number"
                    min={1}
                    max={20000}
                    value={draft.planSliceToolCalls}
                    readOnly={!saved.canManage || saving}
                    aria-invalid={planSliceToolCalls === null}
                    onChange={event => {
                      setDraft(previous => ({ ...previous, planSliceToolCalls: event.target.value }));
                      setNotice(null);
                    }}
                  />
                </div>
              </SettingsRow>
            </CollapsibleContent>
          </Collapsible>
          {saved.canManage && (dirty || notice) && (
            <div className="flex flex-wrap items-center justify-end gap-2 px-4 pb-3">
              {notice && (
                <p role="status" className="mr-auto text-sm text-muted-foreground">
                  {notice}
                </p>
              )}
              <Button type="submit" disabled={!valid || !dirty || saving} aria-busy={saving}>
                {saving ? 'Saving budgets…' : 'Save budgets'}
              </Button>
              <Button
                variant="ghost"
                type="button"
                disabled={!dirty || saving}
                onClick={() => {
                  fill(saved);
                  setError(null);
                  setNotice(null);
                }}
              >
                Reset
              </Button>
            </div>
          )}
        </form>
      )}
    </SettingsGroup>
  );
}
