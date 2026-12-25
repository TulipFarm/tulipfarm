import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson, requestSignal } from '@/lib/http';

const exportJob = z.object({
  id: z.uuid(),
  status: z.enum(['queued', 'building', 'failed', 'ready']),
  progress: z.number(),
  includeAudit: z.boolean(),
  expiresAt: z.string(),
});
type Job = z.infer<typeof exportJob>;

function status(job: Job | null | undefined) {
  if (job === undefined) return 'Checking exports…';
  if (!job) return 'No current export.';
  if (job.status === 'failed') return 'This ZIP is unavailable. Create a new export.';
  if (job.status === 'queued') return 'Export queued. You can leave this page.';
  if (job.status === 'building') return `Preparing ZIP: ${job.progress}%. You can leave this page.`;
  return `ZIP ready ${job.includeAudit ? 'with' : 'without'} audit history until ${new Date(job.expiresAt).toLocaleString()}.`;
}

export function WorkspaceExport({ workspaceId }: { workspaceId: string }) {
  const base = `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/exports`;
  const [job, setJob] = useState<Job | null>();
  const [includeAudit, setIncludeAudit] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await jsonResponse(base, { cache: 'no-store', signal: requestSignal(controller.signal) });
        if (!response.ok) throw new Error('Export unavailable');
        const { latest } = z.object({ latest: exportJob.nullable() }).parse(await readJson(response));
        if (controller.signal.aborted) return;
        setJob(latest);
        if (latest?.status === 'queued' || latest?.status === 'building') timer = setTimeout(poll, 3000);
        if (latest?.status === 'ready')
          timer = setTimeout(poll, Math.max(1000, Date.parse(latest.expiresAt) - Date.now()));
      } catch {
        if (!controller.signal.aborted) setError('Could not check exports. Refresh to try again.');
      }
    }
    if (!busy) void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [base, revision, busy]);
  async function act(download?: Job) {
    setBusy(true);
    setError('');
    try {
      if (download) {
        const href = `${base}/${download.id}/download`;
        const response = await jsonResponse(href, {
          method: 'HEAD',
          cache: 'no-store',
          signal: AbortSignal.timeout(300000),
        });
        if ([401, 403, 404].includes(response.status)) {
          setJob(null);
          return;
        }
        if (!response.ok || !response.headers.get('content-type')?.startsWith('application/zip'))
          throw new Error('Unavailable');
        if (active.current?.signal.aborted) return;
        const link = document.createElement('a');
        link.href = href;
        link.download = `workspace-${download.id}.zip`;
        link.click();
      } else {
        const response = await jsonResponse(base, { method: 'POST', body: { includeAudit }, signal: requestSignal() });
        if (!response.ok) throw new Error('Unavailable');
        setJob(exportJob.parse(await readJson(response)));
        setIncludeAudit(false);
      }
    } catch {
      setError(
        download
          ? 'Could not download the ZIP. Try downloading it again.'
          : 'Could not confirm the export. Refresh to check its status.',
      );
    } finally {
      setBusy(false);
    }
  }
  const pending = busy || job?.status === 'queued' || job?.status === 'building';
  return (
    <SettingsGroup title="Workspace export">
      <SettingsRow
        label="Include audit history"
        description="Only retained events you can read will be included. Events due to expire within 25 hours are left out."
      >
        <Checkbox
          aria-label="Include audit history"
          checked={includeAudit}
          disabled={pending}
          onCheckedChange={setIncludeAudit}
        />
      </SettingsRow>
      <SettingsRow
        label="Portable ZIP"
        description="Export records, original files, agents and workflows you can read. Downloads require sign-in and expire after 24 hours."
      >
        <div className="flex flex-col gap-2">
          <p role="status">{busy ? 'Working…' : status(job)}</p>
          {error && <p role="alert">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button disabled={pending || job === undefined} onClick={() => void act()}>
              Create export
            </Button>
            {job?.status === 'ready' && (
              <Button variant="outline" disabled={busy} onClick={() => void act(job)}>
                Download ZIP
              </Button>
            )}
            {error && (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setError('');
                  setRevision(value => value + 1);
                }}
              >
                Refresh
              </Button>
            )}
          </div>
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}
