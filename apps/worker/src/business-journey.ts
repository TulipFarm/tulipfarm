import { isDeepStrictEqual } from 'node:util';

const brief = {
  brief: 'brief-1',
  channel: 'newsletter',
  audience: 'opted-in',
  claim: 'guided-demo',
  currency: 'USD',
  cents: '4000',
  metric: 'qualified-signups',
};
const item = { item: 'work-1', repository: 'sample', criteria: 'empty-cart-total-zero', environment: 'staging' };
export const journeys = {
  publish: {
    name: 'marketing-campaign',
    table: 'briefs',
    owner: 'campaign-01',
    backup: 'campaign-backup-01',
    input: brief,
    operation: 'publish:brief-1',
    effect: 'published',
    evidence: [
      { action: 'approved', source: 'approval-register', actor: 'marketing-approver-01', ...brief },
      {
        action: 'reserved',
        source: 'ledger',
        levels: ['workspace', 'campaign', 'run', 'action'],
        cents: 4000,
        currency: 'USD',
      },
      { action: 'published', source: 'publisher', post: 'post-1', ...brief },
      { action: 'spend-settled', source: 'ledger', post: 'post-1', cents: 4000, currency: 'USD', remainingCents: 1000 },
      {
        action: 'conversion-attributed',
        source: 'analytics',
        post: 'post-1',
        metric: brief.metric,
        count: 1,
        lead: 'lead-2',
        windowMinutes: 10,
      },
      {
        action: 'lead-transferred',
        source: 'crm',
        target: 'sales-inbox',
        post: 'post-1',
        lead: 'lead-2',
        qualified: true,
      },
      { action: 'lead-accepted', source: 'sales-inbox', actor: 'sales-01', lead: 'lead-2', post: 'post-1' },
    ],
  },
  deliver: {
    name: 'software-delivery',
    table: 'changes',
    owner: 'engineering-01',
    backup: 'engineering-backup-01',
    input: item,
    operation: 'deliver:work-1',
    effect: 'merged',
    evidence: [
      { action: 'accepted', source: 'product-01', ...item },
      {
        action: 'reviewed',
        source: 'review-register',
        item: item.item,
        revision: 'rev-2',
        reviewer: 'reviewer-01',
        approved: true,
      },
      { action: 'checks-passed', source: 'ci', revision: 'rev-2', required: 2, passed: 2 },
      { action: 'merge-authorized', source: 'maintainer-01', repository: 'sample', revision: 'rev-2' },
      {
        action: 'merged',
        source: 'repository',
        repository: 'sample',
        item: item.item,
        revision: 'rev-2',
        artifact: 'build-2',
      },
      { action: 'deploy-authorized', source: 'release-01', environment: 'staging', artifact: 'build-2' },
      { action: 'staging-deployed', source: 'deployments', environment: 'staging', artifact: 'build-2' },
      {
        action: 'criteria-verified',
        source: 'acceptance-runner',
        environment: 'staging',
        artifact: 'build-2',
        criteria: item.criteria,
        totalCents: 0,
      },
    ],
  },
};
export type Step = keyof typeof journeys;
export type Receipt = { at: number; data: { action: string; [key: string]: unknown } };
export const windowMs = 300_000;
export const conversionWindowMs = 600_000;
export const decisionOwners = new Map([
  ['approved', 'marketing-approver-01'],
  ['lead-accepted', 'sales-01'],
  ['accepted', 'product-01'],
  ['reviewed', 'reviewer-01'],
  ['merge-authorized', 'maintainer-01'],
  ['deploy-authorized', 'release-01'],
]);
export type Request = { operation: string; action: string; attempt: number; deadline: number };
export type Provider = {
  publication?(record: string): string;
  step: Step;
  current(): boolean;
  revoked(): boolean;
  repaired(operation: string, actor: string, field: string, value: string): boolean;
  observe(operation: string, action: string, history: Receipt[], now: number): boolean;
  release(request: Request): boolean;
  read(operation: string): Receipt[];
  authorized(operation: string, action: string, now: number): boolean;
  disposition(request: Request): 'done' | 'not-executed' | 'unknown';
  dispatch(request: Request, history: Receipt[], now: number): 'sent' | 'lost' | 'refused';
};
export function invalidEvidence(step: Step, records: Receipt[], now: number) {
  const expected = journeys[step].evidence;
  return records.some(({ at, data }, i) => {
    if (
      !Number.isSafeInteger(at) ||
      at > now ||
      at < (records[i - 1]?.at ?? 0) ||
      !isDeepStrictEqual(data, expected[i])
    )
      return true;
    return false;
  });
}
