import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { decisionOwners, journeys, windowMs, type Provider, type Step, type Receipt } from '../src/business-journey.ts';

export const scenarios = [
  'verified',
  'lost',
  'retry',
  'unknown',
  'no-acceptance',
  'no-approval',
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
    CREATE TABLE IF NOT EXISTS decisions(operation TEXT,action TEXT,actor TEXT,payload TEXT,expires INTEGER,PRIMARY KEY(operation,action));
    CREATE TABLE IF NOT EXISTS repairs(operation TEXT,actor TEXT,field TEXT,value TEXT,PRIMARY KEY(operation,field));
    CREATE TABLE IF NOT EXISTS releases(operation TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS receipts(id INTEGER PRIMARY KEY,operation TEXT,action TEXT,at INTEGER,data TEXT,worker TEXT,UNIQUE(operation,action));
    CREATE TABLE IF NOT EXISTS dispatches(operation TEXT,action TEXT,attempt INTEGER,deadline INTEGER,status TEXT,worker TEXT, PRIMARY KEY(operation,action,attempt));
    CREATE TABLE IF NOT EXISTS budgets(level TEXT PRIMARY KEY,remaining INTEGER CHECK(remaining>=0),held INTEGER DEFAULT 0);
    INSERT OR IGNORE INTO budgets(level,remaining) VALUES ('workspace',5000),('campaign',5000),('run',5000),('action',5000)`);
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
  const spec = journeys[step];
  db.exec(
    `CREATE TABLE IF NOT EXISTS publications(record TEXT PRIMARY KEY,operation TEXT UNIQUE NOT NULL CHECK(operation GLOB 'publish:????????-????-????-????-????????????'))`,
  );
  const known = (operation: string) =>
    operation === spec.operation ||
    (step === 'publish' && !!db.prepare('SELECT 1 FROM publications WHERE operation=?').get(operation));
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('SELECT 1 FROM workers WHERE step=?').get(step)) {
      const seed = (action: string, data: object) => {
        db.prepare('INSERT INTO decisions VALUES(?,?,?,?,?)').run(
          spec.operation,
          action,
          decisionOwners.get(action)!,
          JSON.stringify({ action, ...data }),
          Date.now() + windowMs,
        );
      };
      if (step === 'publish') {
        if (scenario !== 'no-approval')
          seed('approved', { source: 'approval-register', actor: 'marketing-approver-01', ...campaign });
        if (scenario !== 'no-acceptance')
          seed('lead-accepted', { source: 'sales-inbox', actor: 'sales-01', lead: 'lead-2', post: 'post-1' });
      } else {
        seed('accepted', { source: 'product-01', ...change });
        seed('reviewed', {
          source: 'review-register',
          item: change.item,
          revision: scenario === 'stale-review' ? 'rev-1' : 'rev-2',
          reviewer: 'reviewer-01',
          approved: true,
        });
        if (scenario !== 'no-merge')
          seed('merge-authorized', { source: 'maintainer-01', repository: change.repository, revision: 'rev-2' });
        if (scenario !== 'no-deploy')
          seed('deploy-authorized', { source: 'release-01', environment: change.environment, artifact: 'build-2' });
      }
    }
    db.prepare('INSERT OR REPLACE INTO workers VALUES(?,?)').run(step, worker);
    db.exec('COMMIT');
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
  const decision = (operation: string, action: string) =>
    db
      .prepare('SELECT actor,payload,expires FROM decisions WHERE operation=? AND action=? AND actor=?')
      .get(operation, action, decisionOwners.get(action) ?? '');
  const repaired: Provider['repaired'] = (operation, actor, field, value) =>
    !!db
      .prepare('SELECT 1 FROM repairs WHERE operation=? AND actor=? AND field=? AND value=?')
      .get(operation, actor, field, value);
  const authorized = (operation: string, action: string, now: number) => {
    if (!current() || !known(operation) || scenario === 'revoked') return false;
    if (scenario === 'failed-ci' && action === 'checks-passed' && !repaired(operation, 'ci-01', 'runner', 'rev-2'))
      return false;
    const history = read(operation);
    const gate =
      action === 'published'
        ? 'approved'
        : action === 'merged'
          ? 'merge-authorized'
          : action === 'staging-deployed'
            ? 'deploy-authorized'
            : null;
    if (!gate) return true;
    const grant = decision(operation, gate);
    return (
      !!grant &&
      Number(grant.expires) >= now &&
      history.some(
        r =>
          r.data.action === gate &&
          now >= r.at &&
          now - r.at <= windowMs &&
          isDeepStrictEqual(r.data, JSON.parse(String(grant.payload))),
      )
    );
  };
  function perform(action: string, history: Receipt[]) {
    const post = 'post-1';
    const lead = 'lead-2';
    const artifact = 'build-2';
    const last = history.at(-1)?.data;
    if (step === 'publish') {
      switch (action) {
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
      }
    } else {
      switch (action) {
        case 'checks-passed':
          return { action, source: 'ci', revision: last?.revision, required: 2, passed: 2 };
        case 'merged':
          return {
            action,
            source: 'repository',
            repository: last?.repository,
            item: change.item,
            revision: last?.revision,
            artifact,
          };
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
    publication(record) {
      const row = db.prepare('SELECT operation FROM publications WHERE record=?').get(record);
      return row ? String(row.operation) : spec.operation;
    },
    step,
    current,
    read,
    authorized,
    repaired,
    revoked: () => scenario === 'revoked',
    observe(operation, action, history, now) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const entry = decision(operation, action);
        if (
          !entry ||
          !current() ||
          !known(operation) ||
          Number(entry.expires) < now ||
          !isDeepStrictEqual(read(operation), history) ||
          spec.evidence[history.length]?.action !== action
        )
          return false;
        db.prepare('INSERT INTO receipts(operation,action,at,data,worker) VALUES(?,?,?,?,?)').run(
          operation,
          action,
          now,
          entry.payload!,
          entry.actor!,
        );
        db.exec('COMMIT');
        return true;
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
      }
    },
    release(request) {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (
          !current() ||
          !known(request.operation) ||
          request.action !== 'published' ||
          provider.disposition(request) !== 'not-executed' ||
          read(request.operation).at(-1)?.data.action !== 'reserved'
        )
          return false;
        if (
          db.prepare('INSERT OR IGNORE INTO releases VALUES(?)').run(request.operation).changes &&
          db.prepare('UPDATE budgets SET remaining=remaining+held,held=0 WHERE held=?').run(Number(campaign.cents))
            .changes !== 4
        )
          return false;
        db.exec('COMMIT');
        return true;
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
      }
    },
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
          decisionOwners.has(action) ||
          spec.evidence[history.length]?.action !== action ||
          !authorized(operation, action, now) ||
          !isDeepStrictEqual(history, read(operation)) ||
          now > deadline ||
          !(attempt === 1 || (attempt === 2 && provider.disposition({ ...request, attempt: 1 }) === 'not-executed'))
        )
          return 'refused';
        const main = action === spec.effect;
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
          if (step === 'publish' && action === 'reserved') {
            const midnight = Math.floor(now / 86_400_000) * 86_400_000;
            db.prepare(
              `UPDATE budgets SET remaining=5000-held
               WHERE EXISTS(SELECT 1 FROM receipts WHERE action='spend-settled')
               AND NOT EXISTS(SELECT 1 FROM receipts WHERE action='spend-settled' AND at>=?)`,
            ).run(midnight);
          }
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
