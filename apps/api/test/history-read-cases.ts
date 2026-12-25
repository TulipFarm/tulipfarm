import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { githubInvestigationPermissions } from '@tulipfarm/access/github-investigation';
import { githubReadSchema } from '@tulipfarm/access/github-read';
import { githubReadMatrix } from '../../../packages/github/src/read-matrix.ts';

type Fields = Record<string, unknown>;
type Outcome = 'visible' | 'hidden' | 503;
type ReadCase = { name: string; sources: object[]; expected: Outcome; fastify?: Outcome; maxCalls?: number };
type Side = { outcome: Outcome | number; ms: number; providerCalls: number };
type Reply = { status: number; body?: unknown; text?: string; location?: string };

const covered = [
  'repository.read',
  'repository.list',
  'repository.search',
  'file.search',
  'file.read',
  'file.content',
  'branch.list',
  'pull.search',
  'pull.read',
  'pull.files',
  'pull.threads',
  'pull.shipping',
  'pull.thread-comments',
  'pull.reviews',
  'pull.comments',
  'pull.commits',
  'pull.checks',
  'pull.status',
  'issue.search',
  'issue.read',
  'issue.comments',
  'release.asset',
  'actions.run',
  'actions.artifact',
  'project.list',
  'project.read',
  'project.fields',
  'project.items',
  'discussion.read',
  'discussion.comments',
  'discussion.replies',
  'discussion.search',
];
const page = { page: 1, perPage: 10 };
const project = { owner: 'fixture', ownerType: 'organization', number: 1, itemId: 'PVTI_1', perPage: 10 };
const operations = (repo: { owner: string; repo: string }): Fields[] =>
  [
    { kind: 'file.list', ...repo, path: '', ...page },
    { kind: 'file.list', ...repo, path: 'src/a b', ref: 'feature/one', ...page },
    { kind: 'branch.read', ...repo, branch: 'feature/one' },
    { kind: 'pull.list', ...repo, state: 'open', ...page },
    { kind: 'pull.diff', ...repo, number: 2 },
    { kind: 'pull.review-comments', ...repo, number: 2, ...page },
    { kind: 'commit.checks', ...repo, ref: 'feature/one', ...page },
    { kind: 'commit.status', ...repo, ref: 'main', ...page },
    { kind: 'release.list', ...repo, ...page },
    { kind: 'release.read', ...repo, id: 4 },
    { kind: 'release.assets', ...repo, id: 4, ...page },
    { kind: 'actions.runs', ...repo, ...page },
    { kind: 'actions.workflows', ...repo, ...page },
    { kind: 'actions.workflow', ...repo, id: 5 },
    { kind: 'actions.jobs', ...repo, id: 13, ...page },
    { kind: 'actions.artifacts', ...repo, ...page },
    { kind: 'actions.logs', ...repo, id: 6 },
    { kind: 'actions.logs', ...repo, id: 6, tail: true },
    { kind: 'discussion.list', ...repo, perPage: 10 },
    { kind: 'discussion.categories', ...repo, perPage: 10 },
    { kind: 'project.item', ...project },
    { kind: 'project.item-field', ...project, fieldName: 'Status' },
  ].map(operation => githubReadSchema.parse(operation));

const encoded = {
  'file.list': ['/contents/', '/contents/src/a%20b?ref=feature%2Fone'],
  'branch.read': ['/branches/feature%2Fone'],
  'pull.list': ['/pulls?per_page=10&page=1&state=open'],
  'pull.diff': ['/pulls/2'],
  'pull.review-comments': ['/pulls/2/comments?per_page=10&page=1'],
  'commit.checks': ['/commits/feature%2Fone/check-runs?per_page=10&page=1'],
  'commit.status': ['/commits/main/status?per_page=10&page=1'],
  'release.list': ['/releases?per_page=10&page=1'],
  'release.read': ['/releases/4'],
  'release.assets': ['/releases/4/assets?per_page=10&page=1'],
  'actions.runs': ['/actions/runs?per_page=10&page=1'],
  'actions.workflows': ['/actions/workflows?per_page=10&page=1'],
  'actions.workflow': ['/actions/workflows/5'],
  'actions.jobs': ['/actions/runs/13/jobs?per_page=10&page=1'],
  'actions.artifacts': ['/actions/artifacts?per_page=10&page=1'],
  'actions.logs': ['/actions/jobs/6/logs'],
};
const routes = new Set(Object.values(encoded).flat());

export const logsOrigin = 'https://results.actions.githubusercontent.com';

