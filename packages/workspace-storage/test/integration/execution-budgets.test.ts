import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { qualified } from '../../src/provisioning.ts';
import { defaultExecutionBudgetSettings } from '../../src/execution-budgets-contracts.ts';
import { readExecutionBudgetSettings } from '../../src/execution-budgets.ts';
import { connect, fixture } from './fixture.ts';

test('migration 0153 provisions execution budgets with runtime-role enforcement and relaxes remaining DB limits', async () => {
  const db = await fixture();
  try {
    const workspace = await db.create();
    const table = (name: string) => qualified(workspace.names.schema, name);
    const runtime = await connect(db.login(workspace, 'runtime'));
    try {
      const initial = await readExecutionBudgetSettings({
        client: runtime,
        schema: workspace.names.schema,
        commonVersion: 153,
      });
      assert.deepEqual(initial, defaultExecutionBudgetSettings);

      await assert.rejects(
        runtime.query(`UPDATE ${table('tf_execution_budgets')} SET task_tool_calls = 5000 WHERE id = 1`),
        /permission denied/,
      );

      const saved = await runtime.query(`SELECT ${table('tf_set_execution_budgets')}($1,$2,$3,$4,$5,$6,$7) AS saved`, [
        workspace.userId,
        workspace.membershipId,
        0,
        4000,
        14400000,
        40000,
        64,
      ]);
      assert.equal(saved.rows[0]?.saved, true);

      const updated = await readExecutionBudgetSettings({
        client: runtime,
        schema: workspace.names.schema,
        commonVersion: 153,
      });
      assert.deepEqual(updated, {
        taskToolCalls: 4000,
        taskActiveMilliseconds: 14400000,
        taskCredits: 40000,
        planSliceToolCalls: 64,
        revision: 1,
      });

      const stale = await runtime.query(`SELECT ${table('tf_set_execution_budgets')}($1,$2,$3,$4,$5,$6,$7) AS saved`, [
        workspace.userId,
        workspace.membershipId,
        0,
        3000,
        7200000,
        20000,
        32,
      ]);
      assert.equal(stale.rows[0]?.saved, false);

      const memberUserId = randomUUID();
      const memberMembershipId = randomUUID();
      await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id, user_id, role) VALUES ($1, $2, 'member')`, [
        memberMembershipId,
        memberUserId,
      ]);
      await assert.rejects(
        runtime.query(`SELECT ${table('tf_set_execution_budgets')}($1,$2,$3,$4,$5,$6,$7) AS saved`, [
          memberUserId,
          memberMembershipId,
          1,
          3000,
          7200000,
          20000,
          32,
        ]),
        /insufficient_privilege/,
      );

      const conversationId = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_conversations')} (id, owner_user_id, owner_membership_id, title)
         VALUES ($1, $2, $3, 'Bud')`,
        [conversationId, workspace.userId, workspace.membershipId],
      );
      await runtime.query(
        `INSERT INTO ${table('tf_follow_ups')} (
          id, membership_id, user_id, surface, origin, conversation_id, instruction, due_at, status,
          chain_root_id, chain_depth, chain_started_at, failure_reason
        ) VALUES ($1, $2, $3, 'chat', 'chat', $4, $5, now() + interval '1 hour', 'failed', $6, 1, now(), $7)`,
        [
          randomUUID(),
          workspace.membershipId,
          workspace.userId,
          conversationId,
          'i'.repeat(5000),
          randomUUID(),
          'f'.repeat(400),
        ],
      );

      await runtime.query(
        `INSERT INTO ${table('tf_bud_state')} (membership_id, onboarding, output_style, output_style_custom)
         VALUES ($1, 'completed', 'custom', $2)`,
        [workspace.membershipId, 's'.repeat(2500)],
      );

      await runtime.query(
        `INSERT INTO ${table('tf_image_generations')} (
          id, origin_kind, origin_id, conversation_id, call_hash, ordinal, creator_membership_id,
          state, prompt, image_model_id
        ) VALUES ($1, 'turn', $2, $3, $4, 3, $5, 'saved', $6, 'imagen')`,
        [randomUUID(), randomUUID(), conversationId, 'a'.repeat(64), workspace.membershipId, 'p'.repeat(5000)],
      );
      await assert.rejects(
        runtime.query(
          `INSERT INTO ${table('tf_image_generations')} (
            id, origin_kind, origin_id, conversation_id, call_hash, ordinal, creator_membership_id,
            state, prompt, image_model_id
          ) VALUES ($1, 'turn', $2, $3, $4, 4, $5, 'saved', 'ok', 'imagen')`,
          [randomUUID(), randomUUID(), conversationId, 'b'.repeat(64), workspace.membershipId],
        ),
        /check constraint/,
      );

      const largePackage = JSON.stringify({ payload: 'x'.repeat(20000) });
      const largeEgress = JSON.stringify(Array.from({ length: 400 }, (_, i) => `host-${i}.example.com`));
      await runtime.query(
        `INSERT INTO ${table('tf_mcp_integrations')} (
          id, ownership, name, endpoint, server_identity, auth_method, lifecycle, kind, package, egress
        ) VALUES ($1, 'shared', 'Large MCP', 'https://mcp.example.com', 'mcp.example.com', 'hosted', 'disabled', 'hosted', $2::jsonb, $3::jsonb)`,
        [randomUUID(), largePackage, largeEgress],
      );

      const agentId = randomUUID();
      await db.platform.query(`INSERT INTO ${table('tf_agents')} (id) VALUES ($1)`, [agentId]);
      await runtime.query(`INSERT INTO ${table('tf_agent_eval_sets')} (agent_id, judge_model) VALUES ($1, $2)`, [
        agentId,
        'm'.repeat(300),
      ]);
      await runtime.query(
        `INSERT INTO ${table('tf_agent_eval_cases')} (id, agent_id, name, body, created_by)
         VALUES ($1, $2, $3, '{}'::jsonb, $4)`,
        [randomUUID(), agentId, 'n'.repeat(250), workspace.membershipId],
      );
      await runtime.query(
        `INSERT INTO ${table('tf_agent_eval_runs')} (
          id, agent_id, membership_id, user_id, definition_revision, models, judge_model, repeats,
          case_ids, status, stop_reason, estimate_pico_usd, finished_at
        ) VALUES ($1, $2, $3, $4, $5, $6::text[], 'judge', 1, $7::uuid[], 'stopped', $8, 0, now())`,
        [
          randomUUID(),
          agentId,
          workspace.membershipId,
          workspace.userId,
          'c'.repeat(64),
          ['m1', 'm2', 'm3', 'm4'],
          Array.from({ length: 101 }, () => randomUUID()),
          'r'.repeat(300),
        ],
      );

      const limitDefault = await runtime.query(
        `INSERT INTO ${table('tf_agent_limits')} (agent_id, scope) VALUES ($1, '[]'::jsonb) RETURNING task_limits`,
        [agentId],
      );
      assert.deepEqual(limitDefault.rows[0]?.task_limits, {
        toolCalls: 2000,
        activeMilliseconds: 7200000,
        credits: 20000,
      });

      const revision = 'd'.repeat(64);
      const activationId = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_agent_definitions')} (agent_id, revision, definition)
         VALUES ($1, $2, '{}'::jsonb)`,
        [agentId, revision],
      );
      await db.platform.query(
        `INSERT INTO ${table('tf_agent_activations')} (id, agent_id, definition_revision, scope)
         VALUES ($1, $2, $3, '[]'::jsonb)`,
        [activationId, agentId, revision],
      );
      await runtime.query(
        `INSERT INTO ${table('tf_agent_tasks')} (
          id, owner_user_id, owner_membership_id, agent_id, activation_id, definition_revision,
          skills, scope, limits, flow_id, delegation_depth
        ) VALUES ($1, $2, $3, $4, $5, $6, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, $7, 10)`,
        [randomUUID(), workspace.userId, workspace.membershipId, agentId, activationId, revision, randomUUID()],
      );
      await assert.rejects(
        runtime.query(
          `INSERT INTO ${table('tf_agent_tasks')} (
            id, owner_user_id, owner_membership_id, agent_id, activation_id, definition_revision,
            skills, scope, limits, flow_id, delegation_depth
          ) VALUES ($1, $2, $3, $4, $5, $6, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, $7, 11)`,
          [randomUUID(), workspace.userId, workspace.membershipId, agentId, activationId, revision, randomUUID()],
        ),
        error => error.code === '23514',
      );

      const appId = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_apps')} (id, kind, slug, title, created_by)
         VALUES ($1, 'public', 'large-draft-app', 'Large Draft App', $2)`,
        [appId, workspace.membershipId],
      );
      await runtime.query(
        `INSERT INTO ${table('tf_app_draft_changes')} (app_id, lease_id, path, content)
         VALUES ($1, $2, 'src/large.txt', $3)`,
        [appId, randomUUID(), Buffer.alloc(600 * 1024, 0x61)],
      );
    } finally {
      await runtime.end();
    }
  } finally {
    await db.close();
  }
});
