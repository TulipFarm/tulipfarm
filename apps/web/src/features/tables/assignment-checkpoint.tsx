import { useState } from 'react';
import { z } from 'zod';
import { Button } from '@tulipfarm/sprout/button';
import { Input } from '@tulipfarm/sprout/input';
import { Label } from '@tulipfarm/sprout/label';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson } from '@/lib/http';
import { useFeatureRead } from '@/lib/query';
import { ActorName, ActorPicker, type Actor } from './actors';

const schema = z.object({
  generation: z.number(),
  id: z.uuid().nullable(),
  ownerMembershipId: z.uuid(),
  backupMembershipId: z.uuid().nullable(),
  deadline: z.string().nullable(),
  blocker: z.string().nullable(),
  canConfigure: z.boolean(),
  canAccept: z.boolean(),
});

export function AssignmentCheckpoint({
  workspaceId,
  tableId,
  rowId,
}: {
  workspaceId: string;
  tableId: string;
  rowId: string;
}) {
  const url = `${apiOrigin}/v1/workspaces/${workspaceId}/tables/${tableId}/rows/${rowId}/assignment-checkpoint`;
  const read = useFeatureRead({
    key: ['tables', 'checkpoint', workspaceId, tableId, rowId] as const,
    load: async (signal: AbortSignal) => {
      const response = await jsonResponse(url, { method: 'GET', signal, cache: 'no-store' });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error('checkpoint-unavailable');
      return schema.parse(await readJson(response, true));
    },
  });
  const [backup, setBackup] = useState<Actor | null>(null);
  const [deadline, setDeadline] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  if (read.state.kind === 'loading') return <p>Loading checkpoint…</p>;
  if (read.state.kind !== 'ready')
    return (
      <Button size="sm" variant="outline" onClick={() => void read.refresh()}>
        Retry loading checkpoint
      </Button>
    );
  const current = read.state.data;
  if (!current) return null;
  const save = async () => {
    setBusy(true);
    setError(false);
    try {
      const response = await jsonResponse(url, {
        method: 'PUT',
        signal: AbortSignal.timeout(30_000),
        body: {
          generation: current.generation,
          previousId: current.id,
          backupMembershipId: backup?.id,
          deadline: new Date(deadline).toISOString(),
          accept: current.canAccept,
        },
      });
      if (!response.ok) throw new Error('checkpoint-unavailable');
      setDeadline('');
      setBackup(null);
      await read.refresh();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="space-y-2 text-sm" aria-label="Assignment checkpoint">
      <p className="font-medium">
        {current.blocker ?? 'Checkpoint'} · {current.deadline ? new Date(current.deadline).toLocaleString() : 'Not set'}
      </p>
      <div className="flex items-center gap-2">
        Owner <ActorName workspaceId={workspaceId} actor={{ type: 'member', id: current.ownerMembershipId }} compact />
      </div>
      {current.backupMembershipId && (
        <div className="flex items-center gap-2">
          Backup{' '}
          <ActorName workspaceId={workspaceId} actor={{ type: 'member', id: current.backupMembershipId }} compact />
        </div>
      )}
      {(current.canConfigure || current.canAccept) && (
        <>
          <Label>
            Next checkpoint (local time)
            <Input type="datetime-local" value={deadline} disabled={busy} onChange={e => setDeadline(e.target.value)} />
          </Label>
          <ActorPicker
            workspaceId={workspaceId}
            peopleOnly
            label="Next backup"
            empty="Choose a backup with edit access"
            value={backup}
            change={setBackup}
            disabled={busy}
          />
          <Button size="sm" disabled={!backup || !deadline || busy} onClick={() => void save()}>
            {current.canAccept ? 'Accept responsibility and set checkpoint' : 'Set checkpoint'}
          </Button>
          {error && (
            <p role="alert">Could not save. Check the deadline and backup’s edit access, then reload and try again.</p>
          )}
        </>
      )}
    </section>
  );
}
