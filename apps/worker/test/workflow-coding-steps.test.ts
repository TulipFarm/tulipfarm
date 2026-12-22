import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allowsGitHubSecretDestinations,
  canPushRepository,
  codingStepPrompt,
  completedCodingStepResult,
  ensureFork,
  ensureForkResult,
  failedCodingStepResult,
  formatGitHubForkFailure,
  formatGitHubPullRequestFailure,
  openPullRequest,
  openPullRequestResult,
  pullRequestBody,
  repositoryAccount,
  secretGitHubAccount,
} from '../src/workflow-coding-steps.ts';

const job = {
  agent: 'claude-code',
  repository: 'octo/app',
  branch: null,
  prompt: '\nFix the login bug\nDetails follow.',
  pullRequest: true,
  title: null,
};

function stubFetch(t, respond) {
  const calls = [];
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body, token: init.headers.authorization });
    const [status, body] = respond(String(url), init);
    return new Response(JSON.stringify(body), { status });
  };
  t.after(() => (globalThis.fetch = previous));
  return calls;
}

function accounts(list) {
  return {
    list: async () => ({
      accounts: list.map(([id, state, login, useForCoding = true]) => ({
        id,
        state,
        useForCoding,
        identity: login ? { login, id: `${id}-uid` } : null,
      })),
    }),
    memberAccessToken: async (_workspaceId, _membershipId, id) => {
      if (id === 'broken') throw new Error('revoked');
      return `token-${id}`;
    },
  };
}

const member = { membershipId: 'm', userId: 'u' };

test('a coding step uses the first active account that can push, skipping ones that only read', async t => {
  stubFetch(t, (_url, init) =>
    init.headers.authorization === 'Bearer token-reader'
      ? [200, { permissions: { push: false } }]
      : [200, { permissions: { push: true } }],
  );
  const list = accounts([
    ['paused', 'reconnect', 'old'],
    ['broken', 'active', 'gone'],
    ['reader', 'active', 'ada'],
    ['writer', 'active', 'grace'],
  ]);
  assert.deepEqual(await repositoryAccount(list, 'w', member, job), {
    token: 'token-writer',
    login: 'grace',
    id: 'writer-uid',
    canPush: true,
  });
});

test('a reader account is returned with canPush false so a pull request step can fork and open a cross-repo PR', async t => {
  stubFetch(t, () => [200, { permissions: { push: false } }]);
  const list = accounts([['reader', 'active', 'ada']]);
  assert.deepEqual(await repositoryAccount(list, 'w', member, job), {
    token: 'token-reader',
    login: 'ada',
    id: 'reader-uid',
    canPush: false,
  });
  assert.deepEqual(await repositoryAccount(list, 'w', member, { ...job, pullRequest: false }), {
    token: 'token-reader',
    login: 'ada',
    id: 'reader-uid',
    canPush: false,
  });
});

test('a step uses only logins on for coding, and a named login only when it is on for coding', async t => {
  stubFetch(t, () => [200, { permissions: { push: true } }]);
  const list = accounts([
    ['off', 'active', 'ada', false],
    ['first', 'active', 'grace'],
    ['second', 'active', 'linus'],
  ]);
  assert.equal((await repositoryAccount(list, 'w', member, job)).login, 'grace');
  assert.equal((await repositoryAccount(list, 'w', member, { ...job, githubAccount: 'Linus' })).login, 'linus');
  assert.equal((await repositoryAccount(list, 'w', member, { ...job, githubAccount: 'ada' })).login, 'grace');
  assert.equal(await repositoryAccount(accounts([['off', 'active', 'ada', false]]), 'w', member, job), null);
});

function openedPull(number, owner = 'octo') {
  return {
    id: 123,
    number,
    html_url: `https://github.com/octo/app/pull/${number}`,
    state: 'open',
    base: { ref: 'main', repo: { id: 42, full_name: 'octo/app' } },
    head: { ref: 'tulipfarm/claude-code-1', sha: 'a'.repeat(40), repo: { owner: { login: owner } } },
  };
}

