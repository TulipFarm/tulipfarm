import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const ratchetPath = path.join(repoRoot, 'tooling/comment-ratchet.json');

export const directivePattern =
  /^\s*(oxlint-disable|oxlint-enable|eslint-disable|eslint-enable|@ts-expect-error|@ts-ignore|@ts-nocheck|@ts-check|@vite-ignore|oxfmt-ignore|prettier-ignore|c8 ignore|v8 ignore|istanbul ignore|\/ <reference)/;

function loadRatchet(customPath?: string): Record<string, number> {
  const target = customPath ?? ratchetPath;
  try {
    const raw = JSON.parse(readFileSync(target, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch {
    return {};
  }
  return {};
}

function relativeFilename(filename: string, root: string): string {
  const normalized = path.isAbsolute(filename) ? path.relative(root, filename) : filename;
  return normalized.split(path.sep).join('/');
}

export const noComments = {
  meta: {
    type: 'problem',
    schema: [
      {
        type: 'object',
        properties: {
          ratchetFile: { type: 'string' },
          rootDir: { type: 'string' },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context: any) {
    const options = context.options?.[0] ?? {};
    const root = options.rootDir ? path.resolve(options.rootDir) : repoRoot;
    const ratchet = loadRatchet(options.ratchetFile);

    return {
      Program(node: any) {
        const sourceCode = context.sourceCode ?? context.getSourceCode?.();
        if (!sourceCode || typeof sourceCode.getAllComments !== 'function') return;

        const relPath = relativeFilename(context.filename ?? '', root);
        const allowed = Number.isInteger(ratchet[relPath]) ? ratchet[relPath] : 0;
        const comments = sourceCode
          .getAllComments()
          .filter((comment: any) => comment.type !== 'Shebang' && !directivePattern.test(comment.value));

        if (comments.length > allowed) {
          const excess = allowed === 0 ? comments : comments.slice(allowed);
          for (const comment of excess) {
            const budgetNote = allowed > 0 ? ` (ratchet budget: ${allowed}, found: ${comments.length})` : '';
            context.report({
              loc: comment.loc,
              message: `Code comments are banned${budgetNote}. Delete tautological or stale comments, fix workarounds instead of excusing them, and record non-obvious decisions in docs/adr/.`,
            });
          }
          return;
        }

        if (allowed > 0 && comments.length < allowed) {
          context.report({
            node,
            message: `Comment ratchet for ${relPath} allows ${allowed}, but only ${comments.length} remain. Lower or remove its entry in tooling/comment-ratchet.json.`,
          });
        }
      },
    };
  },
};
