import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const migrationGlobs = [
  'packages/workspace-storage/common/*.sql',
  'apps/database/migrations/*.sql',
  'packages/conversations/provenance/*.sql',
];
const sourceGlobs = ['crates/**/*.rs', 'packages/**/*.{ts,tsx,mts,cts}', 'apps/**/*.{ts,tsx,mts,cts}'];
const identifier = String.raw`(?:(?:"[^"]+"|[\w{}$%]+)\s*\.\s*)?"?(tf_[a-z0-9_]+)"?`;
const declarations = String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:MATERIALIZED|UNLOGGED|TEMPORARY|TEMP)\s+)?(?:TABLE|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?${identifier}`;
const renames = String.raw`\bALTER\s+(?:TABLE|VIEW)\s+(?:IF\s+EXISTS\s+)?${identifier}\s+RENAME\s+TO\s+"?(tf_[a-z0-9_]+)`;

function withoutComments(source: string) {
  return source.replace(/\/\*[\s\S]*?\*\/|^\s*(?:\/\/|--).*$/gm, match => match.replace(/[^\n]/g, ' '));
}

export function definedRelations(sql: string) {
  let source = withoutComments(sql);
  const bindings = new Map(
    Array.from(
      source.matchAll(
        /\b(\w+)\s*=\s*(?:(?:\([^)]*\)|\w+)\s*=>\s*)?(?:qualified|table|relation)\([^;\n]*?['"](tf_[a-z0-9_]+)['"]\s*\)/g,
      ),
      match => [match[1], match[2]],
    ),
  );
  source = source.replace(/\$\{(\w+)(?:\([^}]*\))?\}/g, (match, name) => bindings.get(name) ?? match);
  source = source.replace(/\$\{(?:qualified|table|relation)\([^}\n]*?['"](tf_[a-z0-9_]+)['"]\s*\)\}/g, '$1');
  return new Set([
    ...Array.from(source.matchAll(new RegExp(declarations, 'gi')), match => match[1]),
    ...Array.from(source.matchAll(new RegExp(renames, 'gi')), match => match[2]),
  ]);
}

export function relationProblems(
  path: string,
  source: string,
  defined: ReadonlySet<string>,
  routines: ReadonlySet<string> = new Set(),
) {
  const text = withoutComments(source);
  const local = /(?:^|\/)(?:test|tests)\//.test(path) ? definedRelations(text) : new Set<string>();
  const patterns = [
    new RegExp(
      String.raw`\b(?:FROM|JOIN|UPDATE|INTO|REFERENCES|TRUNCATE(?:\s+TABLE)?|ON(?:\s+TABLE)?|TABLE|VIEW)\s+(?:ONLY\s+)?${identifier}`,
      'gi',
    ),
    /\b(?:table|relation|qualified|qualify)\s*\((?:[^(),;]|\([^()]*\))*?,\s*["'](tf_[a-z0-9_]+)["']/g,
  ];
  const problems = new Set<string>();
  for (const [index, pattern] of patterns.entries()) {
    for (const match of text.matchAll(pattern)) {
      const name = match[1];
      const suffix = text.slice(match.index + match[0].length);
      if (
        defined.has(name) ||
        local.has(name) ||
        (index === 1 && routines.has(name)) ||
        /^[${]/.test(suffix) ||
        (/^"?\s*\(/.test(suffix) && /^\b(?:FROM|JOIN)\b/i.test(match[0])) ||
        (path === 'apps/api/test/behind-workspace.integration.ts' && name === 'tf_added_by_this_release')
      )
        continue;
      const offset = match.index + match[0].lastIndexOf(name);
      const line = text.slice(0, offset).split('\n').length;
      problems.add(`${path}:${line}: undefined SQL relation ${name}`);
    }
  }
  return [...problems];
}

export function checkSqlRelations(root = process.cwd()) {
  const sql = globSync(migrationGlobs, { cwd: root })
    .map(path => readFileSync(join(root, path), 'utf8'))
    .join('\n');
  const defined = definedRelations(sql);
  for (const path of globSync(
    ['packages/workspace-storage/src/migrations.ts', 'packages/workspace-storage/src/credit-account.ts'],
    { cwd: root },
  ))
    for (const name of definedRelations(readFileSync(join(root, path), 'utf8'))) defined.add(name);
  const routines = new Set(
    Array.from(
      sql.matchAll(new RegExp(String.raw`\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\s+${identifier}`, 'gi')),
      match => match[1],
    ),
  );
  return globSync(sourceGlobs, {
    cwd: root,
    exclude: ['**/node_modules/**', '**/dist/**', '**/target/**'],
  }).flatMap(path => relationProblems(path, readFileSync(join(root, path), 'utf8'), defined, routines));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problems = checkSqlRelations();
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('SQL relation references match workspace and platform migrations.');
  }
}
