import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { commonCompatibility, qualified, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { adapter, eligible, schedule, type Goal } from './runtime-scheduler.ts';

type Runtime = ReturnType<typeof createWorkspaceRuntime>;
type Scope = { workspaceId: string; runId: string; stepId: string };
type Phase = 'reconcile' | 'dispatch' | 'report';
export const executorConfig = z
  .strictObject({
    kind: z.enum(['native', 'external']),
    id: z.uuid(),
    replaces: z.uuid().optional(),
    reason: z.enum(['interrupted', 'restart']).optional(),
  })
  .refine(value => !!value.replaces === !!value.reason && value.id !== value.replaces);
export type Config = z.infer<typeof executorConfig>;
const runner = fileURLToPath(
  new URL(import.meta.url.endsWith('.ts') ? './runtime-scheduler.ts' : './runtime-scheduler.js', import.meta.url),
);
const response = z.strictObject({
  adapter: z.literal(adapter),
  nonce: z.uuid(),
  pid: z.number().int().positive(),
  next: z.string().nullable(),
});
async function select(kind: Config['kind'], goals: Goal[]) {
  const allowed = eligible(goals);
  if (!allowed.length) throw new Error('Runtime prerequisites not verified');
  if (kind === 'native') return { pid: process.pid, next: schedule(goals)! };
  const nonce = randomUUID();
  return new Promise<{ pid: number; next: string }>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ['--permission', `--allow-fs-read=${runner}`, runner],
      {
        env: {},
        timeout: 5000,
        maxBuffer: 4096,
        encoding: 'utf8',
      },
      (error, stdout) => {
        if (error) return reject(new Error('Independent runtime unavailable'));
        try {
          const ack = response.parse(JSON.parse(stdout));
          if (ack.pid !== child.pid || ack.nonce !== nonce || !ack.next || !allowed.some(goal => goal.id === ack.next))
            throw new Error('Runtime scope mismatch');
          resolve({ pid: ack.pid, next: ack.next });
        } catch {
          reject(new Error('Invalid runtime acknowledgment'));
        }
      },
    );
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify({ adapter, nonce, goals }));
  });
}
type Transaction = Parameters<Parameters<Runtime['transaction']>[2]>[0];

function stopped(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return true;
  }
}

async function requireIdle(tx: Transaction, keys: string[]) {
  const dispatches = qualified(tx.schema, 'tf_runtime_dispatches');
  const active = (
    await tx.client.query(`SELECT token,worker_pid FROM ${dispatches} WHERE run_id=$1 AND step_id=$2`, keys)
  ).rows[0];
  if (!active) return;
  if (stopped(active.worker_pid)) {
    await tx.client.query(`DELETE FROM ${dispatches} WHERE run_id=$1 AND step_id=$2 AND token=$3`, [
      ...keys,
      active.token,
    ]);
    return;
  }
  throw new Error('Runtime dispatch in progress');
}