test('new and recovered PRs carry a single verified target for subsequent wakes', async t => {
  const pull = openedPull(7);
  let candidates = [pull];
  let created = true;
  stubFetch(t, (_url, init) =>
    init.method === 'POST' ? (created ? [201, candidates[0]] : [422, { message: 'exists' }]) : [200, candidates],
  );
  const open = () => openPullRequestResult('t', job, pull.head.ref, 'main', 'body');
  const receipt = {
    ok: true,
    number: 7,
    url: pull.html_url,
    headSha: pull.head.sha,
    repositoryId: 42,
    pullRequestId: 123,
  };
  assert.deepEqual(await open(), receipt);
  created = false;
  assert.deepEqual(await open(), receipt);
  for (const result of [
    [pull, pull],
    [openedPull(7, 'other')],
    [{ ...pull, base: { ...pull.base, ref: 'release' } }],
    [{ ...pull, head: { ...pull.head, sha: 'missing' } }],
    [{ ...pull, state: 'closed' }],
    [{ ...pull, html_url: 'https://github.com/octo/other/pull/7' }],
  ]) {
    candidates = result;
    assert.equal((await open()).ok, false);
  }
});

test('a pull request is titled from the first non-empty prompt line, and a retry finds the one already open', async t => {
  let opened = false;
  const calls = stubFetch(t, (url, init) => {
    if (init.method === 'POST') return opened ? [422, { message: 'exists' }] : ((opened = true), [201, pull]);
    return [200, [pull]];
  });
  const pull = openedPull(7);
  const expected = { number: 7, url: pull.html_url };
  assert.deepEqual(await openPullRequest('t', job, 'tulipfarm/claude-code-1', 'main', 'body'), expected);
  assert.deepEqual(JSON.parse(calls[0].body), {
    title: 'Fix the login bug',
    head: 'tulipfarm/claude-code-1',
    base: 'main',
    body: 'body',
  });
  assert.deepEqual(await openPullRequest('t', job, 'tulipfarm/claude-code-1', 'main', 'body'), expected);
  assert.equal(
    calls.at(-1).url,
    'https://api.github.com/repos/octo/app/pulls?state=open&head=octo%3Atulipfarm%2Fclaude-code-1',
  );
});

test('cross-repo fork pull requests send forkOwner:branch as head and look up duplicates under forkOwner', async t => {
  let opened = false;
  const pull = openedPull(12, 'ada');
  const calls = stubFetch(t, (_url, init) => {
    if (init.method === 'POST') return opened ? [422, { message: 'exists' }] : ((opened = true), [201, pull]);
    return [200, [pull]];
  });
  assert.deepEqual(await openPullRequest('t', job, 'tulipfarm/claude-code-1', 'main', 'body', 'ada'), {
    number: 12,
    url: pull.html_url,
  });
  assert.deepEqual(JSON.parse(calls[0].body), {
    title: 'Fix the login bug',
    head: 'ada:tulipfarm/claude-code-1',
    base: 'main',
    body: 'body',
  });
  assert.deepEqual(await openPullRequest('t', job, 'tulipfarm/claude-code-1', 'main', 'body', 'ada'), {
    number: 12,
    url: pull.html_url,
  });
  assert.equal(
    calls.at(-1).url,
    'https://api.github.com/repos/octo/app/pulls?state=open&head=ada%3Atulipfarm%2Fclaude-code-1',
  );
});

test('ensureFork creates a fork, waits until its branches exist, and returns null when forking fails', async t => {
  let branchChecks = 0;
  const calls = stubFetch(t, (url, init) => {
    if (init.method === 'POST' && url.endsWith('/repos/octo/app/forks'))
      return [202, { id: 71, full_name: 'ada/app', owner: { login: 'ada' } }];
    if (url.endsWith('/repos/ada/app/branches?per_page=1')) {
      branchChecks += 1;
      return branchChecks === 1 ? [404, { message: 'Not Found' }] : [200, [{ name: 'main' }]];
    }
    return [403, { message: 'Forbidden' }];
  });
  assert.deepEqual(await ensureFork('t', 'octo/app', { pollMs: 0, maxAttempts: 3 }), {
    fullName: 'ada/app',
    owner: 'ada',
  });
  assert.equal(branchChecks, 2);
  assert.equal(calls[0].method, 'POST');
  assert.equal(await ensureFork('t', 'private/blocked', { pollMs: 0 }), null);
  assert.equal(await canPushRepository('t', 'private/blocked'), false);
});

test('coding step results preserve full >4000-char messages without truncation', () => {
  const opening = 'Investigated the failing workflow step and updated the handler.\n';
  const footer = '\nRESULT_JSON: {"outcome":"fixed","filesChanged":2}';
  const longMessage = `${opening}${'m'.repeat(5500)}${footer}`;
  const baseOutcome = {
    status: 'completed' as const,
    exitCode: 0,
    message: longMessage,
    files: ['src/a.ts', 'src/b.ts'],
    diff: '',
    diffTruncated: false,
    fullDiff: '',
    base: 'main',
    pushed: false,
  };

  const completed = completedCodingStepResult(job, baseOutcome, null, null);
  assert.equal(completed.kind, 'completed');
  assert.equal(completed.output.message, longMessage);
  const missing = completedCodingStepResult(job, baseOutcome, 'feature', null);
  assert.equal(missing.kind, 'failed');
  assert.equal(missing.error, 'pull-request-failed');

  const failed = failedCodingStepResult({ ...baseOutcome, status: 'failed', exitCode: 1 });
  assert.ok(failed && failed.kind === 'failed');
  assert.equal(failed.message, longMessage);
});

