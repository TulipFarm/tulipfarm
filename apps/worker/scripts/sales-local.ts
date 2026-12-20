import type { Offer, SaleEvent, Simulator } from '../src/sales-policy.ts';

export const scenarios = [
  'verified',
  'combined',
  'discount',
  'legal',
  'payment',
  'pending-legal',
  'pending-pricing',
  'pending-finance',
  'unqualified',
  'wrong-buyer',
  'wrong-terms',
  'missing-finance',
  'lost',
  'retry',
  'exhausted',
  'unknown',
  'revoked',
  'duplicate',
  'unsigned',
  'wrong-order',
  'stale',
] as const;

export function salesSandbox(scenario: (typeof scenarios)[number]) {
  const combined = [
    'combined',
    'pending-legal',
    'pending-pricing',
    'pending-finance',
    'retry',
    'exhausted',
    'revoked',
  ].includes(scenario);
  const offer: Offer = Object.freeze({
    'lead-ref': 'lead-1',
    'buyer-ref': 'buyer-1',
    'offer-ref': 'offer-1',
    revision: '1',
    cents: combined || scenario === 'discount' ? '9000' : '10000',
    currency: 'USD',
    terms: combined || scenario === 'legal' ? 'amendment-1' : 'standard',
    payment: combined || scenario === 'payment' ? 'net-45' : 'prepaid',
  });
  const simulator: Simulator = {
    enabled: true,
    losesAcknowledgment: scenario === 'lost',
    accepts: recipient => scenario !== 'missing-finance' || recipient === 'sales-backup-01',
    respond({ kind, actor, attempt }, operation) {
      const base = { operation, attempt, offer };
      switch (kind) {
        case 'qualification':
          return [
            { ...base, kind, source: 'lead-register', actor: scenario === 'unqualified' ? 'unqualified' : 'sales-01' },
          ];
        case 'approval':
          if (scenario === `pending-${actor.slice(0, -3)}`) return [];
          return [{ ...base, kind, source: 'approval-register', actor }];
        case 'proposal':
          return [{ ...base, kind, source: 'proposals', actor: 'sales-01' }];
        case 'acceptance':
          if (scenario === 'unsigned') return [];
          return [
            {
              ...base,
              kind,
              source: 'signature-register',
              actor: scenario === 'wrong-buyer' ? 'sales-01' : 'buyer-1',
              offer: scenario === 'wrong-terms' ? { ...offer, payment: 'net-45' } : offer,
            },
          ];
        case 'attempt': {
          if (scenario === 'unknown') return [];
          if (scenario === 'exhausted' || (scenario === 'retry' && attempt === 1))
            return [{ ...base, kind: 'not-executed', source: 'crm', actor: 'crm' }];
          const order: SaleEvent = { ...base, kind: 'order', actor: 'crm', source: 'crm', orderId: 'order-1' };
          if (scenario === 'duplicate') return [order, { ...order, orderId: 'order-2' }];
          if (scenario === 'revoked')
            return [order, { ...base, kind: 'revoked', source: 'approval-register', actor: 'pricing-01' }];
          return [order];
        }
        case 'handoff':
          return [{ ...base, kind, source: 'operations-inbox', actor, orderId: 'order-1' }];
        case 'acknowledgment':
          if (scenario === 'missing-finance' && actor === 'finance-01') return [];
          return [
            {
              ...base,
              kind,
              source: 'operations-inbox',
              actor,
              orderId: scenario === 'wrong-order' ? 'order-2' : 'order-1',
              offer: scenario === 'stale' ? { ...offer, revision: '2' } : offer,
            },
          ];
      }
    },
  };
  return { offer, simulator };
}
