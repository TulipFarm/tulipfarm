import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { checkSqlRelations, definedRelations, relationProblems } from './check-sql-relations.ts';
import { readWorkspaces } from './check.ts';

test('migration tables, views and relation renames define names, not columns or constraints', () => {
  const defined = definedRelations(`
    CREATE TABLE IF NOT EXISTS {{schema}}.tf_members (id uuid);
    CREATE OR REPLACE VIEW "workspace"."tf_visible" AS SELECT * FROM {{schema}}.tf_members;
    CREATE MATERIALIZED VIEW app.tf_cached AS SELECT 1;
    ALTER TABLE {{schema}}.tf_members RENAME TO tf_memberships;
    ALTER TABLE {{schema}}.tf_memberships RENAME COLUMN id TO tf_not_a_table;
    ALTER TABLE {{schema}}.tf_memberships RENAME CONSTRAINT old TO tf_not_a_relation;
    -- CREATE TABLE tf_commented (id int);
  `);
  assert.deepEqual([...defined].sort(), ['tf_cached', 'tf_members', 'tf_memberships', 'tf_visible']);
});

test('SQL relation discovery covers every workspace and TypeScript extension', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sql-relation-workspaces-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const expected: string[] = [];
  for (const workspace of await readWorkspaces()) {
    for (const extension of ['ts', 'tsx', 'mts', 'cts']) {
      const path = `${workspace.directory}/src/nested/store.${extension}`;
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), 'SELECT * FROM tf_missing_relation');
      expected.push(`${path}:1: undefined SQL relation tf_missing_relation`);
    }
  }
  assert.ok(expected.length > 0);
  assert.deepEqual(checkSqlRelations(root).sort(), expected.sort());
});

test('Rust and TypeScript SQL references cannot use the nonexistent team membership relation', () => {
  const defined = definedRelations('CREATE TABLE {{schema}}.tf_member_teams (membership_id uuid, team_id uuid);');
  for (const path of ['crates/example/src/store.rs', 'packages/example/src/store.ts', 'apps/example/src/store.ts']) {
    for (const query of [
      'SELECT * FROM {schema}.tf_team_memberships',
      'SELECT * FROM "workspace"."tf_team_memberships"',
      'SELECT * FROM tf_member_teams JOIN tf_team_memberships USING (membership_id)',
      'INSERT INTO tf_team_memberships VALUES (1)',
      'GRANT SELECT ON TABLE workspace.tf_team_memberships TO runtime',
      'CREATE INDEX members ON workspace.tf_team_memberships (membership_id)',
      "const name = table(tx, 'tf_team_memberships');",
      'let name = qualified(schema, "tf_team_memberships");',
      'let name = qualified("workspace", "tf_team_memberships");',
      "SELECT * FROM ${relation(tx, 'tf_team_memberships')}",
    ]) {
      assert.deepEqual(relationProblems(path, query, defined), [
        `${path}:1: undefined SQL relation tf_team_memberships`,
      ]);
    }
    assert.deepEqual(relationProblems(path, 'SELECT * FROM {schema}.tf_member_teams', defined), []);
  }
});

test('reports source lines and ignores nonrelation identifiers and test-local tables', () => {
  assert.deepEqual(relationProblems('packages/example/src/store.ts', "table(\n tx,\n 'tf_unknown'\n)", new Set()), [
    'packages/example/src/store.ts:3: undefined SQL relation tf_unknown',
  ]);
  const source = [
    'const action = "tf_button";',
    'const sql = `CREATE TABLE tf_probe (id int);',
    'SELECT * FROM tf_probe;',
    'SELECT * FROM tf_missing;`;',
  ].join('\n');
  assert.deepEqual(relationProblems('packages/example/test/store.test.ts', source, new Set()), [
    'packages/example/test/store.test.ts:4: undefined SQL relation tf_missing',
  ]);
  assert.ok(
    relationProblems('packages/example/src/store.ts', source, new Set()).some(line => line.includes('tf_probe')),
  );
});

test('functions do not define relations, and test fixtures do not exempt production references', () => {
  const rolloutFixture = 'apps/api/test/behind-workspace.integration.ts';
  assert.deepEqual(relationProblems(rolloutFixture, 'SELECT * FROM tf_added_by_this_release', new Set()), []);
  assert.equal(relationProblems(rolloutFixture, 'SELECT * FROM tf_other_missing', new Set()).length, 1);
  assert.equal(
    relationProblems('apps/api/src/store.ts', 'SELECT * FROM tf_added_by_this_release', new Set()).length,
    1,
  );
  assert.deepEqual(relationProblems('packages/example/src/store.ts', 'SELECT * FROM tf_function()', new Set()), []);
  assert.equal(
    relationProblems('packages/example/src/store.ts', 'SELECT * FROM tf_function', new Set(), new Set(['tf_function']))
      .length,
    1,
  );
  assert.deepEqual(
    [
      ...definedRelations(
        "const probe = schema => qualified(schema, 'tf_probe'); const sql = `CREATE TABLE ${probe(schema)} (id int)`;",
      ),
    ],
    ['tf_probe'],
  );
});

test('repository scan includes both migration streams and Rust, package and app sources', t => {
  const root = mkdtempSync(join(tmpdir(), 'sql-relations-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  write('packages/workspace-storage/common/0001_baseline.sql', 'CREATE TABLE {{schema}}.tf_members (id int);');
  write('apps/database/migrations/0001_baseline.sql', 'CREATE VIEW app.tf_platform AS SELECT 1;');
  write('crates/example/src/store.rs', 'SELECT * FROM {schema}.tf_members; SELECT * FROM {schema}.tf_missing_rust');
  write('packages/example/src/store.ts', "table(tx, 'tf_platform'); relation(tx, 'tf_missing_package')");
  write('apps/example/src/store.ts', 'SELECT * FROM tf_missing_app');
  write('packages/example/dist/store.ts', 'SELECT * FROM tf_ignored');
  assert.deepEqual(checkSqlRelations(root).sort(), [
    'apps/example/src/store.ts:1: undefined SQL relation tf_missing_app',
    'crates/example/src/store.rs:1: undefined SQL relation tf_missing_rust',
    'packages/example/src/store.ts:1: undefined SQL relation tf_missing_package',
  ]);
});
