import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const positive = z
  .string()
  .regex(/^[1-9]\d*$/)
  .refine(value => Number.isSafeInteger(Number(value)));
export const offerSchema = z.strictObject({
  'lead-ref': reference,
  'buyer-ref': reference,
  'offer-ref': reference,
  revision: positive,
  cents: positive,
  currency: z.literal('USD'),
  terms: z.enum(['standard', 'amendment-1']),
  payment: z.enum(['prepaid', 'net-45']),
});
export type Offer = z.infer<typeof offerSchema>;

export function requiredApprovals(offer: Offer) {
  const actors: string[] = [];
  if (offer.cents !== '10000') actors.push('pricing-01');
  if (offer.terms !== 'standard') actors.push('legal-01');
  if (offer.payment !== 'prepaid') actors.push('finance-01');
  return actors;
}

export type Action =
  | 'qualification'
  | 'approval'
  | 'proposal'
  | 'acceptance'
  | 'attempt'
  | 'handoff'
  | 'acknowledgment';
export type SaleEvent = {
  kind: Action | 'order' | 'not-executed' | 'revoked';
  source: string;
  actor: string;
  operation: string;
  offer: Offer;
  attempt: number;
  orderId?: string;
};
export type Command = { kind: Action; actor: string; attempt: number };
export type ProviderRecord = { event: SaleEvent; at: number };
export type Simulator = {
  enabled: boolean;
  read(operation: string): ProviderRecord[];
  dispatch(
    command: Command,
    operation: string,
    expected: ProviderRecord[],
    now: number,
  ): 'sent' | 'lost' | 'empty' | 'changed';
  accepts(recipient: string): boolean;
};

export function evaluateSale(offer: Offer, operation: string, events: SaleEvent[]) {
  let cursor = 0;
  const approvals: SaleEvent[] = [];
  const acknowledgments: SaleEvent[] = [];
  const stop = (trigger: string, exhausted = false) => ({ kind: 'stop', trigger, exhausted }) as const;
  const request = (kind: Action, actor: string, attempt: number) =>
    ({ kind: 'request', command: { kind, actor, attempt } }) as const;
  const take = (kind: SaleEvent['kind'], actor: string, source: string, attempt: number, orderId?: string) => {
    const event = events[cursor];
    if (
      !event ||
      !isDeepStrictEqual(event, { kind, actor, source, attempt, operation, offer, ...(orderId ? { orderId } : {}) })
    )
      return null;
    cursor++;
    return event;
  };
  if (events.some(event => event.kind === 'revoked')) return stop('revoked authority or acceptance');
  if (!events.length) return request('qualification', 'sales-01', 1);
  const qualification = take('qualification', 'sales-01', 'lead-register', 1);
  if (!qualification) return stop('lead qualification');
  const authorize = (attempt: number) => {
    for (const actor of requiredApprovals(offer)) {
      if (cursor === events.length) return request('approval', actor, attempt);
      const approval = take('approval', actor, 'approval-register', attempt);
      if (!approval) return stop('offer approval');
      approvals.push(approval);
    }
    return null;
  };
  const gate = authorize(1);
  if (gate) return gate;
  if (cursor === events.length) return request('proposal', 'sales-01', 1);
  const proposal = take('proposal', 'sales-01', 'proposals', 1);
  if (!proposal) return stop('proposal');
  const buyer = offer['buyer-ref'];
  if (['sales-01', 'sales-backup-01', 'pricing-01', 'legal-01', 'finance-01', 'delivery-01'].includes(buyer))
    return stop('independent buyer');
  if (cursor === events.length) return request('acceptance', buyer, 1);
  const acceptance = take('acceptance', buyer, 'signature-register', 1);
  if (!acceptance) return stop('buyer signature');
  let attempt = 1;
  while (true) {
    if (cursor === events.length) return request('attempt', 'sales-01', attempt);
    if (!take('attempt', 'sales-01', 'worker', attempt)) return stop('order operation');
    if (!take('not-executed', 'crm', 'crm', attempt)) break;
    if (attempt === 2) return stop('order attempts exhausted', true);
    attempt++;
    const renewal = authorize(attempt);
    if (renewal) return renewal;
  }
  const orderId = events[cursor]?.orderId;
  if (!orderId || !reference.safeParse(orderId).success) return stop('uncertain CRM write');
  const order = take('order', 'crm', 'crm', attempt, orderId);
  if (!order || events.filter(event => event.kind === 'order').length !== 1) return stop('CRM order');
  const handoffs: SaleEvent[] = [];
  for (const actor of ['delivery-01', 'finance-01']) {
    if (cursor === events.length) return request('handoff', actor, attempt);
    const handoff = take('handoff', actor, 'operations-inbox', attempt, orderId);
    if (!handoff) return stop('order handoff');
    handoffs.push(handoff);
  }
  for (const actor of ['delivery-01', 'finance-01']) {
    if (cursor === events.length) return request('acknowledgment', actor, attempt);
    const acknowledgment = take('acknowledgment', actor, 'operations-inbox', attempt, orderId);
    if (!acknowledgment) return stop('order acknowledgment');
    acknowledgments.push(acknowledgment);
  }
  if (cursor !== events.length) return stop('conflicting evidence');
  return {
    kind: 'verified',
    qualification,
    approvals,
    proposal,
    acceptance,
    order,
    handoffs,
    acknowledgments,
  } as const;
}

const windowMs = 300_000;
export function commandDeadline(command: Command, events: SaleEvent[], times: number[]) {
  const index = events.findIndex(event => {
    if (command.kind === 'handoff' || command.kind === 'acknowledgment') return event.kind === 'order';
    if (command.attempt === 2) return event.kind === 'attempt';
    return false;
  });
  const start = times[index];
  return start === undefined ? undefined : start + windowMs;
}
const owner = 'sales-01';
const backup = 'sales-backup-01';
type Handoff = { trigger: string; deadline: number; escalatedAt?: number; acceptedBy?: string; acceptedAt?: number };

export function reconcile(
  trigger: string,
  recipient: string,
  now: number,
  previous: Handoff | undefined,
  simulator: Simulator,
  immediate: boolean,
  exhausted: boolean,
) {
  const prior = previous?.trigger === trigger ? previous : undefined;
  const deadline = prior?.deadline ?? now + windowMs;
  const base = {
    trigger,
    owner,
    backup,
    nextAction: `Reconcile ${trigger} before continuing. Do not repeat the order.`,
  };
  if (!immediate && !prior?.escalatedAt && now < deadline) return { ...base, status: 'waiting', recipient, deadline };
  const escalatedAt = prior?.escalatedAt ?? (immediate ? now : deadline);
  const assigned = now < escalatedAt + windowMs ? owner : backup;
  const expires = escalatedAt + (assigned === owner ? 1 : 2) * windowMs;
  const acceptedBy = prior?.acceptedBy ?? (now < expires && simulator.accepts(assigned) ? assigned : undefined);
  const acceptedAt = prior?.acceptedAt ?? (acceptedBy ? now : undefined);
  const nextDeadline = acceptedAt === undefined ? expires : acceptedAt + windowMs;
  return {
    ...base,
    escalatedAt,
    acceptedBy,
    acceptedAt,
    recipient: acceptedBy ?? assigned,
    deadline: nextDeadline,
    status: exhausted || now >= nextDeadline ? 'blocked' : 'escalated',
  };
}
