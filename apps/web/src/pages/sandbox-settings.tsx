import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  DEFAULT_MACHINE_CPU_MILLIS,
  DEFAULT_MACHINE_MEMORY_MIB,
  DEFAULT_SANDBOX_LIMIT,
  MACHINE_SIZE_CPU_MILLIS_OPTIONS,
  MACHINE_SIZE_MEMORY_MIB_OPTIONS,
  sandboxLimitSchema,
  type MachineCpuMillis,
  type MachineMemoryMiB,
  type WorkspaceMachineSizes,
} from '@tulipfarm/workspaces/machine-sizes-contracts';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { Input } from '@tulipfarm/sprout/input';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { workspaceRoute } from '@/router';
import { ModelRead } from '@/features/models/read';
import { TableRequestError } from '@/features/tables/request-state';
import { UnsavedChanges } from '@/features/tables/feedback';
import { machineSizesApi, useWorkspaceMachineSizes } from '@/features/settings/machine-sizes-api';
import { codingWarmSnapshotsApi, useWorkspaceCodingWarmSnapshots } from '@/features/settings/coding-warm-snapshots-api';

type MachineSizeDraft = {
  codingMemoryMiB: MachineMemoryMiB;
  codingCpuMillis: MachineCpuMillis;
  browserMemoryMiB: MachineMemoryMiB;
  browserCpuMillis: MachineCpuMillis;
  executionMemoryMiB: MachineMemoryMiB;
  executionCpuMillis: MachineCpuMillis;
  sandboxLimit: string;
};

type SaveState =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'conflict' }
  | { kind: 'error'; message: string };

const WORKLOAD_ROWS: {
  id: string;
  memoryKey: 'codingMemoryMiB' | 'browserMemoryMiB' | 'executionMemoryMiB';
  cpuKey: 'codingCpuMillis' | 'browserCpuMillis' | 'executionCpuMillis';
  label: string;
  description: string;
}[] = [
  {
    id: 'coding',
    memoryKey: 'codingMemoryMiB',
    cpuKey: 'codingCpuMillis',
    label: 'Coding',
    description:
      'CPU and memory for coding sessions, coding runs, and workflow coding steps that do not set their own size.',
  },
  {
    id: 'browser',
    memoryKey: 'browserMemoryMiB',
    cpuKey: 'browserCpuMillis',
    label: 'Browser',
    description: 'CPU and memory for browser automation sessions in chats and tasks.',
  },
  {
    id: 'execution',
    memoryKey: 'executionMemoryMiB',
    cpuKey: 'executionCpuMillis',
    label: 'Execution',
    description:
      'CPU and memory for chat shell execution, skills, app builds, and hosted MCP. Workflow code steps set their own size.',
  },
];

function formatMemoryMiB(memoryMiB: MachineMemoryMiB) {
  const gib = memoryMiB / 1024;
  return memoryMiB === DEFAULT_MACHINE_MEMORY_MIB ? `${gib} GiB (Default)` : `${gib} GiB`;
}

function formatCpuMillis(cpuMillis: MachineCpuMillis) {
  const vcpu = cpuMillis / 1000;
  return cpuMillis === DEFAULT_MACHINE_CPU_MILLIS ? `${vcpu} vCPU (Default)` : `${vcpu} vCPU`;
}

function parseMemoryMiB(value: string | null): MachineMemoryMiB | null {
  if (!value) return null;
  const numeric = Number(value);
  return MACHINE_SIZE_MEMORY_MIB_OPTIONS.find(option => option === numeric) ?? null;
}

function parseCpuMillis(value: string | null): MachineCpuMillis | null {
  if (!value) return null;
  const numeric = Number(value);
  return MACHINE_SIZE_CPU_MILLIS_OPTIONS.find(option => option === numeric) ?? null;
}

function parseSandboxLimit(value: string) {
  const parsed = sandboxLimitSchema.safeParse(value.trim() ? Number(value) : null);
  return parsed.success ? parsed.data : null;
}

function draftFromSettings(settings: WorkspaceMachineSizes): MachineSizeDraft {
  return {
    codingMemoryMiB: settings.codingMemoryMiB,
    codingCpuMillis: settings.codingCpuMillis,
    browserMemoryMiB: settings.browserMemoryMiB,
    browserCpuMillis: settings.browserCpuMillis,
    executionMemoryMiB: settings.executionMemoryMiB,
    executionCpuMillis: settings.executionCpuMillis,
    sandboxLimit: String(settings.sandboxLimit),
  };
}

