import { z } from 'zod';
import { verifyOutcome, type ExpectedOutcome, type Proof } from './outcome-verifier.ts';

const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
export const hireSchema = z.strictObject({
  'hire-ref': reference,
  'offer-ref': reference,
  'device-ref': reference,
  'access-role': z.enum(['reader', 'editor']),
  'offer-state': z.enum(['accepted', 'pending', 'withdrawn']),
  generation: z
    .string()
    .regex(/^[1-9]\d*$/)
    .refine(value => Number.isSafeInteger(Number(value))),
});
export type Hire = z.infer<typeof hireSchema>;
const checks = ['offer', 'hris', 'access', 'equipment', 'finance', 'orientation'] as const;
export type Check = (typeof checks)[number] | 'authorization';
type Action = Exclude<Check, 'offer' | 'authorization'>;
const owners = {
  offer: 'people-01',
  hris: 'people-01',
  access: 'access-01',
  authorization: 'access-01',
  equipment: 'equipment-01',
  finance: 'finance-01',
  orientation: 'manager-01',
};
export type EmployeeProviders = {
  enabled: boolean;
  read(check: Check, hire: Hire): Promise<unknown>;
  simulate(action: Action, hire: Hire, operation: string): Promise<void>;
};

function expectations(workspaceId: string, hire: Hire) {
  const identity = hire['hire-ref'];
  const generation = Number(hire.generation);
  const expected = (check: Check, record: string, state: string): ExpectedOutcome => ({
    workspaceId,
    identity,
    generation,
    actor: check === 'authorization' && hire['access-role'] === 'editor' ? 'approver-01' : owners[check],
    operation: `employee:${identity}:${generation}:${check}`,
    record,
    state,
    version: 1,
  });
  return {
    offer: expected('offer', hire['offer-ref'], 'accepted'),
    hris: expected('hris', `employee:${identity}`, 'active'),
    authorization: expected('authorization', `policy:${identity}`, `authorized:${hire['access-role']}`),
    access: expected('access', `account:${identity}`, `effective:${hire['access-role']}`),
    equipment: expected('equipment', hire['device-ref'], 'fulfilled'),
    finance: expected('finance', `finance:${identity}`, 'configured'),
    orientation: expected('orientation', `orientation:${identity}`, 'completed'),
  };
}

export async function employeeReadiness(
  workspaceId: string,
  values: unknown,
  providers: EmployeeProviders,
  claim: (operation: string) => Promise<boolean>,
  chooseFirst?: () => Promise<'finance' | 'equipment'>,
) {
  const parsed = hireSchema.safeParse(values);
  const progress = new Map<Check, Proof>();
  const handoff = (check: Check, reason: string) =>
    ({
      status: 'blocked',
      check,
      reason,
      owner: 'people-01',
      backup: 'people-02',
      recipient: check === 'authorization' && parsed.data?.['access-role'] === 'editor' ? 'approver-01' : owners[check],
      nextAction:
        check === 'authorization'
          ? 'Confirm approval for the requested role.'
          : `Reconcile the ${check} record before continuing. Do not repeat the operation.`,
      deadlineSeconds: 3600,
      proofs: [...progress.values()],
    }) as const;
  if (!parsed.success || parsed.data['offer-state'] !== 'accepted') return handoff('offer', 'accepted-offer-required');
  const hire = Object.freeze(parsed.data);
  const expected = expectations(workspaceId, hire);
  const read = async (check: Check) => {
    progress.delete(check);
    const requestedAt = Date.now();
    try {
      const rows = await providers.read(check, hire);
      if (Array.isArray(rows) && rows.length === 0) return 'missing';
      const proof = verifyOutcome(expected[check], rows, requestedAt);
      if (proof) progress.set(check, proof);
      return proof;
    } catch {
      return null;
    }
  };
  const remaining: Action[] = ['hris', 'access', 'equipment', 'finance', 'orientation'];
  while (remaining.length) {
    if (
      remaining[0] === 'equipment' &&
      remaining[1] === 'finance' &&
      chooseFirst &&
      (await chooseFirst()) === 'finance'
    )
      remaining.splice(0, 2, 'finance', 'equipment');
    const check = remaining.shift()!;
    const offer = await read('offer');
    if (!offer || offer === 'missing') return handoff('offer', 'accepted-offer-required');
    if (check === 'access') {
      const authority = await read('authorization');
      if (!authority || authority === 'missing') return handoff('authorization', 'role-authorization-required');
    }
    const existing = await read(check);
    if (existing === null) return handoff(check, 'unverified-record');
    if (existing === 'missing') {
      const operation = expected[check].operation;
      if (!providers.enabled || !(await claim(operation))) return handoff(check, 'reconcile-claim');
      try {
        await providers.simulate(check, hire, operation);
      } catch {
        const recovered = await read(check);
        if (!recovered || recovered === 'missing') return handoff(check, 'uncertain-effect');
        continue;
      }
      const proof = await read(check);
      if (!proof || proof === 'missing') return handoff(check, 'unverified-record');
    }
  }
  const proofs: Proof[] = [];
  const authority = await read('authorization');
  if (!authority || authority === 'missing') return handoff('authorization', 'role-authorization-required');
  for (const check of checks) {
    const proof = await read(check);
    if (!proof || proof === 'missing') return handoff(check, 'unverified-record');
    proofs.push(proof);
  }
  const now = Date.now();
  for (const [index, check] of checks.entries()) {
    if (!verifyOutcome(expected[check], [proofs[index]], authority.observedAt, now))
      return handoff(check, 'expired-proof');
  }
  if (!verifyOutcome(expected.authorization, [authority], authority.observedAt, now))
    return handoff('authorization', 'expired-proof');
  return { status: 'verified', proofs, authority } as const;
}
