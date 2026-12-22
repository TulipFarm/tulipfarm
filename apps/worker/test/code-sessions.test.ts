import assert from 'node:assert/strict';
import test from 'node:test';
import { approvedSessionHead, mergeSessionPull, readSessionPullHead } from '../src/code-sessions.ts';

const sha = 'a'.repeat(40);
const mergedSha = 'b'.repeat(40);
const session = {
  repository: 'octo/app',
  pullRequestNumber: 7,
  sessionBranch: 'feature/test',
  baseBranch: 'main',
  title: 'Fix',
};
const repo = { full_name: session.repository };
const pull = {
  number: 7,
  head: { sha, ref: session.sessionBranch, repo },
  base: { ref: 'main', repo },
  merged: false,
  state: 'open',
};
const closed = { ...pull, merged: true, state: 'closed', merge_commit_sha: mergedSha };

test('only the persisted merge decision for the exact request and head authorizes a write', () => {
  const approval = { requestId: 'request', decisionDigest: 'digest', headSha: sha };
  const request = {
    id: approval.requestId,
    decisionDigest: approval.decisionDigest,
    answeredAt: '2026-01-01T00:00:00Z',
    payload: { kind: 'merge-approval', pullRequestNumber: 7, headSha: sha },
    answer: { kind: 'merge-approval', decision: 'merge' },
  };
  assert.equal(approvedSessionHead(approval, request, 7), sha);
  for (const changed of [
    { id: 'other' },
    { decisionDigest: 'other' },
    { answeredAt: null },
    { answer: { ...request.answer, decision: 'stop' } },
    { payload: { ...request.payload, headSha: mergedSha } },
    { payload: { ...request.payload, headSha: undefined } },
    { payload: { ...request.payload, pullRequestNumber: 8 } },
  ]) {
    assert.equal(approvedSessionHead(approval, { ...request, ...changed }, 7), null);
  }
});

test('approval captures only the open session pull head', async t => {
  let data = pull;
  t.mock.method(globalThis, 'fetch', async () => Response.json(data));
  assert.equal(await readSessionPullHead('test', session), sha);
  for (data of [closed, { ...pull, head: { ...pull.head, repo: { full_name: 'fork/app' } } }, { ...pull, number: 8 }]) {
    assert.equal(await readSessionPullHead('test', session), null);
  }
});

test('only a positive receipt and matching merged readback permit success and cleanup', async t => {
  const methods: string[] = [];
  const success = () => Response.json({ merged: true, sha: mergedSha });
  let receipt: Response | null = null;
  let readback: Response | null = null;
  let body: unknown;
  let cleanup: unknown;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    methods.push(init.method!);
    if (init.method === 'PUT') {
      body = JSON.parse(String(init.body));
      if (receipt) return receipt;
    } else if (init.method === 'GET') {
      if (readback) return readback;
    } else {
      cleanup = url;
      return new Response(null, { status: 204 });
    }
    throw new Error('Connection lost');
  });
  const merge = () => mergeSessionPull('test', session, sha, 'squash');
  for (receipt of [
    null,
    Response.json({ merged: false, sha: mergedSha }),
    new Response(null, { status: 204 }),
    Response.json({ merged: true }),
    Response.json({ merged: true, sha: 'short' }),
    new Response('bad'),
    Response.json({ merged: true, sha: mergedSha }, { status: 202 }),
  ]) {
    methods.length = 0;
    assert.equal((await merge()).status, 'blocked');
    assert.deepEqual(methods, ['PUT']);
  }
  receipt = Response.json({ message: 'changed' }, { status: 409 });
  assert.equal((await merge()).status, 'conflict');
  for (readback of [
    null,
    Response.json(pull),
    Response.json({ ...closed, head: { ...pull.head, sha: mergedSha } }),
    Response.json({ ...closed, merge_commit_sha: sha }),
    Response.json({ ...closed, base: { ...pull.base, ref: 'other' } }),
    Response.json({ ...closed, number: 8 }),
    Response.json(closed, { status: 202 }),
  ]) {
    methods.length = 0;
    receipt = success();
    assert.equal((await merge()).status, 'blocked');
    assert.deepEqual(methods, ['PUT', 'GET']);
  }
  methods.length = 0;
  receipt = success();
  readback = Response.json(closed);
  const result = await merge();
  assert.equal(result.status, 'merged');
  assert.ok(result.message.includes(mergedSha));
  assert.deepEqual(methods, ['PUT', 'GET', 'DELETE']);
  assert.equal((body as { sha: string }).sha, sha);
  assert.equal(cleanup, 'https://api.github.com/repos/octo/app/git/refs/heads/feature/test');
});
