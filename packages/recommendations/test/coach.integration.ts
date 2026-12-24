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

      assert.equal(afterCollapse.context.counts.tables, 0, 'built-in tables are not the workspace tables');

      const firstCard = afterCollapse.card;
      const afterDismiss = await f.runtime.transaction(w.id, commonCompatibility, async tx => {
        const actor = await resolveHuman(tx, alice.userId);
        const ctx = { ...tx, workspaceId: w.id };
        await dismissCoachCard(ctx, actor, { suggestionId: firstCard.id, fingerprint: firstCard.fingerprint });
        return readCoachState(ctx, actor, signals);
      });
      assert.equal(afterDismiss.mode, 'quiet', 'dismissing from sidebar starts the 1-hour sidebar pause');
      assert.equal(afterDismiss.card, null);
      assert.ok(afterDismiss.cooldownUntil, 'cooldownUntil reports when the sidebar resumes');
      assert.ok(afterDismiss.cards.length > 0, 'remaining cards stay available for /hello during cooldown');
      assert.equal(
        afterDismiss.cards.some(card => card.fingerprint === firstCard.fingerprint),
        false,
      );

      const resumed = await f.runtime.transaction(w.id, commonCompatibility, async tx => {
        const actor = await resolveHuman(tx, alice.userId);
        const ctx = { ...tx, workspaceId: w.id };
        await snoozeCoach(ctx, actor, 0);
        return readCoachState(ctx, actor, signals);
      });
      assert.equal(resumed.mode, 'ongoing');
      assert.equal(resumed.cooldownUntil, null);

      const questionCard = resumed.cards.find(card => card.kind === 'question');
      assert.ok(questionCard);
      const afterHubAnswer = await f.runtime.transaction(w.id, commonCompatibility, async tx => {
        const actor = await resolveHuman(tx, alice.userId);
        const ctx = { ...tx, workspaceId: w.id };
        await answerCoachQuestion(ctx, actor, {
          suggestionId: questionCard.id,
          fingerprint: questionCard.fingerprint,
          topic: 'focus',
          value: 'Engineering & product',
          pauseSidebar: false,
        });
        return readCoachState(ctx, actor, signals);
      });
      assert.equal(afterHubAnswer.cooldownUntil, null, 'answering from /hello does not pause the sidebar');
      assert.equal(
        afterHubAnswer.cards.some(card => card.fingerprint === questionCard.fingerprint),
        false,
      );

      const afterSnooze = await f.runtime.transaction(w.id, commonCompatibility, async tx => {
        const actor = await resolveHuman(tx, alice.userId);
        const ctx = { ...tx, workspaceId: w.id };
        await snoozeCoach(ctx, actor, 24);
        return readCoachState(ctx, actor, signals);
      });
      assert.equal(afterSnooze.mode, 'quiet');
      assert.ok(afterSnooze.cooldownUntil);
      assert.ok(afterSnooze.cards.length > 0);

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
