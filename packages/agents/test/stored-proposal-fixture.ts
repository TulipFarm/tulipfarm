import { randomUUID } from 'node:crypto';
import { createTaskApprovals } from '../src/task-approvals.ts';

export async function storeTaskProposal({
  db,
  table,
  runtime,
  workspaceId,
  user,
  taskId,
  calls,
  status = 'waiting-approval',
}) {
  const proposal = await createTaskApprovals(runtime).propose(workspaceId, user, taskId, {
    requestId: randomUUID(),
    generation: 0,
    calls,
  });
  await db.platform.query(
    `INSERT INTO ${table('tf_agent_task_steps')} (task_id,generation,run_id,step,decision,proposal_id)
     SELECT $1,0,$2,COALESCE(max(step)+1,0),$3,$4 FROM ${table('tf_agent_task_steps')} WHERE run_id=$2`,
    [taskId, proposal.runId, JSON.stringify({ kind: 'propose', text: 'Review the change.', calls }), proposal.id],
  );
  await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status=$2 WHERE id=$1`, [taskId, status]);
  return proposal;
}
