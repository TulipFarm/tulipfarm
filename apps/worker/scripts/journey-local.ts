import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Provider, Step, Receipt } from '../src/business-journey.ts';

export const scenarios = [
  'verified',
  'lost',
  'retry',
  'unknown',
  'no-acceptance',
  'failed-ci',
  'stale-review',
  'no-merge',
  'no-deploy',
  'revoked',
  'exhausted',
] as const;

export function localJourney(db: DatabaseSync, step: Step, scenario: (typeof scenarios)[number]): Provider {
  const worker = randomUUID();
  db.exec(`CREATE TABLE IF NOT EXISTS workers(step TEXT PRIMARY KEY, worker TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS receipts(id INTEGER PRIMARY KEY,operation TEXT,action TEXT,at INTEGER,data TEXT,worker TEXT,UNIQUE(operation,action));
    CREATE TABLE IF NOT EXISTS dispatches(operation TEXT,action TEXT,attempt INTEGER,deadline INTEGER,status TEXT,worker TEXT, PRIMARY KEY(operation,action,attempt));
    CREATE TABLE IF NOT EXISTS budgets(level TEXT PRIMARY KEY,remaining INTEGER CHECK(remaining>=0),held INTEGER DEFAULT 0);
    INSERT OR IGNORE INTO budgets(level,remaining) VALUES ('workspace',5000),('campaign',5000),('run',5000),('action',5000)`);
  db.prepare('INSERT OR REPLACE INTO workers VALUES(?,?)').run(step, worker);
  const current = () => !!db.prepare('SELECT 1 FROM workers WHERE step=? AND worker=?').get(step, worker);
  const read = (operation: string): Receipt[] =>
    db
      .prepare('SELECT at,data FROM receipts WHERE operation=? ORDER BY id')
      .all(operation)
      .map(row => ({ at: Number(row.at), data: JSON.parse(String(row.data)) }));
  const campaign = {
    brief: 'brief-1',
    channel: 'newsletter',
    audience: 'opted-in',
    claim: 'guided-demo',
    currency: 'USD',
    cents: '4000',
    metric: 'qualified-signups',
  };
  const change = { item: 'work-1', repository: 'sample', criteria: 'empty-cart-total-zero', environment: 'staging' };
  const authorized = (operation: string, action: string, now: number) => {
    if (!current() || !operation.startsWith(`${step}:`)) return false;
    if (scenario === 'revoked' && ['published', 'merged'].includes(action)) return false;
    if (scenario === 'no-acceptance' && action === 'lead-accepted') return false;
    if (scenario === 'failed-ci' && action === 'checks-passed') return false;
    if (scenario === 'no-merge' && action === 'merge-authorized') return false;
    if (scenario === 'no-deploy' && action === 'deploy-authorized') return false;
    const history = read(operation);
    const gate =
      action === 'published'
        ? 'approved'
        : action === 'merged'
          ? 'merge-authorized'
          : action === 'staging-deployed'
            ? 'deploy-authorized'
            : null;
    return !gate || history.some(r => r.data.action === gate && now >= r.at && now - r.at <= 300_000);
  };
  function perform(action: string, history: Receipt[]) {
    const post = 'post-1';
    const lead = 'lead-2';
    const revision = 'rev-2';
    const artifact = 'build-2';
    const last = history.at(-1)?.data;
    if (step === 'publish') {
      switch (action) {
        case 'approved':
          return { action, source: 'approval-register', actor: 'marketing-approver-01', ...campaign };
        case 'reserved': {
          const cents = Number(campaign.cents);
          if (
            last?.action !== 'approved' ||
            db
              .prepare('UPDATE budgets SET remaining=remaining-?,held=held+? WHERE remaining>=?')
              .run(cents, cents, cents).changes !== 4
          )
            return;
          return {
            action,
            source: 'ledger',
            levels: ['workspace', 'campaign', 'run', 'action'],
            cents,
            currency: 'USD',
          };
        }
        case 'published':
          if (last?.action === 'reserved') return { action, source: 'publisher', post, ...campaign };
          return;
        case 'spend-settled': {
          if (
            last?.post !== post ||
            db.prepare('UPDATE budgets SET held=0 WHERE held=?').run(Number(last.cents)).changes !== 4
          )
            return;
          const account = db.prepare("SELECT remaining FROM budgets WHERE level='campaign'").get();
          return {
            action,
            source: 'ledger',
            post,
            cents: Number(last.cents),
            currency: last.currency,
            remainingCents: account?.remaining,
          };
        }
        case 'conversion-attributed':
          return {
            action,
            source: 'analytics',
            post: last?.post,
            metric: campaign.metric,
            count: 1,
            lead,
            windowMinutes: 10,
          };
        case 'lead-transferred':
          return {
            action,
            source: 'crm',
            target: 'sales-inbox',
            post: last?.post,
            lead: last?.lead,
            qualified: last?.count === 1,
          };
        case 'lead-accepted':
          return { action, source: 'sales-inbox', actor: 'sales-01', lead: last?.lead, post: last?.post };
      }
    } else {
      switch (action) {
        case 'accepted':
          return { action, source: 'product-01', ...change };
        case 'reviewed':
          return {
            action,
            source: 'review-register',
            item: last?.item,
            revision: scenario === 'stale-review' ? 'rev-1' : revision,
            reviewer: 'reviewer-01',
            approved: true,
          };
        case 'checks-passed':
          return { action, source: 'ci', revision: last?.revision, required: 2, passed: 2 };
        case 'merge-authorized':
          return { action, source: 'maintainer-01', repository: change.repository, revision: last?.revision };
        case 'merged':
          return {
            action,
            source: 'repository',
            repository: last?.repository,
            item: change.item,
            revision: last?.revision,
            artifact,
          };
        case 'deploy-authorized':
          return { action, source: 'release-01', environment: change.environment, artifact: last?.artifact };
        case 'staging-deployed':
          return { action, source: 'deployments', environment: last?.environment, artifact: last?.artifact };
        case 'criteria-verified':
          return {
            action,
            source: 'acceptance-runner',
            environment: last?.environment,
            artifact: last?.artifact,
            criteria: change.criteria,
            totalCents: 0,
          };
      }
    }
  }
  const provider: Provider = {
    step,
    current,
    read,
    authorized,
    disposition({ operation, action, attempt, deadline }) {
      const status = db
        .prepare('SELECT status FROM dispatches WHERE operation=? AND action=? AND attempt=? AND deadline=?')
        .get(operation, action, attempt, deadline)?.status;
      return status === 'done' || status === 'not-executed' ? status : 'unknown';
    },
    dispatch(request, history, now) {
      const { operation, action, attempt, deadline } = request;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (
          !authorized(operation, action, now) ||
          !isDeepStrictEqual(history, read(operation)) ||
          now > deadline ||
          !(attempt === 1 || (attempt === 2 && provider.disposition({ ...request, attempt: 1 }) === 'not-executed'))
        )
          return 'refused';
        const main = action === (step === 'publish' ? 'published' : 'merged');
        const status =
          main && scenario === 'unknown'
            ? 'unknown'
            : main && (scenario === 'exhausted' || (scenario === 'retry' && attempt === 1))
              ? 'not-executed'
              : 'done';
        if (
          !db
            .prepare('INSERT OR IGNORE INTO dispatches VALUES(?,?,?,?,?,?)')
            .run(operation, action, attempt, deadline, status, worker).changes
        )
          return 'refused';
        if (status === 'done') {
          const data = perform(action, history);
          if (!data) return 'refused';
          db.prepare('INSERT INTO receipts(operation,action,at,data,worker) VALUES(?,?,?,?,?)').run(
            operation,
            action,
            now,
            JSON.stringify(data),
            worker,
          );
        }
        db.exec('COMMIT');
        return main && scenario === 'lost' ? 'lost' : 'sent';
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
      }
    },
  };
  return provider;
}
