import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const jsExtension = /\.(?:[cm]?js|jsx)$/i;
const unitTestJs = /\.test\.(?:[cm]?js|jsx)$/i;
const browserTestJs = /\.(?:browser|chromium)\.(?:[cm]?js|jsx)$/i;

export interface NoNewJsResult {
  forbiddenUnitTests: string[];
  forbiddenBrowserTests: string[];
  unexpectedFiles: string[];
  staleAllowlistEntries: string[];
  allowlistOrderError: boolean;
}

export function isJsFile(path: string): boolean {
  return jsExtension.test(path);
}

export function isForbiddenUnitTestJs(path: string): boolean {
  return unitTestJs.test(path) && !path.includes('/integration/');
}

export function isForbiddenBrowserTestJs(path: string): boolean {
  return browserTestJs.test(path);
}

export function checkNoNewJs(files: readonly string[], allowlist: readonly string[]): NoNewJsResult {
  const jsFiles = files.filter(isJsFile).sort();
  const sortedUnique = [...new Set(allowlist)].sort();
  const allowlistOrderError =
    sortedUnique.length !== allowlist.length || allowlist.some((entry, index) => entry !== sortedUnique[index]);
  const allowed = new Set(allowlist);
  const present = new Set(jsFiles);

  const forbiddenUnitTests = jsFiles.filter(isForbiddenUnitTestJs);
  const allowlistUnitTests = allowlist.filter(isForbiddenUnitTestJs);
  const allForbiddenUnitTests = [...new Set([...forbiddenUnitTests, ...allowlistUnitTests])].sort();

  const forbiddenBrowserTests = jsFiles.filter(isForbiddenBrowserTestJs);
  const allowlistBrowserTests = allowlist.filter(isForbiddenBrowserTestJs);
  const allForbiddenBrowserTests = [...new Set([...forbiddenBrowserTests, ...allowlistBrowserTests])].sort();

  const unexpectedFiles = jsFiles.filter(
    file => !isForbiddenUnitTestJs(file) && !isForbiddenBrowserTestJs(file) && !allowed.has(file),
  );
  const staleAllowlistEntries = allowlist.filter(entry => !present.has(entry));

  return {
    forbiddenUnitTests: allForbiddenUnitTests,
    forbiddenBrowserTests: allForbiddenBrowserTests,
    unexpectedFiles,
    staleAllowlistEntries,
    allowlistOrderError,
  };
}

export function listRepositoryFiles(root: string): string[] {
  const output = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return output ? output.split('\0').filter(Boolean) : [];
}

export function formatErrors(result: NoNewJsResult): string[] {
  const errors: string[] = [];
  if (result.forbiddenUnitTests.length > 0) {
    errors.push(
      `Unit tests must be written in TypeScript (.test.ts), never .js/.mjs:\n${result.forbiddenUnitTests
        .map(file => `  - ${file}`)
        .join('\n')}`,
    );
  }
  if (result.forbiddenBrowserTests.length > 0) {
    errors.push(
      `Browser and Playwright tests must be written in TypeScript (.browser.ts/.chromium.ts), never .js/.mjs:\n${result.forbiddenBrowserTests
        .map(file => `  - ${file}`)
        .join('\n')}`,
    );
  }
  if (result.unexpectedFiles.length > 0) {
    errors.push(
      `New JavaScript (.js/.mjs/.cjs/.jsx) files are not allowed. Use TypeScript (.ts/.tsx) instead:\n${result.unexpectedFiles
        .map(file => `  - ${file}`)
        .join('\n')}`,
    );
  }
  if (result.staleAllowlistEntries.length > 0) {
    errors.push(
      `Remove migrated or deleted files from tooling/legacy-js-allowlist.json:\n${result.staleAllowlistEntries
        .map(file => `  - ${file}`)
        .join('\n')}`,
    );
  }
  if (result.allowlistOrderError) {
    errors.push('tooling/legacy-js-allowlist.json must be sorted and contain no duplicate entries.');
  }
  return errors;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const allowlistPath = join(root, 'tooling/legacy-js-allowlist.json');
  const allowlist = JSON.parse(readFileSync(allowlistPath, 'utf8')) as string[];
  const result = checkNoNewJs(listRepositoryFiles(root), allowlist);
  const errors = formatErrors(result);
  if (errors.length > 0) {
    console.error(errors.join('\n\n'));
    process.exit(1);
  }
}
