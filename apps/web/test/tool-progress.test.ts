import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isHiddenTool, progressLabel, toolProblem } from '../src/features/chat/tool-progress.ts';

type Tool = Parameters<typeof toolProblem>[0];
const tool = (fields: Partial<Tool>) =>
  ({ id: crypto.randomUUID(), tool: 'tables.list', status: 'completed', ...fields }) as Tool;

test('skill preparation is hidden while skill actions and discovery are not', () => {
  for (const name of [
    'skills.list',
    'skills.read',
    'skills.workspace',
    'skills.workspace.read',
    'skills.load',
    'skills.files.read',
    'skills.import.status',
  ])
    assert.equal(isHiddenTool(tool({ tool: name })), true, name);
  for (const name of ['tables.definitions', 'workflows.list', 'skills.execute', 'skills.draft', 'skills.import'])
    assert.equal(isHiddenTool(tool({ tool: name })), false, name);
});

test('web searches and page reads keep distinct labels despite stored presentation', () => {
  const presentation = { label: 'Searching the web', brand: null };
  const web = { status: 'failed' as const, urls: [], failedUrls: [], widened: false };
  assert.equal(progressLabel(tool({ tool: 'web.search', presentation })), 'Searching the web');
  assert.equal(progressLabel(tool({ tool: 'web.fetch', presentation })), 'Reading a web page');
  assert.equal(toolProblem(tool({ tool: 'web.search', status: 'failed', presentation }))?.label, 'Web search failed');
  assert.equal(toolProblem(tool({ tool: 'web.fetch', web, presentation }))?.label, 'Page read failed');
  assert.equal(toolProblem(tool({ tool: 'web.fetch', web, activityStatus: 'cancelled' })), null);
});

test('knowledge failures explain recovery and empty results are not failures', () => {
  const sample = (status: NonNullable<Tool['knowledge']>['status'], fields: Partial<Tool> = {}) =>
    toolProblem(tool({ tool: 'knowledge.retrieve', knowledge: { action: 'search', status, branches: [] }, ...fields }));
  assert.ok(sample('failed')?.detail);
  assert.equal(sample('unavailable')?.label, 'Knowledge source unavailable');
  for (const status of ['success', 'partial', 'empty', 'waiting'] as const) assert.equal(sample(status), null, status);
  assert.equal(sample('failed', { activityStatus: 'cancelled' }), null);
});

test('a failed step says what to check, and only table steps mention rows', () => {
  assert.equal(
    toolProblem(tool({ tool: 'members.find', status: 'failed' }))?.detail,
    'Couldn’t look up people and teams. Nothing changed. See them on the Members and Teams pages, or ask again.',
  );
  assert.match(toolProblem(tool({ tool: 'rows.update', status: 'failed' }))!.detail, /rows/);
  assert.equal(
    toolProblem(tool({ tool: 'agents.draft', status: 'failed' }))?.detail,
    'Failed or interrupted. Check whether anything changed before you ask again.',
  );
});

test('a denied step names the table permission it needs and where to ask for it', () => {
  assert.match(
    toolProblem(tool({ tool: 'tables.propose', status: 'blocked' }))!.detail,
    /needs a table permission you don’t have, such as Create tables .* Members & teams/,
  );
  assert.match(toolProblem(tool({ tool: 'rows.update', status: 'blocked' }))!.detail, /needs Update rows on the table/);
});

test('a workspace admin is never told to ask a workspace admin for access', () => {
  for (const name of ['tables.import.attachments', 'tables.propose', 'rows.update', 'agents.propose']) {
    const detail = toolProblem(tool({ tool: name, status: 'blocked' }), { admin: true })!.detail;
    assert.match(detail, /^This step was refused/);
    assert.doesNotMatch(detail, /ask a workspace admin/i);
    assert.match(detail, /Start a new chat and ask again\./);
  }
  assert.match(
    toolProblem(tool({ tool: 'rows.update', status: 'blocked' }), { admin: true })!.detail,
    /already includes full access to tables/,
  );
});

test('a completed step is a problem only when workflows blocked it', () => {
  const activityDetail = 'Not archived: an active workflow uses this table.';
  const blockingWorkflows = [{ id: '7f0c7a52-2f4b-4c39-9d1e-6a1f6b0c2d3e', name: 'QA retest 6 flow' }];
  assert.equal(toolProblem(tool({ tool: 'tables.propose', activityDetail: 'Corrected and resubmitted.' })), null);
  const problem = toolProblem(tool({ tool: 'tables.propose', activityDetail, blockingWorkflows }));
  assert.equal(problem?.detail, activityDetail);
  assert.deepEqual(problem?.blockingWorkflows, blockingWorkflows);
});
