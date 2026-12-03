export type WorkerRole = 'all' | 'core' | 'knowledge';

export function workerRole(env: NodeJS.ProcessEnv = process.env): WorkerRole {
  const value = env.TULIPFARM_WORKER_ROLE?.trim() || 'all';
  if (value === 'all' || value === 'core' || value === 'knowledge') return value;
  throw new Error('TULIPFARM_WORKER_ROLE must be all, core or knowledge');
}

export function workerTelemetryService(role: WorkerRole) {
  return role === 'knowledge' ? 'tulipfarm-knowledge-worker' : undefined;
}
