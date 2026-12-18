import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { agentDefinitionSchema } from '../src/contracts.ts';
import { listAgentRuns, readAgentRun } from '../src/agent-run-diagnostics.ts';
import { listKnowledgeSources } from '../src/knowledge-source-diagnostics.ts';
import { builtinSkillTools, listSkills, readSkill } from '../src/skills.ts';
import { toolDescription } from '../src/tools.ts';

test('diagnose built-in skill loads with all 7 domain references and valid preloaded tools', () => {
  assert.equal(
    listSkills('chat').skills.some(skill => skill.id === 'diagnose'),
    true,
  );
  assert.equal(
    listSkills().skills.some(skill => skill.id === 'diagnose'),
    true,
  );
  const parsed = agentDefinitionSchema.parse({
    name: 'Diagnostic specialist',
    instructions: 'Diagnose failures.',
    tools: [],
    skills: [{ id: 'diagnose', revision: 'latest' }],
  });
  assert.equal(parsed.skills?.[0]?.id, 'diagnose');

  const skill = readSkill('diagnose');
  assert.ok(skill);
  assert.deepEqual(skill.resources.map(({ path }) => path).sort(), [
    'references/agents.md',
    'references/apps.md',
    'references/integrations.md',
    'references/knowledge.md',
    'references/skills.md',
    'references/tables.md',
    'references/workflows.md',
  ]);
  for (const { path } of skill.resources) {
    const loaded = readSkill('diagnose', undefined, path);
    assert.ok(loaded?.resource?.text.length && loaded.resource.text.length > 100);
  }

  const preloaded = builtinSkillTools('diagnose');
  assert.ok(preloaded.length > 16 && preloaded.length <= 32);
  for (const toolName of preloaded) {
    assert.ok(toolDescription(toolName as never).length > 0, `Unknown preloaded tool: ${toolName}`);
  }
});

const makeFakeRuntime = (
  handler: (sql: string, params: unknown[]) => { rows: unknown[]; rowCount?: number } | undefined,
) =>
  ({
    transaction: async (...args: unknown[]) => {
      const fn = args.at(-1) as (tx: unknown) => Promise<unknown>;
      return fn({
        schema: 'ws_test',
        client: {
          query: async (sql: string, params: unknown[] = []) => {
            if (sql.includes('FOR KEY SHARE') || sql.includes('FOR SHARE') || sql.includes('FOR UPDATE')) {
              return { rows: [{ id: 1 }], rowCount: 1 };
            }
            if (sql.includes('tf_workspace_memberships') || sql.includes('tf_memberships')) {
              return {
                rows: [
                  {
                    id: '00000000-0000-4000-8000-000000000099',
                    membership_id: '00000000-0000-4000-8000-000000000099',
                    user_id: '00000000-0000-4000-8000-000000000088',
                    role: 'member',
                    status: 'active',
                    kind: 'human',
                  },
                ],
                rowCount: 1,
              };
            }
            const handled = handler(sql, params);
            if (handled) return { rowCount: handled.rows.length, ...handled };
            return { rows: [], rowCount: 0 };
          },
        },
      });
    },
  }) as never;

test('agents.runs scopes strictly to owner_membership_id and agents.run returns AccessDenied when not owned', async () => {
  const queries: { sql: string; params: unknown[] }[] = [];
  const agentId = '00000000-0000-4000-8000-000000000010';
  const taskId = '00000000-0000-4000-8000-000000000020';
  const fakeRuntime = makeFakeRuntime((sql, params) => {
    queries.push({ sql, params });
    if (sql.includes('tf_agents')) {
      return {
        rows: [
          {
            id: agentId,
            visibility: 'workspace',
            owner_membership_id: '00000000-0000-4000-8000-000000000099',
            archived_at: null,
          },
        ],
      };
    }
    if (sql.includes('tf_agent_tasks')) {
      return {
        rows: [
          {
            taskId,
            agentId,
            definitionRevision: '3',
            generation: 1,
            status: 'failed',
            pauseReason: null,
            failureReason: 'Slack channel not found',
            toolCalls: 4,
            activeMilliseconds: '1250',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      };
    }
    return undefined;
  });

  const requester = {
    userId: '00000000-0000-4000-8000-000000000088',
    membershipId: '00000000-0000-4000-8000-000000000099',
  };
  const workspaceId = '00000000-0000-4000-8000-000000000001';

  const runs = await listAgentRuns(fakeRuntime, workspaceId, requester, { agentId, status: 'failed', limit: 5 });
  assert.equal(runs.scope, 'owner-only');
  assert.equal(runs.runs.length, 1);
  assert.equal(runs.runs[0]?.status, 'failed');
  assert.equal(runs.runs[0]?.failureReason, 'Slack channel not found');
  const taskQuery = queries.find(entry => entry.sql.includes('tf_agent_tasks'));
  assert.ok(taskQuery);
  assert.match(taskQuery.sql, /owner_membership_id = \$2/);
  assert.equal(taskQuery.params[1], '00000000-0000-4000-8000-000000000099');

  const otherOwnerRuntime = makeFakeRuntime(sql => {
    if (sql.includes('tf_agents')) {
      return {
        rows: [
          {
            id: agentId,
            visibility: 'workspace',
            owner_membership_id: '00000000-0000-4000-8000-000000000099',
            archived_at: null,
          },
        ],
      };
    }
    return { rows: [] };
  });
  await assert.rejects(
    () => readAgentRun(otherOwnerRuntime, workspaceId, requester, { agentId, taskId }),
    (error: unknown) => error instanceof AccessDenied,
  );
});

test('knowledge.sources filters by provider and maps connector health fields', async () => {
  const seenSql: string[] = [];
  const fakeRuntime = makeFakeRuntime(sql => {
    if (sql.includes('tf_knowledge_slack_sources')) {
      seenSql.push(sql);
      return {
        rows: [
          {
            sourceId: '00000000-0000-4000-8000-000000000101',
            provider: 'slack',
            title: '#ops-alerts',
            state: 'active',
            syncState: 'failed',
            failure: 'channel_not_found',
            nextAttemptAt: '2026-01-02T00:00:00.000Z',
          },
        ],
      };
    }
    return undefined;
  });

  const requester = {
    userId: '00000000-0000-4000-8000-000000000088',
    membershipId: '00000000-0000-4000-8000-000000000099',
  };
  const workspaceId = '00000000-0000-4000-8000-000000000001';

  const result = await listKnowledgeSources(fakeRuntime, workspaceId, requester, { provider: 'slack' });
  assert.equal(seenSql.length, 1);
  assert.equal(seenSql[0]?.includes('tf_knowledge_google_sources'), false);
  assert.equal(result.sources.length, 1);
  assert.deepEqual(result.sources[0], {
    sourceId: '00000000-0000-4000-8000-000000000101',
    provider: 'slack',
    title: '#ops-alerts',
    state: 'active',
    syncState: 'failed',
    failure: 'channel_not_found',
    nextAttemptAt: '2026-01-02T00:00:00.000Z',
  });
});
