import { useMemo } from 'react';
import { useFeatureRead } from '@/lib/query';
import { DefinitionSharingEditor } from '@/components/sharing';
import { agentApi } from './api';
import { AgentRead } from './feedback';

export function useSharingCandidates(workspaceId: string) {
  const api = useMemo(() => agentApi(workspaceId), [workspaceId]);
  return useFeatureRead({
    key: ['agents', 'sharing-candidates'],
    load: (signal: AbortSignal) => api.sharingCandidates(signal),
  });
}

export function DefinitionSharing<P extends string>({
  workspaceId,
  permissions,
  people,
  teams,
  setPeople,
  setTeams,
  disabled,
}: {
  workspaceId: string;
  permissions: readonly P[];
  people: { membershipId: string; permissions: P[] }[];
  teams: { teamId: string; permissions: P[] }[];
  setPeople: (value: { membershipId: string; permissions: P[] }[]) => void;
  setTeams: (value: { teamId: string; permissions: P[] }[]) => void;
  disabled: boolean;
}) {
  const read = useSharingCandidates(workspaceId);
  const locked = disabled || read.state.kind !== 'ready' || read.state.refreshing;
  return (
    <section aria-label="Definition sharing">
      <AgentRead state={read.state} refresh={read.refresh}>
        {candidates => (
          <DefinitionSharingEditor
            workspaceId={workspaceId}
            candidates={candidates}
            permissions={permissions}
            people={people}
            teams={teams}
            setPeople={setPeople}
            setTeams={setTeams}
            disabled={locked}
          />
        )}
      </AgentRead>
    </section>
  );
}
