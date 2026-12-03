export type ApiRole = 'all' | 'requests' | 'jobs';

export function apiRole(env: NodeJS.ProcessEnv = process.env): ApiRole {
  const value = env.TULIPFARM_API_ROLE?.trim() || 'all';
  if (value === 'all' || value === 'requests' || value === 'jobs') return value;
  throw new Error('TULIPFARM_API_ROLE must be all, requests or jobs');
}

export function apiTelemetryService(role: ApiRole) {
  return role === 'jobs' ? 'tulipfarm-api-jobs' : undefined;
}
