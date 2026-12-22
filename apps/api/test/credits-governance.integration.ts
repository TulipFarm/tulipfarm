import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { withCredits } from './credits-fixture.ts';
import { reserveCredits, settleCredits } from '@tulipfarm/workspace-storage/credits';

test(
  'credit governance enforces shared agent limits and tracks holds and settlements',
  { timeout: 60000 },
  async () => {
    await withCredits(
      async ({ app, w, admin, alice, bob, shared, chat, delegated, task, spend, db, table, runtime, stream }) => {
        const governance = (who, payload?) =>
          app.inject({
            method: payload ? 'PUT' : 'GET',
            url: `/workspaces/${w.id}/credits/governance`,
            headers: { 'x-test-user': who.id },
            payload,
          });
        assert.equal((await governance(alice)).statusCode, 404);
        const team = randomUUID(),
          project = randomUUID();
        await db.platform.query(`INSERT INTO ${table('tf_teams')}(id,name) VALUES ($1,'Finance')`, [team]);
        await db.platform.query(`INSERT INTO ${table('tf_member_teams')}(membership_id,team_id) VALUES($1,$2)`, [
          alice.membershipId,
          team,
        ]);
        await db.platform.query(
          `INSERT INTO ${table('tf_projects')}(id,name,creator_membership_id) VALUES($1,'Operations',$2)`,
          [project, alice.membershipId],
        );
        await db.platform.query(
          `INSERT INTO ${table('tf_project_members')}(project_id,membership_id,role) VALUES($1,$2,'manager') ON CONFLICT DO NOTHING`,
          [project, alice.membershipId],
        );
        const policy = {
          enabled: true,
          workspace: 10,
          sponsor: 8,
          team: 6,
          agent: 4,
          project: 3,
          run: 1,
          action: 1,
          bindings: [{ agentId: shared.id, sponsorId: alice.membershipId, teamId: team, projectId: project }],
        };
        assert.equal((await governance(alice, policy)).statusCode, 404);
        assert.equal((await governance(admin, { ...policy, team: undefined })).statusCode, 400);
        assert.equal((await governance(admin, policy)).statusCode, 400);
        assert.doesNotMatch((await governance(admin)).body, /Operations/);
        await db.platform.query(
          `INSERT INTO ${table('tf_project_members')}(project_id,membership_id,role) VALUES($1,$2,'member')`,
          [project, admin.membershipId],
        );
        await db.platform.query(
          `INSERT INTO ${table('tf_agent_person_grants')}(agent_id,membership_id,permission) VALUES($1,$2,'read')`,
          [shared.id, admin.membershipId],
        );
        const configured = await governance(admin, policy);
        assert.equal(configured.statusCode, 200, configured.body);
        assert.match(configured.body, /Operations/);
        await db.platform.query(
          `UPDATE ${table('tf_project_members')} SET removed_at=now() WHERE project_id=$1 AND membership_id=$2`,
          [project, admin.membershipId],
        );
        assert.doesNotMatch((await governance(admin)).body, /Operations/);
        assert.equal((await governance(admin, { ...policy, bindings: [] })).statusCode, 400);
        const flowId = await task(alice);
        const attempt = (id, taskId = flowId, providerPicoUsd = '6000000000') =>
          runtime.transaction(w.id, { minimum: 1, maximum: stream.length }, tx =>
            reserveCredits(tx, {
              id,
              flowId,
              taskId,
              agentId: shared.id,
              activity: 'agent',
              modelId: 'fixture-model',
              pricingRevision: 'fixture-v1',
              providerPicoUsd,
            }),
          );
        const ids = [randomUUID(), randomUUID()];
        const children = [randomUUID(), randomUUID()];
        for (const child of children)
          await db.platform.query(
            `INSERT INTO ${table('tf_agent_tasks')}
            (id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id,parent_task_id,delegation_depth,delegation_tools)
            SELECT $1,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id,id,1,'[]' FROM ${table('tf_agent_tasks')} WHERE id=$2`,
            [child, flowId],
          );
        await assert.rejects(attempt(randomUUID(), await task(bob)), /credits-exhausted/);
        const race = await Promise.allSettled(ids.map((id, i) => attempt(id, children[i])));
        assert.equal(race.filter(result => result.status === 'fulfilled').length, 1, JSON.stringify(race));
        const winner = ids[race.findIndex(result => result.status === 'fulfilled')];
        assert.equal(await attempt(winner, children[ids.indexOf(winner)]), false);
        await assert.rejects(spend(await delegated(bob, shared), 'agent', shared.id), /credits-exhausted/);
        await spend(await chat(bob), 'chat', null);
        const held = (await governance(admin)).json();
        assert.equal(held.usage[0].held, '600000000000');
        await runtime.transaction(w.id, { minimum: 1, maximum: stream.length }, tx =>
          settleCredits(tx, winner, '2000000000'),
        );
        assert.equal(await attempt(randomUUID()), true);
        assert.equal(await attempt(randomUUID(), flowId, '2000000000'), true);
        assert.equal(await attempt(randomUUID(), flowId, '0'), true);
        await db.platform.query(`DELETE FROM ${table('tf_member_teams')} WHERE membership_id=$1 AND team_id=$2`, [
          alice.membershipId,
          team,
        ]);
        await assert.rejects(spend(await delegated(alice, shared), 'agent', shared.id), /credits-exhausted/);
        await assert.rejects(attempt(randomUUID(), flowId, '0'), /credits-exhausted/);
        await db.platform.query(`INSERT INTO ${table('tf_member_teams')}(membership_id,team_id) VALUES($1,$2)`, [
          alice.membershipId,
          team,
        ]);
        await assert.rejects(attempt(randomUUID(), flowId, '0'), /credits-exhausted/);
        const audit = (await governance(admin)).json();
        assert.equal(audit.usage.length, 4);
        assert.equal(audit.usage.find(row => row.id === winner).settled, '200000000000');
        await db.platform.query(
          `UPDATE ${table('tf_project_members')} SET removed_at=NULL WHERE project_id=$1 AND membership_id=$2`,
          [project, admin.membershipId],
        );
        assert.equal((await governance(admin, { ...policy, enabled: false })).statusCode, 200);
        await spend(await delegated(bob, shared), 'agent', shared.id);
      },
    );
  },
);
