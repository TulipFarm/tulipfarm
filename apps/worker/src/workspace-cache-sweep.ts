import { workspaceCacheKey } from '@tulipfarm/agents/coding-runs';
import type { ExecutionBackend } from '@tulipfarm/execution-contract';
import type { SqlClient } from '@tulipfarm/workspace-storage/runtime';

const deleteTimeoutMs = 30000;

export function createWorkspaceCacheSweep(platform: SqlClient, backend: Pick<ExecutionBackend, 'deleteCache'>) {
  const cleared = new Set<string>();
  return async (log: (workspaceId: string, error: unknown) => void) => {
    if (!backend.deleteCache) return;
    const { rows } = await platform.query<{ workspace_id: string }>(
      `SELECT workspace_id FROM app.workspace_storage
       WHERE stage = 'unavailable' AND updated_at > clock_timestamp() - interval '7 days'`,
    );
    for (const { workspace_id: workspaceId } of rows) {
      if (cleared.has(workspaceId)) continue;
      try {
        await backend.deleteCache(
          { key: workspaceCacheKey(workspaceId) },
          { signal: AbortSignal.timeout(deleteTimeoutMs) },
        );
        cleared.add(workspaceId);
      } catch (error) {
        log(workspaceId, error);
      }
    }
  };
}
