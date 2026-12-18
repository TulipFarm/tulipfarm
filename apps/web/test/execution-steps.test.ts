import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  executionPhaseFromCard,
  executionPhaseFromRun,
  groupExecutionSteps,
  resolveExecutionStages,
  type ActivityItem,
} from '../src/features/tasks/execution-steps-logic.ts';

function step(id: string, label: string, status: ActivityItem['status'], tool = 'github.read'): ActivityItem {
  return {
    id,
    tool,
    status,
    presentation: { label, brand: 'github' },
  } as ActivityItem;
}

test('groupExecutionSteps merges consecutive completed steps with the same tool and label', () => {
  const groups = groupExecutionSteps([
    step('1', 'Checking GitHub account', 'completed', 'github.account'),
    step('2', 'Reading GitHub information', 'completed', 'github.read'),
    step('3', 'Reading GitHub information', 'completed', 'github.read'),
    step('4', 'Reading GitHub information', 'completed', 'github.read'),
    step('5', 'Run coding agent', 'waiting', 'code.run'),
  ]);

  assert.equal(groups.length, 3);
  assert.equal(groups[0]?.items.length, 1);
  assert.equal(groups[1]?.label, 'Reading GitHub information');
  assert.equal(groups[1]?.items.length, 3);
  assert.equal(groups[2]?.status, 'waiting');
  assert.equal(groups[2]?.label, 'Run coding agent');
});

test('groupExecutionSteps never merges non-completed steps into a completed group', () => {
  const groups = groupExecutionSteps([
    step('1', 'Reading GitHub information', 'completed', 'github.read'),
    step('2', 'Reading GitHub information', 'running', 'github.read'),
  ]);

  assert.equal(groups.length, 2);
  assert.equal(groups[0]?.status, 'completed');
  assert.equal(groups[1]?.status, 'running');
});

test('execution phase mapping prefers live run status and maps stages accurately', () => {
  assert.equal(executionPhaseFromRun('pending'), 'working');
  assert.equal(executionPhaseFromRun('waiting-approval'), 'waiting-approval');
  assert.equal(executionPhaseFromCard('waiting', 'waiting-clarification'), 'waiting-clarification');
  assert.equal(executionPhaseFromCard('waiting', undefined), 'waiting');
  assert.equal(executionPhaseFromCard('done', undefined), 'completed');
  assert.equal(executionPhaseFromCard(null, undefined), 'not-started');

  const waitingStages = resolveExecutionStages('waiting-approval', true);
  assert.equal(waitingStages[2]?.label, '3. Approval');
  assert.equal(waitingStages[2]?.state, 'waiting');
  assert.equal(waitingStages[3]?.state, 'upcoming');

  const neutralWaitingStages = resolveExecutionStages('waiting', true);
  assert.equal(neutralWaitingStages[2]?.label, '3. Waiting');
  assert.equal(neutralWaitingStages[2]?.state, 'waiting');
});