test('fork and pull request failure results include GitHub status, message, and githubSecret guidance on 403 integration errors', async t => {
  stubFetch(t, (_url, init) => {
    if (init.method === 'POST') return [403, { message: 'Resource not accessible by integration' }];
    return [404, { message: 'Not Found' }];
  });
  const fork = await ensureForkResult('ghu_token', 'upstream/list', { pollMs: 0 });
  assert.deepEqual(fork, { ok: false, status: 403, message: 'Resource not accessible by integration' });
  const forkMessage = formatGitHubForkFailure('upstream/list', fork);
  assert.match(forkMessage, /GitHub 403: Resource not accessible by integration/);
  assert.match(forkMessage, /githubSecret/);

  const pr = await openPullRequestResult('ghu_token', job, 'tulipfarm/claude-code-1', 'main', 'body', 'ada');
  assert.deepEqual(pr, { ok: false, status: 403, message: 'Resource not accessible by integration' });
  const prMessage = formatGitHubPullRequestFailure('octo/app', pr);
  assert.match(prMessage, /GitHub 403: Resource not accessible by integration/);
  assert.match(prMessage, /githubSecret/);

  assert.equal(
    formatGitHubForkFailure('upstream/list', { status: 404, message: 'Not Found' }),
    'Could not fork upstream/list (GitHub 404: Not Found).',
  );

  const patFork = formatGitHubForkFailure(
    'upstream/list',
    { status: 403, message: 'Resource not accessible by personal access token' },
    { usingSecret: true },
  );
  assert.match(patFork, /fine-grained tokens cannot fork third-party repos/);
  assert.match(patFork, /classic Personal Access Token \(ghp_\.\.\.\)/);
  assert.doesNotMatch(patFork, /GitHub App accounts/);

  const patPr = formatGitHubPullRequestFailure(
    'upstream/list',
    { status: 403, message: 'Resource not accessible by personal access token' },
    { usingSecret: true },
  );
  assert.match(patPr, /fine-grained tokens cannot open cross-repo PRs/);
  assert.doesNotMatch(patPr, /GitHub App accounts/);
});

test('allowsGitHubSecretDestinations requires host-level github.com and api.github.com entries', () => {
  assert.equal(
    allowsGitHubSecretDestinations([
      { kind: 'host', value: 'github.com' },
      { kind: 'host', value: 'api.github.com' },
    ]),
    true,
  );
  assert.equal(
    allowsGitHubSecretDestinations([
      { kind: 'endpoint', value: 'https://api.github.com/user' },
      { kind: 'endpoint', value: 'https://github.com/upstream/list.git' },
    ]),
    false,
  );
  assert.equal(allowsGitHubSecretDestinations([{ kind: 'host', value: 'api.github.com' }]), false);
});

test('secretGitHubAccount returns null when secrets are disabled or lookup fails', async () => {
  const disabled = {
    capabilities: () => ({ enabled: false }),
    privateHosts: () => false,
    internal: {
      authorized: async () => {
        throw new Error('should not be called');
      },
    },
  };
  assert.equal(
    await secretGitHubAccount(
      disabled as never,
      'w',
      { kind: 'human', userId: 'u', membershipId: 'm' },
      '00000000-0000-4000-8000-000000000001',
      'upstream/list',
    ),
    null,
  );
});

test('codingStepPrompt instructs the agent not to push or open a PR when pullRequest is enabled', () => {
  assert.equal(codingStepPrompt({ prompt: 'Inspect the repo.', pullRequest: false }), 'Inspect the repo.');
  const withPr = codingStepPrompt({ prompt: 'Add entry to README.md.', pullRequest: true });
  assert.ok(withPr.startsWith('Add entry to README.md.'));
  assert.match(withPr, /Do not run git push/);
  assert.match(withPr, /ready-to-publish pull request description/);
});

test('pullRequestBody uses only the trimmed final message without appending an internal workflow footer', () => {
  assert.equal(pullRequestBody('  Adds TulipFarm to README.md.  \n'), 'Adds TulipFarm to README.md.');
  assert.equal(pullRequestBody('   \n  '), 'Automated changes from a coding agent.');
});
