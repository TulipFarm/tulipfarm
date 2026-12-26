import type { Pool } from 'pg';
import { z } from 'zod';
import { takenAssistantNames } from '@tulipfarm/agents/members';
import type { AssistantPerson } from '@tulipfarm/conversations/bud-assistant';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import type { createTemporalClient } from './temporal.ts';

const personRow = z.object({ name: z.string().nullable(), workspace_name: z.string() });
const startTimeoutMs = 5_000;

export type AssistantNaming = {
  person(workspaceId: string, userId: string, withTakenNames: boolean): Promise<AssistantPerson>;
  suggest(workspaceId: string, userId: string): Promise<void>;
};

export function createAssistantNaming(options: {
  pool: Pool;
  runtime: WorkspaceRuntime;
  temporal: ReturnType<typeof createTemporalClient>;
  taskQueue: string;
}): AssistantNaming {
  const { pool, runtime, temporal, taskQueue } = options;
  return {
    async person(workspaceId, userId, withTakenNames) {
      const found = personRow.optional().parse(
        (
          await pool.query(
            `SELECT u.name, w.name AS workspace_name FROM app.workspaces w
            JOIN app.users u ON u.id=$2 WHERE w.id=$1`,
            [workspaceId, userId],
          )
        ).rows[0],
      );
      return {
        name: found?.name,
        workspaceName: found?.workspace_name,
        ...(withTakenNames
          ? { takenNames: await runtime.transaction(workspaceId, commonCompatibility, takenAssistantNames) }
          : {}),
      };
    },
    async suggest(workspaceId, userId) {
      try {
        await temporal.connection.withDeadline(Date.now() + startTimeoutMs, () =>
          temporal.client.workflow.start('suggestAssistantNames', {
            taskQueue,
            workflowId: `assistant-names:${workspaceId}:${userId}`,
            workflowIdReusePolicy: 'REJECT_DUPLICATE',
            args: [workspaceId, userId],
          }),
        );
      } catch (error) {
        if (error instanceof Error && error.name === 'WorkflowExecutionAlreadyStartedError') return;
        throw error;
      }
    },
  };
}
