import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { checkToolErrorBoundaries, toolErrorBoundaryProblems } from './tool-error-boundary-lint.ts';

const path = 'packages/conversations/src/new-boundary.ts';

test('tool boundaries reject opaque faults, raw diagnostics and unclassified catch results', () => {
  for (const source of [
    `export const execute = () => ({ error: 'storage-fault' });`,
    `function execute() { try { run(); } catch (error) { return error.message; } }`,
    `function execute() { try { run(); } catch (cause) { return { error: cause['message'] }; } }`,
    `function execute() { try { run(); } catch (error) { return { result: { error: String(error) } }; } }`,
    `function execute() { try { run(); } catch (error) { return { error: 'tool-failed' }; } }`,
    `function execute() { try { run(); } catch (error) { return 'tool-failed'; } }`,
    `function execute() { try { run(); } catch (error) { const result = { error: error.message }; return result; } }`,
    `function execute() { try { run(); } catch (error) { return { error: error instanceof Error ? error.message : 'failed' }; } }`,
    `function execute() { try { run(); } catch (error) { return { instruction: 'Retry', message: error.message }; } }`,
    `const serialize = (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) });`,
    `function execute() { try { run(); } catch (error) { return { error: 'Failed: ' + error.message }; } }`,
    `function execute() { try { run(); } catch (error) { return { error: (error as Error).message }; } }`,
    `function execute() { try { run(); } catch (error) { return { error: (error!).message }; } }`,
    'function execute() { try { run(); } catch (error) { return { error: `Failed: ${error}` }; } }',
    `function execute() { try { run(); } catch (error) { const { message: detail } = error as Error; return { error: detail }; } }`,
    `function execute() { try { run(); } catch (error) { return { error: JSON.stringify(error) }; } }`,
    `const execute = () => run().catch(e => ({ error: 'Failed: ' + e.message }));`,
    `function execute() { let result; try { run(); } catch (error) { result = { error: error.message }; } return result; }`,
    `function execute() { try { run(); } catch (error) { const cause = error; return { error: cause.message }; } }`,
    `function execute() { try { run(); } catch (error) { return { error: error.toString() }; } }`,
  ]) {
    assert.ok(toolErrorBoundaryProblems(path, source).length, source);
  }
});

test('classified failures, typed domain guidance, rethrows and internal diagnostics remain valid', () => {
  for (const source of [
    `function execute() { try { run(); } catch (error) { return repairableToolFailure(error); } }`,
    `function execute() { try { run(); } catch (error) { return { result: toolFailure('Retryable', 'tool-unavailable') }; } }`,
    `function execute() { try { run(); } catch (error) { throw error; } }`,
    `function execute() { try { run(); } catch (error) { log(error.message); return toolFailure('Conflict', 'changed'); } }`,
    `function execute() { try { run(); } catch (error) { if (!(error instanceof TableValidationError)) throw error; return { error: 'invalid-values', message: error.message, instruction: 'Read the schema.' }; } }`,
    `function execute(error: unknown) { if (error instanceof TableValidationError) return { error: 'invalid-values', message: error.message, instruction: 'Read the schema.' }; }`,
    `const diagnostic = 'storage-fault in a log is not an error code';`,
    `function convert(value: unknown) { return String(value); }`,
  ]) {
    assert.deepEqual(toolErrorBoundaryProblems(path, source), [], source);
  }
});

test('source discovery covers both packages, nested paths and every TypeScript extension', t => {
  const root = mkdtempSync(join(tmpdir(), 'tool-error-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const expected: string[] = [];
  for (const workspace of ['agents', 'conversations']) {
    for (const extension of ['ts', 'tsx', 'mts', 'cts']) {
      const path = `packages/${workspace}/src/nested/boundary.${extension}`;
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), `export const execute = () => ({ error: 'storage-fault' });`);
      expected.push(path);
    }
    for (const directory of ['test', 'dist', 'src/node_modules/fixture']) {
      const path = join(root, `packages/${workspace}/${directory}/ignored.ts`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `export const error = 'storage-fault';`);
    }
  }
  assert.deepEqual(
    checkToolErrorBoundaries(root).map(problem => problem.split(':')[0]),
    expected.sort(),
  );
});

test('invalid syntax fails closed and diagnostics include the source line', () => {
  assert.match(toolErrorBoundaryProblems(path, 'function broken(')[0], /tool-error-boundary/);
  assert.match(
    toolErrorBoundaryProblems(path, `\nexport const execute = () => ({ error: 'storage-fault' });`)[0],
    /new-boundary\.ts:2:/,
  );
});
