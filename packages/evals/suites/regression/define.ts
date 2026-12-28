import { chatPaths } from '../paths.ts';
import { cleanReply } from './rules.ts';

export const regressionPaths = [...chatPaths, 'packages/conversations/src/compaction.ts'];

export function define(id, source, message, options = {}) {
  const {
    rules = [],
    context = {},
    prior = [],
    pins = [],
    overrides = [],
    judge = [],
    status,
    shared = false,
    clean = true,
  } = options;
  return {
    id,
    name: id.replaceAll('-', ' '),
    message,
    priorTurns: prior.map((text, index) => ({ role: index % 2 ? 'assistant' : 'user', text })),
    pinnedReads: pins,
    effectOverrides: overrides,
    checks: [
      ...(status ? [{ kind: 'status', status }] : []),
      ...[judge].flat().map(rubric => ({ kind: 'judge', rubric })),
      ...(status || [judge].flat().length ? [] : [{ kind: 'text-excludes', text: '<system-reminder' }]),
    ],
    source,
    shared,
    context,
    rules: clean ? [cleanReply, ...rules] : rules,
  };
}

export function toEvalCase({ source: _source, shared: _shared, context: _context, rules: _rules, ...evalCase }) {
  return evalCase;
}

export const page = (url, title, text) => ({
  kind: 'public-web',
  status: 'success',
  sources: [{ url, title, description: '', publishedAt: null }],
  pages: [{ status: 'read', url, title, description: '', publishedAt: null, text }],
  window: 'any',
  widened: false,
  retrievedAt: '2026-12-26T09:00:00.000Z',
  untrusted: true,
});
