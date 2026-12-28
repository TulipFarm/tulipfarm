import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  pipelined,
  pipelinedAll,
  relationInstalled,
  relationReadable,
  sharedLookup,
} from '../../src/transaction-reads.ts';
import { Client } from 'pg';

async function client(t) {
  assert.ok(process.env.TEST_ADMIN_DATABASE_URL, 'Set TEST_ADMIN_DATABASE_URL to a disposable local PostgreSQL server');
  const db = new Client({ connectionString: process.env.TEST_ADMIN_DATABASE_URL, statement_timeout: 10000 });
  await db.connect();
  const failures = [];
  db.on('error', error => failures.push(error));
  t.after(() => db.end().catch(() => {}));
  await db.query('BEGIN');
  return { db, failures };
}

const who = result => result.rows[0]?.who;

test('a sibling query still waiting when a pipelined batch settles gets its own reply', async t => {
  const { db, failures } = await client(t);
  const batch = pipelined(db, () => [db.query("SELECT 'a1' AS who"), db.query("SELECT 'a2' AS who")]);
  const sibling = (async () => {
    const first = await db.query("SELECT 'b1' AS who, pg_sleep(0.05)");
    const second = await db.query("SELECT 'b2' AS who");
    return [who(first), who(second)];
  })();
  const late = (async () => {
    await new Promise(resolve => setTimeout(resolve, 1));
    return who(await db.query("SELECT 'c1' AS who"));
  })();
  const settled = await batch;
  assert.deepEqual(
    settled.map(result => who(result.value)),
    ['a1', 'a2'],
  );
  assert.deepEqual(await sibling, ['b1', 'b2']);
  assert.equal(await late, 'c1');
  assert.deepEqual(failures, []);
  assert.equal(db.pipeline, false);
  assert.equal(who(await db.query("SELECT 'after' AS who")), 'after');
});

test('concurrent pipelined batches beside plain reads each get their own rows', async t => {
  const { db, failures } = await client(t);
  const reads = Array.from({ length: 20 }, (_, index) => async () => {
    if (index % 3 === 0)
      return pipelinedAll(db, [
        async () => who(await db.query(`SELECT 'p${index}a' AS who, pg_sleep(0.002)`)),
        async () => who(await db.query(`SELECT 'p${index}b' AS who`)),
      ]);
    const first = who(await db.query(`SELECT 's${index}a' AS who, pg_sleep(0.003)`));
    return [first, who(await db.query(`SELECT 's${index}b' AS who`))];
  });
  const results = await Promise.all(reads.map(read => read()));
  assert.deepEqual(
    results,
    reads.map((_, index) => (index % 3 === 0 ? [`p${index}a`, `p${index}b`] : [`s${index}a`, `s${index}b`])),
  );
  assert.deepEqual(failures, []);
  assert.equal(db.pipeline, false);
});

