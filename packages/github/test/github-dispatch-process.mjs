import { Pool } from 'pg';
import { createTemporalClient } from '@tulipfarm/test-harness';
import { workspaceRuntime } from '@tulipfarm/workspaces/storage';
import { createTaskProgress } from '@tulipfarm/agents/task-progress';
import { withGitHubSourceAuthorization } from '../dist/source-runtime.js';

const original = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const target = new URL(String(url));
  if (target.hostname === 'api.github.com')
    return original(`${process.env.TEST_PROVIDER_ORIGIN}/${target.hostname}${target.pathname}${target.search}`, init);
  throw new Error('Unexpected test network destination');
};

const pool = new Pool({ connectionString: process.env.WORKSPACE_AUTHORING_DATABASE_URL });
const raw = workspaceRuntime(pool);
const runtime = withGitHubSourceAuthorization(raw);
const temporal = await createTemporalClient({
  address: process.env.TEMPORAL_ADDRESS,
  taskQueue: process.env.TEMPORAL_TASK_QUEUE,
});
const taskProgress = createTaskProgress(runtime);
const taskQueue = process.env.TEMPORAL_TASK_QUEUE;

let stopped = false;
async function sweep() {
  if (stopped) return;
  const { rows } = await pool.query(`SELECT id FROM app.workspaces WHERE ready_at IS NOT NULL`);
  for (const { id: workspaceId } of rows) {
    if (stopped) return;
    let taskIds;
    try {
      taskIds = await taskProgress.pending(workspaceId);
    } catch {
      continue;
    }
    for (const taskId of taskIds) {
      try {
        await temporal.client.workflow.signalWithStart('agentTaskStep', {
          workflowId: `agent-task-${workspaceId}-${taskId}`,
          taskQueue,
          args: [workspaceId, taskId],
          signal: 'wakeAgentTask',
          signalArgs: [],
          workflowIdConflictPolicy: 'USE_EXISTING',
          workflowIdReusePolicy: 'ALLOW_DUPLICATE',
        });
      } catch {}
    }
  }
}

const timer = setInterval(() => void sweep(), 500);
void sweep();
process.send?.('ready');
process.on('SIGTERM', async () => {
  stopped = true;
  clearInterval(timer);
  await raw.close();
  await pool.end();
  await temporal.connection.close();
});
