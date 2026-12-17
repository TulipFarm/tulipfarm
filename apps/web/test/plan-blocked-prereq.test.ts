import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockedPrerequisiteChecks } from '../src/features/chat/plan-prerequisites.ts';

test('blockedPrerequisiteChecks returns required blocked checks when all work tasks are blocked', () => {
  const blocked = blockedPrerequisiteChecks({
    lifecycle: 'paused',
    pause: 'progress',
    planning: {
      requirements: [],
      prerequisites: [
        {
          key: 'table-ownership',
          title: 'Eligible table ownership',
          status: 'blocked',
          optional: false,
          reason: 'A workspace administrator must enable table creation for an eligible owning team.',
          tasks: ['create-tables'],
          evidence: [],
        },
      ],
      verificationTask: 'verify',
    },
    tasks: [
      { kind: 'work', state: 'blocked' },
      { kind: 'work', state: 'blocked' },
    ] as never,
  });
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0]?.key, 'table-ownership');
});

test('blockedPrerequisiteChecks ignores optional checks and plans with runnable tasks', () => {
  assert.deepEqual(
    blockedPrerequisiteChecks({
      lifecycle: 'paused',
      pause: 'progress',
      planning: {
        requirements: [],
        prerequisites: [
          {
            key: 'optional-check',
            title: 'Optional integration',
            status: 'blocked',
            optional: true,
            reason: 'Optional.',
            tasks: ['create-tables'],
            evidence: [],
          },
        ],
        verificationTask: 'verify',
      },
      tasks: [{ kind: 'work', state: 'blocked' }] as never,
    }),
    [],
  );
  assert.deepEqual(
    blockedPrerequisiteChecks({
      lifecycle: 'paused',
      pause: 'progress',
      planning: {
        requirements: [],
        prerequisites: [
          {
            key: 'table-ownership',
            title: 'Eligible table ownership',
            status: 'blocked',
            optional: false,
            reason: 'Blocked.',
            tasks: ['create-tables'],
            evidence: [],
          },
        ],
        verificationTask: 'verify',
      },
      tasks: [
        { kind: 'work', state: 'blocked' },
        { kind: 'work', state: 'ready' },
      ] as never,
    }),
    [],
  );
});