export function SandboxSettingsPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  return <WorkspaceSandboxSettings key={workspace.id} workspaceId={workspace.id} />;
}

function WorkspaceSandboxSettings({ workspaceId }: { workspaceId: string }) {
  const read = useWorkspaceMachineSizes(workspaceId);
  const api = useMemo(() => machineSizesApi(workspaceId), [workspaceId]);
  const current = read.state.kind === 'ready' ? read.state.data : null;
  const [draft, setDraft] = useState<MachineSizeDraft | null>(null);
  const [baseRevision, setBaseRevision] = useState<number | null>(null);
  const [save, setSave] = useState<SaveState>({ kind: 'idle' });
  const [denied, setDenied] = useState(false);

  useEffect(() => {
    if (!current) return;
    if (baseRevision === null) {
      setDraft(draftFromSettings(current));
      setBaseRevision(current.revision);
      setDenied(false);
    }
  }, [current, baseRevision]);

  const admin = !!current?.canManage && !denied;
  const stale = read.state.kind !== 'ready' || read.state.refreshing || !!read.state.error;
  const conflict = save.kind === 'conflict' || (baseRevision !== null && !!current && current.revision > baseRevision);
  const sandboxLimit = draft && parseSandboxLimit(draft.sandboxLimit);
  const dirty =
    !!draft &&
    !!current &&
    (draft.codingMemoryMiB !== current.codingMemoryMiB ||
      draft.codingCpuMillis !== current.codingCpuMillis ||
      draft.browserMemoryMiB !== current.browserMemoryMiB ||
      draft.browserCpuMillis !== current.browserCpuMillis ||
      draft.executionMemoryMiB !== current.executionMemoryMiB ||
      draft.executionCpuMillis !== current.executionCpuMillis ||
      sandboxLimit !== current.sandboxLimit);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!admin || !draft || !sandboxLimit || baseRevision === null || !dirty || save.kind === 'saving') return;
    setSave({ kind: 'saving' });
    try {
      const updated = await api.save({
        expectedRevision: baseRevision,
        codingMemoryMiB: draft.codingMemoryMiB,
        codingCpuMillis: draft.codingCpuMillis,
        browserMemoryMiB: draft.browserMemoryMiB,
        browserCpuMillis: draft.browserCpuMillis,
        executionMemoryMiB: draft.executionMemoryMiB,
        executionCpuMillis: draft.executionCpuMillis,
        sandboxLimit,
      });
      setDraft(draftFromSettings(updated));
      setBaseRevision(updated.revision);
      setSave({ kind: 'saved' });
      await read.saved();
    } catch (error) {
      if (error instanceof TableRequestError && error.status === 409) {
        setSave({ kind: 'conflict' });
        return;
      }
      if (error instanceof TableRequestError && error.status === 403) {
        setDenied(true);
        setSave({ kind: 'error', message: 'Only workspace admins can change sandbox settings.' });
        void read.refresh();
        return;
      }
      setSave({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Could not save sandbox settings.',
      });
    }
  }

  async function onReloadLatest() {
    setSave({ kind: 'idle' });
    setBaseRevision(null);
    await read.refresh();
  }

  return (
    <PageContent>
      <UnsavedChanges dirty={admin && dirty && save.kind !== 'saving'} />
      <PageHeader
        titleId="sandbox-settings-heading"
        focusable
        title="Sandbox"
        description="Set how many sandboxes this workspace can run at once, and their default machine sizes."
      />
      <ModelRead state={read.state} refresh={read.refresh} label="sandbox settings">
        {settings => {
          const active = draft ?? draftFromSettings(settings);
          const disabled = !admin || stale || save.kind === 'saving' || conflict;
          return (
            <form onSubmit={onSubmit} noValidate className="space-y-6">
              <SettingsGroup title="Limit" titleId="sandbox-limit-heading">
                {!admin && (
                  <p className="px-4 py-3 text-sm text-muted-foreground">
                    Only workspace admins can change sandbox settings.
                  </p>
                )}
                <SettingsRow
                  label="Sandboxes running at once"
                  htmlFor="sandbox-limit"
                  description={`Coding, chat code, skills and workflow code share this limit. More work waits until a sandbox is free. Browsers and hosted MCP servers don't count. The default is ${DEFAULT_SANDBOX_LIMIT}.`}
                >
                  <div className="w-full space-y-1 sm:w-40">
                    <Input
                      id="sandbox-limit"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      step={1}
                      value={active.sandboxLimit}
                      disabled={disabled}
                      aria-invalid={parseSandboxLimit(active.sandboxLimit) === null}
                      aria-describedby={
                        parseSandboxLimit(active.sandboxLimit) === null ? 'sandbox-limit-error' : undefined
                      }
                      onChange={event => {
                        const next = event.target.value;
                        setDraft(prev => ({ ...(prev ?? draftFromSettings(settings)), sandboxLimit: next }));
                        if (save.kind === 'saved' || save.kind === 'error') setSave({ kind: 'idle' });
                      }}
                    />
                    {parseSandboxLimit(active.sandboxLimit) === null && (
                      <p id="sandbox-limit-error" className="text-xs text-destructive">
                        Enter a whole number, 1 or more.
                      </p>
                    )}
                  </div>
                </SettingsRow>
              </SettingsGroup>
              <SettingsGroup title="Machine sizes" titleId="sandbox-machine-sizes-heading">
                {WORKLOAD_ROWS.map(row => {
                  const cpuValue = active[row.cpuKey];
                  const memoryValue = active[row.memoryKey];
                  return (
                    <SettingsRow key={row.id} label={row.label} description={row.description}>
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <div className="w-40">
                          <Select
                            value={String(cpuValue)}
                            disabled={disabled}
                            onValueChange={next => {
                              const parsed = parseCpuMillis(next);
                              if (!parsed) return;
                              setDraft(prev => ({ ...(prev ?? draftFromSettings(settings)), [row.cpuKey]: parsed }));
                              if (save.kind === 'saved' || save.kind === 'error') setSave({ kind: 'idle' });
                            }}
                          >
                            <SelectTrigger aria-label={`${row.label} CPU`}>
                              <SelectValue>{formatCpuMillis(cpuValue)}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              {MACHINE_SIZE_CPU_MILLIS_OPTIONS.map(option => (
                                <SelectItem key={option} value={String(option)}>
                                  {formatCpuMillis(option)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="w-40">
                          <Select
                            value={String(memoryValue)}
                            disabled={disabled}
                            onValueChange={next => {
                              const parsed = parseMemoryMiB(next);
                              if (!parsed) return;
                              setDraft(prev => ({
                                ...(prev ?? draftFromSettings(settings)),
                                [row.memoryKey]: parsed,
                              }));
                              if (save.kind === 'saved' || save.kind === 'error') setSave({ kind: 'idle' });
                            }}
                          >
                            <SelectTrigger aria-label={`${row.label} memory`}>
                              <SelectValue>{formatMemoryMiB(memoryValue)}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              {MACHINE_SIZE_MEMORY_MIB_OPTIONS.map(option => (
                                <SelectItem key={option} value={String(option)}>
                                  {formatMemoryMiB(option)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                    </SettingsRow>
                  );
                })}
              </SettingsGroup>

              {conflict && (
                <Alert variant="destructive">
                  <AlertDescription>
                    Another admin updated sandbox settings. Reload to see the latest values before saving again.
                  </AlertDescription>
                </Alert>
              )}

              {save.kind === 'error' && (
                <Alert variant="destructive">
                  <AlertDescription>{save.message}</AlertDescription>
                </Alert>
              )}

              {admin && (
                <div className="flex items-center gap-3">
                  <Button type="submit" disabled={!dirty || !sandboxLimit || disabled}>
                    {save.kind === 'saving' ? 'Saving…' : 'Save changes'}
                  </Button>
                  {dirty && !conflict && (
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={save.kind === 'saving'}
                      onClick={() => {
                        setDraft(draftFromSettings(settings));
                        setSave({ kind: 'idle' });
                      }}
                    >
                      Reset
                    </Button>
                  )}
                  {conflict && (
                    <Button type="button" variant="outline" onClick={() => void onReloadLatest()}>
                      Reload latest
                    </Button>
                  )}
                  {save.kind === 'saved' && !dirty && (
                    <span role="status" className="text-sm text-muted-foreground">
                      Sandbox settings saved.
                    </span>
                  )}
                </div>
              )}
            </form>
          );
        }}
      </ModelRead>
      <div className="mt-8">
        <WorkspaceCodingWarmSnapshotsSection workspaceId={workspaceId} />
      </div>
    </PageContent>
  );
}

function WorkspaceCodingWarmSnapshotsSection({ workspaceId }: { workspaceId: string }) {
  const read = useWorkspaceCodingWarmSnapshots(workspaceId);
  const api = useMemo(() => codingWarmSnapshotsApi(workspaceId), [workspaceId]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<
    { kind: 'idle' } | { kind: 'info'; message: string } | { kind: 'error'; message: string }
  >({
    kind: 'idle',
  });

  async function onRebuild(repository: string, branch: string) {
    const key = `rebuild:${repository}:${branch}`;
    setBusyKey(key);
    setNotice({ kind: 'idle' });
    try {
      const receipt = await api.rebuild({ repository, branch });
      setNotice({
        kind: 'info',
        message: receipt.accepted
          ? `Rebuild requested for ${repository} (${branch}).`
          : `Rebuild recorded for ${repository} (${branch}); it will run on the next coding session.`,
      });
      await read.saved();
    } catch (error) {
      setNotice({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Could not trigger snapshot rebuild.',
      });
    } finally {
      setBusyKey(null);
    }
  }

  async function onDelete(repository: string, branch: string, baseTemplate: string) {
    const key = `delete:${repository}:${branch}`;
    setBusyKey(key);
    setNotice({ kind: 'idle' });
    try {
      await api.remove({ repository, branch, baseTemplate });
      setNotice({ kind: 'info', message: `Deleted warm snapshot for ${repository} (${branch}).` });
      await read.saved();
    } catch (error) {
      setNotice({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Could not delete warm snapshot.',
      });
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <ModelRead state={read.state} refresh={read.refresh} label="repository warm snapshots">
      {data => (
        <div className="space-y-4">
          <SettingsGroup title="Repository warm snapshots" titleId="sandbox-warm-snapshots-heading">
            {data.snapshots.length === 0 ? (
              <p className="px-4 py-3 text-sm text-muted-foreground">
                No warm snapshots yet. Snapshots are built automatically after the first coding run on a repository and
                expire after 14 days of inactivity.
              </p>
            ) : (
              data.snapshots.map(snapshot => {
                const rowKey = `${snapshot.repository}:${snapshot.branch}:${snapshot.baseTemplate}`;
                const badgeVariant =
                  snapshot.status === 'ready' ? 'secondary' : snapshot.status === 'failed' ? 'destructive' : 'outline';
                const descriptionParts = [
                  `Branch: ${snapshot.branch}`,
                  snapshot.commitSha ? `Commit: ${snapshot.commitSha.slice(0, 7)}` : null,
                  snapshot.builtAt ? `Built: ${new Date(snapshot.builtAt).toLocaleString()}` : null,
                  snapshot.lastError ? `Error: ${snapshot.lastError}` : null,
                ].filter(Boolean);
                return (
                  <SettingsRow key={rowKey} label={snapshot.repository} description={descriptionParts.join(' · ')}>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <Badge variant={badgeVariant}>{snapshot.status}</Badge>
                      {data.canManage && (
                        <>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busyKey !== null || snapshot.status === 'building'}
                            onClick={() => void onRebuild(snapshot.repository, snapshot.branch)}
                          >
                            {busyKey === `rebuild:${snapshot.repository}:${snapshot.branch}`
                              ? 'Rebuilding…'
                              : 'Rebuild'}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busyKey !== null}
                            onClick={() => void onDelete(snapshot.repository, snapshot.branch, snapshot.baseTemplate)}
                          >
                            Delete
                          </Button>
                        </>
                      )}
                    </div>
                  </SettingsRow>
                );
              })
            )}
          </SettingsGroup>
          {notice.kind === 'info' && (
            <Alert>
              <AlertDescription>{notice.message}</AlertDescription>
            </Alert>
          )}
          {notice.kind === 'error' && (
            <Alert variant="destructive">
              <AlertDescription>{notice.message}</AlertDescription>
            </Alert>
          )}
        </div>
      )}
    </ModelRead>
  );
}