async function grants(t) {
  const { db, failures } = await client(t);
  await db.query('CREATE TEMP TABLE shared_grants (item uuid, person uuid, permission text) ON COMMIT DROP');
  const items = Array.from({ length: 30 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  const people = ['a', 'b'].map(letter => `${letter.repeat(8)}-0000-4000-8000-000000000000`);
  const allowed = (item, person, permission) =>
    (items.indexOf(item) + people.indexOf(person) + (permission === 'read' ? 0 : 1)) % 3 === 0;
  const checks = items.flatMap(item =>
    people.flatMap(person => ['read', 'manage'].map(permission => [item, person, permission])),
  );
  for (const [item, person, permission] of checks)
    if (allowed(item, person, permission))
      await db.query('INSERT INTO shared_grants VALUES ($1,$2,$3)', [item, person, permission]);
  let sent = 0;
  const query = db.query.bind(db) as (...args: unknown[]) => unknown;
  (db as { query: unknown }).query = (...args: unknown[]) => {
    sent++;
    return query(...args);
  };
  return { db, failures, items, people, allowed, checks, sent: () => sent };
}

const grantSql = 'SELECT item, person, permission FROM shared_grants WHERE item=$1 AND person=$2 AND permission=$3';
const grantTypes = ['uuid', 'uuid', 'text'] as const;

test('shared lookups give each item, person and permission only its own answer', async t => {
  const { db, failures, allowed, checks, sent } = await grants(t);
  const asked = [...checks, ...checks.toReversed()];
  const answers = await pipelinedAll(
    db,
    asked.map((values, index) => async () => {
      for (let step = 0; step < index % 4; step++) await Promise.resolve();
      return sharedLookup(db, grantSql, grantTypes, values);
    }),
  );
  for (const [index, [item, person, permission]] of asked.entries()) {
    const expected = allowed(item, person, permission) ? [{ item, person, permission }] : [];
    assert.deepEqual(answers[index]!.rows, expected);
    assert.equal(answers[index]!.rowCount, expected.length);
  }
  assert.equal(sent(), 1);
  assert.deepEqual(failures, []);
});

test('a shared lookup sees writes made earlier in the transaction', async t => {
  const { db, items, people } = await grants(t);
  const read = () =>
    pipelinedAll(
      db,
      items.map(item => () => sharedLookup(db, grantSql, grantTypes, [item, people[0]!, 'read'])),
    );
  assert.equal((await read())[0]!.rowCount, 1);
  await db.query('DELETE FROM shared_grants');
  assert.ok((await read()).every(result => result.rowCount === 0));
});

test('a failed shared lookup rejects every caller with the real error', async t => {
  const { db, items } = await grants(t);
  const settled = await pipelined(db, () => [
    ...items.map(item => sharedLookup(db, 'SELECT 1/0 AS broken WHERE $1 IS NOT NULL', ['uuid'], [item])),
    sharedLookup(db, 'SELECT 1 WHERE $1 IS NULL', ['uuid'], [items[0]!]),
  ]);
  const codes = settled.map(result => (result.status === 'rejected' ? result.reason.code : 'answered'));
  assert.deepEqual(new Set(codes.slice(0, -1)), new Set(['22012']));
  assert.equal(codes.at(-1), '25P02');
});

test('outside a pipelined batch a shared lookup is one plain query', async t => {
  const { db, items, people, sent } = await grants(t);
  const result = await sharedLookup(db, grantSql, grantTypes, [items[0]!, people[0]!, 'read']);
  assert.equal(result.rowCount, 1);
  assert.equal(sent(), 1);
});

test('a table added while the process runs is noticed, then never looked up again', async t => {
  const { db } = await client(t);
  const [first, second] = [randomUUID(), randomUUID()].map(id => `ws_${id.replaceAll('-', '')}`);
  await db.query(`CREATE SCHEMA ${first}; CREATE SCHEMA ${second}`);
  const lookups = [];
  const query = db.query;
  t.mock.method(db, 'query', function (text, ...rest) {
    if (String(text).includes('to_regclass')) lookups.push(rest[0][0]);
    return query.call(this, text, ...rest);
  });
  const table = `"${first}"."tf_later"`;
  for (const check of [relationInstalled, relationReadable]) assert.equal(await check(db, table), false);
  await db.query(`CREATE TABLE ${table} (id int)`);
  for (const check of [relationInstalled, relationReadable]) assert.equal(await check(db, table), true);
  assert.equal(lookups.length, 4);
  for (const check of [relationInstalled, relationReadable]) assert.equal(await check(db, table), true);
  assert.equal(lookups.length, 4);
  assert.equal(await relationInstalled(db, `"${second}"."tf_later"`), false);
  assert.equal(lookups.length, 5);
});

test('a table that exists but may not be read is not remembered as readable', async t => {
  const { db } = await client(t);
  const id = randomUUID().replaceAll('-', '');
  const table = `"ws_${id}"."tf_private"`;
  await db.query(`CREATE SCHEMA ws_${id}; CREATE TABLE ${table} (id int); CREATE ROLE reader_${id};
    GRANT USAGE ON SCHEMA ws_${id} TO reader_${id}; SET LOCAL ROLE reader_${id}`);
  assert.equal(await relationInstalled(db, table), true);
  assert.equal(await relationReadable(db, table), false);
  await db.query(`RESET ROLE; GRANT SELECT ON ${table} TO reader_${id}; SET LOCAL ROLE reader_${id}`);
  assert.equal(await relationReadable(db, table), true);
});