export function readCasesProvider() {
  const state = { active: false, repo: 'reads/all' };
  const batch = async (variables: Fields): Promise<Reply> => {
    await sleep(300);
    const names = Object.keys(variables).filter(key => key.startsWith('owner'));
    const owners = new Set(names.map(key => variables[key]));
    if (owners.has('bulk-refused')) return { status: 429, body: {} };
    if (owners.has('bulk-rest')) return { status: 502, body: {} };
    if (owners.has('bulk-limited')) return { status: 200, body: { errors: [{ type: 'RATE_LIMITED' }] } };
    const data: Fields = {};
    const errors: Fields[] = [];
    for (const key of names) {
      const index = key.slice(5);
      const repo = String(variables[`repo${index}`]);
      const value = variables[`value${index}`];
      if (repo.startsWith('gone')) {
        data[`target${index}`] = null;
        errors.push({ type: 'NOT_FOUND', path: [`target${index}`] });
        continue;
      }
      const nameWithOwner = `${String(variables[key])}/${repo.startsWith('moved') ? 'elsewhere' : repo}`;
      data[`target${index}`] = {
        nameWithOwner,
        ...(value === undefined
          ? {}
          : {
              item:
                typeof value === 'number'
                  ? { __typename: 'Issue', number: value, repository: { nameWithOwner } }
                  : { __typename: 'Blob' },
            }),
      };
    }
    return { status: 200, body: { data, ...(errors.length ? { errors } : {}) } };
  };
  return {
    state,
    async answer(path: string, graphql?: { query: string; variables: Fields }): Promise<Reply | undefined> {
      if (!state.active) return;
      if (graphql) {
        const { query, variables } = graphql;
        if (/target0\s*:/.test(query)) return batch(variables);
        if (!/discussions\(|discussionCategories\(/.test(query)) return;
        if (variables.repo === 'gone')
          return { status: 200, body: { data: { target: null }, errors: [{ type: 'NOT_FOUND' }] } };
        const result = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
        return { status: 200, body: { data: { target: { result } } } };
      }
      const bulk = /^\/repos\/(bulk[a-z-]*)\/([a-z]+\d*)(\/issues\/(\d+))?$/.exec(path);
      if (bulk) {
        await sleep(300);
        const [, owner, repo, , number] = bulk;
        if (owner === 'bulk-refused') return { status: 429, body: {} };
        if (repo!.startsWith('gone')) return { status: 404, body: {} };
        if (repo!.startsWith('moved')) return { status: 301, location: 'https://api.github.com/repositories/1' };
        if (repo!.startsWith('deleted')) return { status: 410, body: {} };
        if (repo!.startsWith('invalid')) return { status: 422, body: {} };
        return {
          status: 200,
          body: number ? { number: Number(number), title: 'Bulk' } : { full_name: `${owner}/${repo}`, id: 1 },
        };
      }
      const prefix = `/repos/${state.repo}`;
      if (!path.startsWith(prefix)) return path.startsWith('/repos/reads/gone') ? { status: 404, body: {} } : undefined;
      const route = path.slice(prefix.length);
      if (!routes.has(route)) return;
      if (route.endsWith('/logs')) return { status: 302, location: `${logsOrigin}/log` };
      if (route === '/pulls/2') return { status: 200, text: 'diff --git a/a b/a' };
      return { status: 200, body: route.startsWith('/contents/') ? [] : {} };
    },
  };
}

const transcript: object[] = [];

export async function runReadCases(
  name: string,
  cases: ReadCase[],
  context: {
    setSources: (sources: unknown[]) => Promise<void>;
    rust: () => Promise<Response>;
    fastify: () => Promise<Response>;
    providerCalls: string[];
  },
) {
  const side = async (load: () => Promise<Response>): Promise<Side> => {
    const calls = context.providerCalls.length;
    const started = performance.now();
    const response = await load();
    const text = await response.text();
    return {
      outcome: response.status === 200 ? (text.includes('Answer') ? 'visible' : 'hidden') : response.status,
      ms: Math.round(performance.now() - started),
      providerCalls: context.providerCalls.length - calls,
    };
  };
  const failures: string[] = [];
  for (const item of cases) {
    await context.setSources(item.sources);
    const rust = await side(context.rust);
    await context.setSources(item.sources);
    const fastify = await side(context.fastify);
    const ok =
      rust.outcome === item.expected &&
      fastify.outcome === (item.fastify ?? item.expected) &&
      rust.providerCalls <= (item.maxCalls ?? Infinity);
    const row = { suite: name, case: item.name, expected: item.expected, ok, rust, fastify };
    transcript.push(row);
    if (!ok) failures.push(JSON.stringify(row));
  }
  if (process.env.HISTORY_READ_TRANSCRIPT)
    await writeFile(process.env.HISTORY_READ_TRANSCRIPT, `${transcript.map(row => JSON.stringify(row)).join('\n')}\n`);
  return failures;
}

export function personalReadCases(source: (proof: object) => object, projectIdentity: object): ReadCase[] {
  assert.deepEqual(
    [...new Set([...covered, ...operations({ owner: 'reads', repo: 'all' }).map(({ kind }) => String(kind))])].sort(),
    Object.keys(githubReadMatrix).sort(),
    'every GitHub read kind needs a history case',
  );
  const list = { kind: 'repository.list', ...page, perPage: 30 };
  const search = { kind: 'issue.search', query: 'test', ...page, perPage: 30 };
  const repos = (owner: string, count: number) =>
    Array.from({ length: count }, (_, index) => ({ kind: 'repository.read', owner, repo: `repo${index}` }));
  const issues = (owner: string, count: number, offset = 0) =>
    Array.from({ length: count }, (_, index) => ({
      kind: 'issue.read',
      owner,
      repo: `repo${index + offset}`,
      number: index + 1001,
    }));
  const wide = (targets: Fields[], operation: Fields = list) => source({ operation, accessTargets: targets });
  const proof = (operation: Fields) => {
    const graphql = /^(project|discussion)\./.test(String(operation.kind));
    return source({
      operation,
      transport: graphql ? 'graphql' : 'rest',
      ...(String(operation.kind).startsWith('project.') ? { projectIdentity } : {}),
    });
  };
  const label = (operation: Fields) => {
    const { kind, owner: _owner, repo: _repo, ...rest } = operation;
    return `${String(kind)} ${JSON.stringify(rest)}`;
  };
  return [
    { name: '30 repositories from one list', sources: [wide(repos('bulk', 30))], expected: 'visible', maxCalls: 1 },
    {
      name: '30 repositories, then three more reads',
      sources: [wide(repos('bulk', 30)), ...issues('bulk', 3, 40).map(operation => source({ operation }))],
      expected: 'visible',
    },
    {
      name: 'two lists of 30 different targets',
      sources: [wide(repos('bulk', 30)), wide(issues('bulk', 30), search)],
      expected: 'visible',
    },
    { name: '30 repositories, batch query fails', sources: [wide(repos('bulk-rest', 30))], expected: 'visible' },
    {
      name: '30 repositories, batch query is rate limited',
      sources: [wide(repos('bulk-limited', 30))],
      expected: 'visible',
    },
    { name: '30 repositories, GitHub refuses every call', sources: [wide(repos('bulk-refused', 30))], expected: 503 },
    {
      name: '40 separate reads',
      sources: issues('bulk', 40).map(operation => source({ operation })),
      expected: 'visible',
      fastify: 503,
    },
    {
      name: '65 separate reads',
      sources: issues('bulk', 65).map(operation => source({ operation })),
      expected: 503,
    },
    {
      name: '30 repositories, one no longer readable',
      sources: [wide([...repos('bulk', 29), { kind: 'repository.read', owner: 'bulk', repo: 'gone' }])],
      expected: 'hidden',
    },
    {
      name: '30 repositories, one renamed',
      sources: [wide([...repos('bulk', 29), { kind: 'repository.read', owner: 'bulk', repo: 'moved' }])],
      expected: 'hidden',
      fastify: 503,
    },
    {
      name: 'an issue in a renamed repository',
      sources: [source({ operation: { kind: 'issue.read', owner: 'bulk', repo: 'moved', number: 1 } })],
      expected: 'hidden',
      fastify: 503,
    },
    {
      name: 'a deleted issue',
      sources: [source({ operation: { kind: 'issue.read', owner: 'bulk', repo: 'deleted', number: 1 } })],
      expected: 'hidden',
      fastify: 503,
    },
    {
      name: 'a read GitHub calls invalid',
      sources: [source({ operation: { kind: 'issue.read', owner: 'bulk', repo: 'invalid', number: 1 } })],
      expected: 'hidden',
    },
    ...operations({ owner: 'reads', repo: 'all' }).map(operation => ({
      name: label(operation),
      sources: [proof(operation)],
      expected: 'visible' as const,
    })),
    ...operations({ owner: 'reads', repo: 'gone' })
      .filter(({ kind }) => !String(kind).startsWith('project.'))
      .map(operation => ({
        name: `${label(operation)} without access`,
        sources: [proof(operation)],
        expected: 'hidden' as const,
      })),
    ...operations({ owner: 'reads', repo: 'all' })
      .filter(({ kind }) => String(kind).startsWith('project.'))
      .map(operation => ({
        name: `${label(operation)} without access`,
        sources: [
          source({ operation, transport: 'graphql', projectIdentity: { ...projectIdentity, projectId: 'P2' } }),
        ],
        expected: 'hidden' as const,
      })),
  ];
}

export function teamReadCases(teamSource: (operation: object) => object): ReadCase[] {
  return operations({ owner: 'fixture', repo: 'history' })
    .filter(({ kind }) => !String(kind).startsWith('project.'))
    .map(operation => ({
      name: `${String(operation.kind)} from a team source`,
      sources: [
        {
          ...teamSource(operation),
          requiredPermissions: githubInvestigationPermissions(githubReadSchema.parse(operation)),
        },
      ],
      expected: 'visible' as const,
    }));
}
