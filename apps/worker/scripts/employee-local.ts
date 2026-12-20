import type { Check, EmployeeProviders, Hire } from '../src/employee-readiness.ts';
import type { ExpectedOutcome } from '../src/outcome-verifier.ts';

export const scenarios = [
  'verified',
  'editor',
  'pending-editor',
  'scheduled',
  'withdrawn',
  'inactive',
  'unauthorized',
  'invited',
  'ordered',
  'duplicate',
  'missing',
  'stale',
] as const;

export function employeeSandbox(workspaceId: string, scenario: (typeof scenarios)[number]) {
  const hire: Hire = {
    'hire-ref': 'hire-01',
    'offer-ref': 'offer-01',
    'device-ref': 'device-01',
    'access-role': scenario === 'editor' || scenario === 'pending-editor' ? 'editor' : 'reader',
    'offer-state': 'accepted',
    generation: '1',
  };
  const effects: string[] = [];
  const record = (actor: string, operation: string, id: string, state: string): ExpectedOutcome => ({
    workspaceId,
    identity: 'hire-01',
    generation: 1,
    actor,
    operation,
    record: id,
    state,
    version: 1,
  });
  const records: Record<Check, ExpectedOutcome[]> = {
    offer: [
      record('people-01', 'employee:hire-01:1:offer', 'offer-01', scenario === 'withdrawn' ? 'withdrawn' : 'accepted'),
    ],
    authorization: [
      record(
        hire['access-role'] === 'editor' ? 'approver-01' : 'access-01',
        'employee:hire-01:1:authorization',
        'policy:hire-01',
        scenario === 'unauthorized'
          ? 'denied'
          : scenario === 'pending-editor'
            ? 'pending'
            : `authorized:${hire['access-role']}`,
      ),
    ],
    hris: [],
    access: [],
    equipment: [],
    finance: [],
    orientation: [],
  };
  const providers: EmployeeProviders = {
    enabled: true,
    async read(check) {
      return records[check].map(row => ({
        ...row,
        source: 'readback',
        observedAt: Date.now() - (scenario === 'stale' ? 60_000 : 0),
      }));
    },
    async simulate(action, _, operation) {
      effects.push(action);
      const result = {
        hris: record('people-01', operation, 'employee:hire-01', scenario === 'inactive' ? 'inactive' : 'active'),
        access: record(
          'access-01',
          operation,
          'account:hire-01',
          scenario === 'invited' ? 'invited' : `effective:${hire['access-role']}`,
        ),
        equipment: record('equipment-01', operation, 'device-01', scenario === 'ordered' ? 'ordered' : 'fulfilled'),
        finance: record('finance-01', operation, 'finance:hire-01', 'configured'),
        orientation: record(
          'manager-01',
          operation,
          'orientation:hire-01',
          scenario === 'scheduled' ? 'scheduled' : 'completed',
        ),
      }[action];
      if (action === 'orientation' && scenario === 'missing') return;
      records[action].push(result);
      if (action === 'finance' && scenario === 'duplicate') records.finance.push({ ...result });
      if (action === 'equipment' && scenario === 'verified') throw new Error('lost simulator acknowledgement');
    },
  };
  return { hire, providers, records, effects };
}
