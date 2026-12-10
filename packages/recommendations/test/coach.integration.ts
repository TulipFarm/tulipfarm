import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { resolveHuman } from '@tulipfarm/access';
import { configureKeepPersonalMemory } from '@tulipfarm/conversations/personal-memory';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { fakeKeep } from '../../conversations/test/fake-keep.ts';
import { conversationFixture } from '../../conversations/test/fixture.ts';
import {
  answerCoachQuestion,
  dismissCoachCard,
  readCoachState,
  setCoachStarterCollapsed,
  snoozeCoach,
} from '../dist/coach.js';
import { collectRecommendationContext } from '../dist/index.js';

test(
  'readCoachState and coach mutations execute cleanly against a migrated workspace schema',
  { timeout: 60000 },
  async t => {
    t.after(configureKeepPersonalMemory({ client: fakeKeep().client }));
    const f = await conversationFixture();
    try {
      const w = f.workspace;
      const alice = { membershipId: randomUUID(), userId: randomUUID() };
      await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'admin')`, [
        alice.membershipId,
        alice.userId,
      ]);

      const signals = { signedInWithGoogle: true, emailDomainKind: 'business' as const };
      const initial = await f.runtime.transaction(w.id, commonCompatibility, async tx => {
        const actor = await resolveHuman(tx, alice.userId);
        return readCoachState({ ...tx, workspaceId: w.id }, actor, signals);
      });
      assert.equal(initial.mode, 'starter');
      assert.ok(initial.starter.length >= 3);
      assert.equal(initial.starter[0]?.id, 'starter-google');

      const afterCollapse = await f.runtime.transaction(w.id, commonCompatibility, async tx => {
        const actor = await resolveHuman(tx, alice.userId);
        const ctx = { ...tx, workspaceId: w.id };
        await setCoachStarterCollapsed(ctx, actor, true);
        return readCoachState(ctx, actor, signals);
      });
      assert.equal(afterCollapse.mode, 'ongoing');
      assert.ok(afterCollapse.card);

      const firstCard = afterCollapse.card;
      const afterDismiss = await f.runtime.transaction(w.id, commonCompatibility, async tx => {
        const actor = await resolveHuman(tx, alice.userId);
        const ctx = { ...tx, workspaceId: w.id };
        await dismissCoachCard(ctx, actor, { suggestionId: firstCard.id, fingerprint: firstCard.fingerprint });
        return readCoachState(ctx, actor, signals);
      });
      assert.notEqual(afterDismiss.card?.fingerprint, firstCard.fingerprint);

      const questionCard = afterDismiss.card;
      if (questionCard) {
        await f.runtime.transaction(w.id, commonCompatibility, async tx => {
          const actor = await resolveHuman(tx, alice.userId);
          await answerCoachQuestion({ ...tx, workspaceId: w.id }, actor, {
            suggestionId: questionCard.id,
            fingerprint: questionCard.fingerprint,
            topic: 'focus',
            value: 'Engineering & product',
          });
        });
      }

      const afterSnooze = await f.runtime.transaction(w.id, commonCompatibility, async tx => {
        const actor = await resolveHuman(tx, alice.userId);
        const ctx = { ...tx, workspaceId: w.id };
        await snoozeCoach(ctx, actor, 24);
        return readCoachState(ctx, actor, signals);
      });
      assert.equal(afterSnooze.mode, 'quiet');

      const agentId = randomUUID();
      const revision = 'a'.repeat(64);
      await f.db.platform.query(`INSERT INTO ${f.table('tf_agents')}(id,enabled) VALUES($1,true)`, [agentId]);
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_agent_definitions')}(agent_id,revision,definition) VALUES($1,$2,$3::jsonb)`,
        [
          agentId,
          revision,
          JSON.stringify({ name: 'Ticket Triage', instructions: 'Triage incoming support tickets.' }),
        ],
      );
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_agent_activations')}(id,agent_id,definition_revision,scope) VALUES($1,$2,$3,'[]'::jsonb)`,
        [randomUUID(), agentId, revision],
      );
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_agent_person_grants')}(agent_id,membership_id,permission) VALUES($1,$2,'manage')`,
        [agentId, alice.membershipId],
      );
      const unsnoozed = await f.runtime.transaction(w.id, commonCompatibility, async tx => {
        const actor = await resolveHuman(tx, alice.userId);
        await tx.client.query(`UPDATE ${f.table('tf_bud_state')} SET snoozed_until=NULL WHERE membership_id=$1`, [
          actor.membershipId,
        ]);
        return readCoachState({ ...tx, workspaceId: w.id }, actor, signals);
      });
      assert.equal(unsnoozed.mode, 'ongoing');
      assert.equal(unsnoozed.card?.id, `agent-slack-${agentId}`);

      const collected = await f.runtime.transaction(w.id, commonCompatibility, async tx => {
        const actor = await resolveHuman(tx, alice.userId);
        return collectRecommendationContext({ ...tx, workspaceId: w.id }, actor);
      });
      assert.ok(collected.context.entries.length >= 1);
    } finally {
      await f.close();
    }
  },
);