export function runtimeExecutor(runtime: Runtime, config: Config) {
  const { kind, id, replaces, reason } = executorConfig.parse(config);
  const compatibility = { minimum: 168, maximum: commonCompatibility.maximum };
  const automatic = config === localNative;
  const profile = { model: null, provider: null, configuration: 'offline-v1', tools: ['schedule'], destinations: [] };
  return {
    async acquire({ workspaceId, runId, stepId }: Scope) {
      const step = z.enum(['triage', 'readiness', 'execute', 'publish', 'deliver']).parse(stepId);
      const { pid } = await select(kind, [{ id: `${step}:accept`, requires: [], state: 'ready' }]);
      const keys = [runId, step];
      const lockCurrent = async (tx: Transaction) => {
        const epochs = qualified(tx.schema, 'tf_runtime_epochs');
        await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `${workspaceId}:${runId}:${step}`,
        ]);
        return (
          await tx.client.query(
            `SELECT executor,epoch,kind,worker_pid,automatic,adapter FROM ${epochs}
          WHERE run_id=$1 AND step_id=$2 ORDER BY epoch DESC LIMIT 1`,
            keys,
          )
        ).rows[0];
      };
      const lease = await runtime.transaction(workspaceId, compatibility, async tx => {
        const epochs = qualified(tx.schema, 'tf_runtime_epochs');
        const previous = await lockCurrent(tx);
        if (previous && previous.adapter !== adapter) throw new Error('Runtime version mismatch');
        await requireIdle(tx, keys);
        if (
          previous?.executor === id &&
          previous.kind === kind &&
          previous.worker_pid === process.pid &&
          previous.automatic === automatic
        )
          return previous;
        const restart = automatic && previous?.automatic && previous.kind === 'native' && stopped(previous.worker_pid);
        if (
          (!restart && previous?.executor !== replaces) ||
          (
            await tx.client.query(`SELECT 1 FROM ${epochs} WHERE run_id=$1 AND step_id=$2 AND executor=$3`, [
              ...keys,
              id,
            ])
          ).rowCount
        )
          throw new Error('Runtime superseded');
        return (
          await tx.client.query(
            `INSERT INTO ${epochs}(run_id,step_id,epoch,executor,kind,adapter,reason,process_id,worker_pid,automatic,profile)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING epoch`,
            [
              ...keys,
              (previous?.epoch ?? 0) + 1,
              id,
              kind,
              adapter,
              restart ? 'restart' : (reason ?? 'initial'),
              pid,
              process.pid,
              automatic,
              profile,
            ],
          )
        ).rows[0];
      });
      let reconciled = false;
      const guard = async (tx: Transaction) => {
        const current = await lockCurrent(tx);
        if (current?.executor !== id || current.epoch !== lease.epoch || current.worker_pid !== process.pid)
          throw new Error('Runtime superseded');
        await requireIdle(tx, keys);
      };
      return {
        id,
        kind,
        pid,
        epoch: Number(lease.epoch),
        guard,
        async choose(goals: Goal[]) {
          const choice = await select(kind, goals);
          await runtime.transaction(workspaceId, compatibility, guard);
          return choice.next;
        },
        async dispatch<T>(effect: () => T | Promise<T>) {
          if (!reconciled) throw new Error('Runtime prerequisites not verified');
          const token = randomUUID();
          await runtime.transaction(workspaceId, compatibility, async tx => {
            await guard(tx);
            await tx.client.query(
              `INSERT INTO ${qualified(tx.schema, 'tf_runtime_dispatches')}(run_id,step_id,epoch,token,worker_pid) VALUES($1,$2,$3,$4,$5)`,
              [...keys, lease.epoch, token, process.pid],
            );
          });
          try {
            return await effect();
          } finally {
            await runtime.transaction(workspaceId, compatibility, async tx => {
              await tx.client.query(
                `DELETE FROM ${qualified(tx.schema, 'tf_runtime_dispatches')} WHERE run_id=$1 AND step_id=$2 AND token=$3`,
                [...keys, token],
              );
            });
          }
        },
        async check(phase: Phase) {
          const prerequisite = `${step}:reconcile`;
          await select(
            kind,
            phase === 'reconcile'
              ? [{ id: prerequisite, requires: [], state: 'ready' }]
              : [
                  { id: prerequisite, requires: [], state: reconciled ? 'verified' : 'blocked' },
                  { id: `${step}:${phase}`, requires: [prerequisite], state: 'ready' },
                ],
          );
          await runtime.transaction(workspaceId, compatibility, guard);
          if (phase === 'reconcile') reconciled = true;
        },
      };
    },
  };
}
const localNative: Config = { kind: 'native', id: randomUUID() };
export async function beginExecution(runtime: Runtime, scope: Scope, config: Config = localNative) {
  const lease = await runtimeExecutor(runtime, config).acquire(scope);
  await lease.check('reconcile');
  return lease;
}
