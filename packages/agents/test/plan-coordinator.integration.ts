import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied, SourceAuthorizationUnavailable } from '@tulipfarm/access';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { settleCredits } from '@tulipfarm/workspace-storage/credits';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { createConversations } from '@tulipfarm/conversations';
import { activeChatPlans, createAgentPlans, resumeOwnerEndedPlans, wakePlanWait } from '../src/plans.ts';
import { conversationPlanning } from '../src/tools-catalog.ts';
import {
  coordinatorAdmission,
  createPlanRuntime,
  recordCoordinatorModelTime,
  reserveCoordinatorModel,
} from '../src/plan-runtime.ts';
import { continueCoordinator, coordinatorContext } from '../src/plan-continuation.ts';
import { GitHubSourceDenied } from '@tulipfarm/github/source-runtime';
import { registerExtension } from '@tulipfarm/extensions';
import { hostedCreditPricingExtension } from '../../workspace-storage/test/hosted-credit-pricing.ts';

await registerExtension(hostedCreditPricingExtension, { app: 'worker', env: {} });

test(
  'coordinator claims are fenced and completion requires fresh receipts and final verification',
  { timeout: 60000 },
  async t => {
    const db = await fixture();
    let runtime;
    t.after(async () => {
      await runtime?.close();
      await db.close();
    });
    await loadPlatformBaseline(db.platform);
    const w = await db.create(await workspaceTableMigrations());
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 20,
      resolveCredential: async () => ({ workspaceId: w.id, generation: 1, connectionString: db.login(w) }),
    });
    const table = name => `"${w.names.schema}".${name}`;
    const chatId = randomUUID(),
      turnId = randomUUID(),
      messageId = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_conversations')} (id,owner_user_id,owner_membership_id) VALUES ($1,$2,$3)`,
      [chatId, w.userId, w.membershipId],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_conversation_messages')} (id,conversation_id,sequence,author_kind,membership_id) VALUES ($1,$2,1,'human',$3)`,
      [messageId, chatId, w.membershipId],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_conversation_turns')} (id,conversation_id,source_message_id,accepted_sequence,responder,status,attempt_epoch,lease_until)
    VALUES ($1,$2,$3,1,'reverse-text-v1','processing',1,clock_timestamp()+interval '60 seconds')`,
      [turnId, chatId, messageId],
    );
    const plans = createAgentPlans(runtime),
      coordinator = createPlanRuntime(runtime);
    await runtime.transaction(w.id, coordinator.compatibility, async tx => {
      assert.equal((await tx.client.query('SELECT current_user')).rows[0].current_user, w.names.runtime);
    });
    let sequence = 0;
    async function receipt(tool, result) {
      const callId = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,$4,$5,'completed')`,
        [callId, chatId, turnId, ++sequence, tool],
      );
      await db.platform.query(
        `INSERT INTO ${table('tf_conversation_execution_steps')} (call_id,turn_id,call,sources,output) VALUES ($1,$2,$3,'[]',$4)`,
        [callId, turnId, { tool }, { result, sources: [] }],
      );
      return { callId, summary: 'Checked current state.' };
    }
    async function origin(tool) {
      const { callId } = await receipt(tool, {});
      return { conversationId: chatId, turnId, generation: 0, epoch: 1, callId };
    }
    const created = await plans.create(
      w.id,
      w.userId,
      chatId,
      randomUUID(),
      {
        title: 'Verified agent setup',
        budget: { toolCalls: 600, activeMilliseconds: 3600000 },
        planning: {
          requirements: [{ key: 'active', description: 'An active agent', tasks: ['setup'] }],
          prerequisites: [],
          verificationTask: 'verify',
        },
        tasks: [
          {
            key: 'setup',
            title: 'Set up agent',
            criteria: ['Agent is active'],
            specs: [{ kind: 'agent', name: 'Support agent', role: 'Triage incoming requests' }],
            assignee: { kind: 'coordinator' },
          },
          {
            key: 'verify',
            title: 'Verify request',
            criteria: ['All requirements met'],
            dependsOn: ['setup'],
            assignee: { kind: 'coordinator' },
          },
        ],
      },
      turnId,
    );
    const old = await receipt('agents.read', { active: true });
    const fence = { workspaceId: w.id, conversationId: chatId, turnId, generation: 0, epoch: 1 };
    const archive = () =>
      runtime.transaction(w.id, coordinator.compatibility, tx =>
        coordinatorAdmission(tx, fence, { tool: 'agents.archive', requiresClaim: true }),
      );
    await assert.rejects(archive(), /plan-claim-required/);
    const api = method =>
      runtime.transaction(w.id, coordinator.compatibility, tx =>
        conversationPlanning.authorizeTool(tx, fence, 'api.request', randomUUID(), { tool: 'api.request', method }),
      );
    await api('GET');
    await api('HEAD');
    await assert.rejects(api('POST'), /plan-claim-required/);
    const claimOrigin = await origin('plans.claim');
    const command = { planId: created.id, task: 'setup', expectedVersion: 0 };
    const claimed = await coordinator.claimCoordinator(w.id, w.userId, claimOrigin, command);
    assert.equal(claimed.task, 'setup');
    assert.deepEqual((await plans.read(w.id, w.userId, created.id)).tasks.find(task => task.key === 'setup').specs, [
      { kind: 'agent', name: 'Support agent', role: 'Triage incoming requests' },
    ]);
    assert.deepEqual(await coordinator.claimCoordinator(w.id, w.userId, claimOrigin, command), claimed);
    await assert.rejects(
      coordinator.claimCoordinator(w.id, w.userId, { ...claimOrigin, epoch: 2 }, command),
      AccessDenied,
    );
    assert.equal(await archive(), claimed.attemptId);
    assert.equal(
      await runtime.transaction(w.id, coordinator.compatibility, tx => coordinatorAdmission(tx, fence)),
      claimed.attemptId,
    );
    const modelUsage = step => ({
      id: `chat:${turnId}:0:1:${step}`,
      modelId: 'fixture-model',
      agentId: null,
      activity: 'chat',
      providerPicoUsd: '1000000000',
      pricingRevision: 'fixture',
    });
    for (const step of [0, 1]) {
      const usage = modelUsage(step);
      assert.deepEqual(
        await runtime.transaction(w.id, coordinator.compatibility, tx => reserveCoordinatorModel(tx, fence, usage)),
        { admitted: true, attemptId: claimed.attemptId },
      );
      assert.equal(
        (await runtime.transaction(w.id, coordinator.compatibility, tx => reserveCoordinatorModel(tx, fence, usage)))
          .admitted,
        false,
      );
      await runtime.transaction(w.id, coordinator.compatibility, async tx => {
        await recordCoordinatorModelTime(tx, usage.id, claimed.attemptId, 25);
        await settleCredits(tx, usage.id, usage.providerPicoUsd);
      });
      await runtime.transaction(w.id, coordinator.compatibility, async tx => {
        await recordCoordinatorModelTime(tx, usage.id, claimed.attemptId, 1000);
        await settleCredits(tx, usage.id, usage.providerPicoUsd);
      });
    }
    const billed = (
      await db.platform.query(
        `SELECT flow_id,plan_attempt_id,charged::text,plan_milliseconds::text FROM ${table('tf_credit_usage')} WHERE plan_attempt_id=$1 ORDER BY id`,
        [claimed.attemptId],
      )
    ).rows;
    assert.deepEqual(
      billed.map(row => row.flow_id),
      [chatId, chatId],
      'plan attribution preserves ordinary conversation billing',
    );
    assert.equal(
      billed.reduce((total, row) => total + BigInt(row.charged), 0n),
      1_000_000_000_000n,
      'two model calls round once in the existing chat flow',
    );
    assert.deepEqual(
      billed.map(row => row.plan_milliseconds),
      ['25', '25'],
      'replayed settlement cannot repeat active time',
    );
    assert.equal(
      (
        await db.platform.query(
          `SELECT active_milliseconds::text AS elapsed FROM ${table('tf_agent_plan_attempts')} WHERE id=$1`,
          [claimed.attemptId],
        )
      ).rows[0].elapsed,
      '50',
    );
    const report = evidence => ({
      outcome: 'passed',
      summary: 'Agent is active.',
      checks: [{ criterion: 0, outcome: 'passed', evidence: [evidence] }],
    });
    await assert.rejects(
      coordinator.reportCoordinator(w.id, w.userId, await origin('plans.report'), {
        planId: created.id,
        attemptId: claimed.attemptId,
        report: report(old),
      }),
      /planning-evidence/,
    );
    const denied = await receipt('agents.read', { error: 'access-denied' });
    await assert.rejects(
      coordinator.reportCoordinator(w.id, w.userId, await origin('plans.report'), {
        planId: created.id,
        attemptId: claimed.attemptId,
        report: report(denied),
      }),
      { code: 'planning-evidence', reason: 'receipt-unusable' },
    );
    const pendingProposal = await receipt('tables.propose', { status: 'pending' });
    await coordinator.reportCoordinator(w.id, w.userId, await origin('plans.report'), {
      planId: created.id,
      attemptId: claimed.attemptId,
      report: {
        outcome: 'waiting-approval',
        summary: 'Schema proposal is waiting for approval.',
        checks: [{ criterion: 0, outcome: 'waiting-approval', evidence: [pendingProposal] }],
      },
    });
    let view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.tasks.find(task => task.key === 'setup').state, 'waiting-approval');
    assert.equal(view.outcome, 'waiting');
    await assert.rejects(archive(), /plan-claim-required/);
    assert.equal(
      (
        await db.platform.query(`SELECT status FROM ${table('tf_agent_plan_attempts')} WHERE id=$1`, [
          claimed.attemptId,
        ])
      ).rows[0].status,
      'yielded',
    );
    const continuation = await runtime.transaction(w.id, coordinator.compatibility, tx =>
      continueCoordinator(tx, fence),
    );
    assert.deepEqual(continuation, { kind: 'complete' });
    await coordinator.step(w.id, created.id);
    view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.lifecycle, 'active');
    assert.equal(view.tasks.find(task => task.key === 'setup').state, 'waiting-approval');
    assert.equal(view.outcome, 'waiting');
    const unclaimed = await receipt('agents.read', { active: true });
    await assert.rejects(
      coordinator.reportCoordinator(w.id, w.userId, await origin('plans.report'), {
        planId: created.id,
        attemptId: claimed.attemptId,
        report: report(unclaimed),
      }),
      { code: 'claim-required', instruction: /already finished, do not claim or report it.*plans\.claim/ },
    );
    assert.equal(
      (await plans.read(w.id, w.userId, created.id)).tasks.find(task => task.key === 'setup').state,
      'waiting-approval',
      'a report without a claim leaves the task waiting',
    );
    const resumedClaim = await coordinator.claimCoordinator(w.id, w.userId, await origin('plans.claim'), {
      planId: created.id,
      task: 'setup',
      expectedVersion: view.version,
    });
    const checked = await receipt('agents.read', { active: true });
    const planRead = await receipt('plans.read', { plan: { id: created.id } });
    const mixed = report(checked);
    mixed.checks[0].evidence.push(planRead);
    await assert.rejects(
      coordinator.reportCoordinator(w.id, w.userId, await origin('plans.report'), {
        planId: created.id,
        attemptId: resumedClaim.attemptId,
        report: mixed,
      }),
      { code: 'planning-evidence', reason: 'own-receipt', instruction: /plans\.read/ },
    );
    const rejectsNamingOpenStep = async (attemptId, body, open) => {
      const before = await plans.read(w.id, w.userId, created.id);
      await assert.rejects(
        coordinator.reportCoordinator(w.id, w.userId, await origin('plans.report'), {
          planId: created.id,
          attemptId,
          report: body,
        }),
        error => {
          assert.equal(error.code, 'attempt-mismatch');
          assert.equal(error.key, open.task);
          assert.ok(error.instruction.includes(open.attemptId));
          return true;
        },
      );
      assert.deepEqual(await plans.read(w.id, w.userId, created.id), before);
    };
    await rejectsNamingOpenStep(randomUUID(), report(checked), resumedClaim);
    await rejectsNamingOpenStep(claimed.attemptId, report(checked), resumedClaim);
    const reportOrigin = await origin('plans.report');
    const submitted = { planId: created.id, attemptId: resumedClaim.attemptId, report: report(checked) };
    const accepted = await coordinator.reportCoordinator(w.id, w.userId, reportOrigin, submitted);
    assert.deepEqual(await coordinator.reportCoordinator(w.id, w.userId, reportOrigin, submitted), accepted);
    view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.tasks.find(task => task.key === 'setup').state, 'completed');
    assert.equal(view.lifecycle, 'active', 'a deliverable is not final verification');
    await t.test('changed GitHub evidence is omitted only for an independent turn', async () => {
      const next = { ...fence, turnId: randomUUID() };
      const nextMessage = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_conversation_messages')} (id,conversation_id,sequence,author_kind,membership_id) VALUES ($1,$2,2,'human',$3)`,
        [nextMessage, chatId, w.membershipId],
      );
      await db.platform.query(
        `INSERT INTO ${table('tf_conversation_turns')} (id,conversation_id,source_message_id,accepted_sequence,responder,status)
         VALUES ($1,$2,$3,2,'reverse-text-v1','queued')`,
        [next.turnId, chatId, nextMessage],
      );
      const context = (turn, failure) =>
        runtime.transaction(w.id, coordinator.compatibility, tx =>
          coordinatorContext(
            {
              ...tx,
              client: {
                query: (sql, args) => {
                  if (failure && sql.includes('SELECT c.id,c.tool,c.status,s.sources,s.output')) throw failure;
                  return tx.client.query(sql, args);
                },
              },
            },
            turn,
          ),
        );
      try {
        assert.match(await context(next), /Existing saved plan/);
        const changed = new GitHubSourceDenied('source-changed');
        assert.equal(await context(next, changed), null);
        await assert.rejects(context(fence, changed), error => error === changed);
        const revoked = new GitHubSourceDenied('source-access-revoked');
        await assert.rejects(context(next, revoked), error => error === revoked);
      } finally {
        await db.platform.query(`DELETE FROM ${table('tf_conversation_turns')} WHERE id=$1`, [next.turnId]);
        await db.platform.query(`DELETE FROM ${table('tf_conversation_messages')} WHERE id=$1`, [nextMessage]);
      }
    });
    const verify = await coordinator.claimCoordinator(w.id, w.userId, await origin('plans.claim'), {
      planId: created.id,
      task: 'verify',
      expectedVersion: view.version,
    });
    const finalEvidence = await receipt('agents.read', { active: true });
    await assert.rejects(
      coordinator.reportCoordinator(w.id, w.userId, await origin('plans.report'), {
        planId: created.id,
        attemptId: verify.attemptId,
        report: report(finalEvidence),
      }),
      /planning-evidence/,
    );
    const finalReport = {
      planId: created.id,
      attemptId: randomUUID(),
      report: {
        ...report(finalEvidence),
        requirements: [{ key: 'active', outcome: 'passed', evidence: [finalEvidence] }],
      },
    };
    await rejectsNamingOpenStep(finalReport.attemptId, finalReport.report, verify);
    await db.platform.query(
      `UPDATE ${table('tf_conversation_execution_steps')} SET plan_attempt_id=$1 WHERE call_id=$2`,
      [verify.attemptId, finalEvidence.callId],
    );
    await rejectsNamingOpenStep(resumedClaim.attemptId, finalReport.report, verify);
    const finalOrigin = await origin('plans.report');
    const completed = await coordinator.reportCoordinator(w.id, w.userId, finalOrigin, finalReport);
    assert.equal(completed.attemptId, verify.attemptId);
    assert.equal(completed.lifecycle, 'completed');
    assert.deepEqual(await coordinator.reportCoordinator(w.id, w.userId, finalOrigin, finalReport), completed);
    view = await plans.read(w.id, w.userId, created.id);
    assert.equal(view.lifecycle, 'completed');
    assert.equal(view.counts.completed, 2);
    assert.equal(view.tasks.find(task => task.key === 'verify').report.requirements[0].key, 'active');
    assert.equal(
      (
        await db.platform.query(
          `SELECT count(*)::integer AS count FROM ${table('tf_agent_plan_attempts')} WHERE plan_id=$1 AND report->>'outcome'='passed'`,
          [created.id],
        )
      ).rows[0].count,
      2,
    );
    await t.test('a plan opens without a report whose source the reader lost, and never shows its text', async () => {
      assert.deepEqual(await plans.readRedacted(w.id, w.userId, created.id), view);
      const setSources = sources =>
        db.platform.query(`UPDATE ${table('tf_conversation_execution_steps')} SET sources=$2 WHERE call_id=$1`, [
          checked.callId,
          JSON.stringify(sources),
        ]);
      const setReason = (key, state, reason) =>
        db.platform.query(`UPDATE ${table('tf_agent_plan_tasks')} SET state=$3,reason=$4 WHERE plan_id=$1 AND key=$2`, [
          created.id,
          key,
          state,
          reason,
        ]);
      await setSources([{ kind: 'table', tableId: randomUUID() }]);
      await setReason('setup', 'failed', 'Agent is active.');
      await setReason('verify', 'blocked', 'Waiting on "Setup", which failed: Agent is active.');
      try {
        await assert.rejects(plans.read(w.id, w.userId, created.id), AccessDenied);
        const opened = await plans.readRedacted(w.id, w.userId, created.id);
        const setup = opened.tasks.find(task => task.key === 'setup');
        const verify = opened.tasks.find(task => task.key === 'verify');
        assert.equal(setup.report, null);
        assert.equal(setup.reportHidden, true);
        assert.equal(setup.reportOutcome, 'passed');
        assert.equal(verify.reportHidden, false);
        assert.equal(verify.report.outcome, 'passed');
        assert.equal(setup.reason, null);
        assert.match(verify.reason, /^Waiting on .+, which failed\.$/);
        const unavailable = new SourceAuthorizationUnavailable();
        const failing = {
          ...runtime,
          transaction: (id, compatibility, operation) =>
            runtime.transaction(id, compatibility, tx =>
              operation({
                ...tx,
                client: {
                  query: (sql, args) => {
                    if (sql.includes('SELECT c.id,c.tool,c.status,s.sources,s.output')) throw unavailable;
                    return tx.client.query(sql, args);
                  },
                },
              }),
            ),
        };
        await assert.rejects(
          createAgentPlans(failing).readRedacted(w.id, w.userId, created.id),
          error => error === unavailable,
          'an unfinished access check is not reported as hidden work',
        );
      } finally {
        await setSources([]);
        await setReason('setup', 'completed', null);
        await setReason('verify', 'completed', null);
      }
    });

    const partial = await plans.create(
      w.id,
      w.userId,
      chatId,
      randomUUID(),
      {
        title: 'Independent work with a blocked successor',
        planning: {
          requirements: [
            { key: 'setup', description: 'Complete all tasks', tasks: ['independent', 'blocked', 'repair'] },
          ],
          prerequisites: [
            {
              key: 'access',
              title: 'Integration access',
              status: 'blocked',
              reason: 'Access denied.',
              tasks: ['blocked'],
              evidence: [denied],
            },
          ],
          verificationTask: 'verify',
        },
        tasks: [
          {
            key: 'independent',
            title: 'Read accessible inventory',
            criteria: ['Inventory checked'],
            assignee: { kind: 'coordinator' },
          },
          {
            key: 'blocked',
            title: 'Read restricted inventory',
            criteria: ['Restricted inventory checked'],
            assignee: { kind: 'coordinator' },
          },
          {
            key: 'repair',
            title: 'Check a failing setup',
            criteria: ['Setup works'],
            assignee: { kind: 'coordinator' },
          },
          {
            key: 'verify',
            title: 'Verify all',
            criteria: ['Request met'],
            dependsOn: ['independent', 'blocked', 'repair'],
            assignee: { kind: 'coordinator' },
          },
        ],
      },
      turnId,
    );
    const independent = await coordinator.claimCoordinator(w.id, w.userId, await origin('plans.claim'), {
      planId: partial.id,
      task: 'independent',
      expectedVersion: partial.version,
    });
    await coordinator.reportCoordinator(w.id, w.userId, await origin('plans.report'), {
      planId: partial.id,
      attemptId: independent.attemptId,
      report: report(await receipt('tables.list', { items: [] })),
    });
    const partialView = await plans.read(w.id, w.userId, partial.id);
    assert.equal(
      partialView.tasks.find(task => task.key === 'independent').state,
      'completed',
      'an unrelated denied prerequisite cannot reject checked work',
    );
    assert.equal(partialView.tasks.find(task => task.key === 'blocked').state, 'blocked');
    assert.notEqual(partialView.lifecycle, 'completed');
    let repairVersion = partialView.version;
    for (let retry = 0; retry < 3; retry++) {
      const claim = await coordinator.claimCoordinator(w.id, w.userId, await origin('plans.claim'), {
        planId: partial.id,
        task: 'repair',
        expectedVersion: repairVersion,
      });
      const failed = await coordinator.reportCoordinator(w.id, w.userId, await origin('plans.report'), {
        planId: partial.id,
        attemptId: claim.attemptId,
        report: { outcome: 'failed', summary: 'The required setup check failed.', checks: [] },
      });
      const reset = await plans.update(w.id, w.userId, partial.id, randomUUID(), {
        expectedVersion: failed.version,
        mutations: [{ op: 'retry', key: 'repair' }],
      });
      repairVersion = reset.version;
    }
    await assert.rejects(
      coordinator.claimCoordinator(w.id, w.userId, await origin('plans.claim'), {
        planId: partial.id,
        task: 'repair',
        expectedVersion: repairVersion,
      }),
      /invalid-transition/,
    );
    assert.deepEqual(
      (await plans.read(w.id, w.userId, partial.id)).planning.requirements,
      partialView.planning.requirements,
      'bounded repair never weakens the original requirement',
    );
  },
);

test(
  'a planning plan whose owning reply ended pauses for attention and explains every blocked task',
  { timeout: 60000 },
  async t => {
    const db = await fixture();
    let runtime;
    t.after(async () => {
      await runtime?.close();
      await db.close();
    });
    await loadPlatformBaseline(db.platform);
    const w = await db.create(await workspaceTableMigrations());
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 20,
      resolveCredential: async () => ({ workspaceId: w.id, generation: 1, connectionString: db.login(w) }),
    });
    const table = name => `"${w.names.schema}".${name}`;
    const chatId = randomUUID(),
      turnId = randomUUID(),
      messageId = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_conversations')} (id,owner_user_id,owner_membership_id) VALUES ($1,$2,$3)`,
      [chatId, w.userId, w.membershipId],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_conversation_messages')} (id,conversation_id,sequence,author_kind,membership_id) VALUES ($1,$2,1,'human',$3)`,
      [messageId, chatId, w.membershipId],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_conversation_turns')} (id,conversation_id,source_message_id,accepted_sequence,responder,status,attempt_epoch,lease_until)
    VALUES ($1,$2,$3,1,'reverse-text-v1','processing',1,clock_timestamp()+interval '60 seconds')`,
      [turnId, chatId, messageId],
    );
    const plans = createAgentPlans(runtime),
      scheduler = createPlanRuntime(runtime);
    const created = await plans.create(
      w.id,
      w.userId,
      chatId,
      randomUUID(),
      {
        title: 'Alert triage agent',
        planning: {
          requirements: [
            { key: 'agent', description: 'An alert triage agent', tasks: ['draft-agent'] },
            { key: 'report', description: 'A digest of new alerts', tasks: ['digest'] },
          ],
          prerequisites: [
            {
              key: 'slack',
              title: 'Slack channel can be resolved',
              status: 'blocked',
              evidence: [],
              reason: 'Slack is not connected.',
              tasks: ['draft-agent'],
            },
            {
              key: 'history',
              title: 'Past alerts are readable',
              status: 'unknown',
              evidence: [],
              reason: 'The digest can start from new alerts only.',
              tasks: ['digest'],
              optional: true,
            },
          ],
          verificationTask: 'verify-setup',
        },
        tasks: [
          {
            key: 'draft-agent',
            title: 'Draft the agent',
            criteria: ['Agent draft exists'],
            assignee: { kind: 'coordinator' },
          },
          { key: 'digest', title: 'Write the digest', criteria: ['Digest exists'], assignee: { kind: 'coordinator' } },
          {
            key: 'verify-setup',
            title: 'Verify setup',
            criteria: ['All requirements met'],
            dependsOn: ['draft-agent', 'digest'],
            assignee: { kind: 'coordinator' },
          },
        ],
      },
      turnId,
    );
    const read = () => plans.read(w.id, w.userId, created.id);
    const view = await read();
    const task = key => view.tasks.find(item => item.key === key);
    assert.equal(view.lifecycle, 'active');
    assert.equal(task('draft-agent').state, 'blocked');
    assert.match(task('draft-agent').reason, /Slack channel can be resolved: Slack is not connected\./);
    assert.equal(task('digest').state, 'ready', 'an unresolved optional check does not block its task');
    assert.equal(task('verify-setup').state, 'blocked');
    assert.match(task('verify-setup').reason, /^Waiting on "Draft the agent", which is blocked: /);

    await db.platform.query(
      `UPDATE ${table('tf_agent_plan_tasks')} SET reason=NULL WHERE plan_id=$1 AND key='verify-setup'`,
      [created.id],
    );
    assert.match(
      (await read()).tasks.find(item => item.key === 'verify-setup').reason,
      /^Waiting on "Draft the agent", which is blocked: /,
    );

    await scheduler.step(w.id, created.id);
    assert.equal((await read()).lifecycle, 'active', 'a live owning reply keeps the plan running');
    const recovery = async () => (await scheduler.due(w.id)).find(due => due.id === created.id);
    assert.equal((await recovery()).liveOwners, 1, 'recovery sees the live owning reply');
    await db.platform.query(
      `UPDATE ${table('tf_conversation_turns')} SET status='queued',lease_until=NULL,error_code='transient-failure',retry_at=clock_timestamp()+interval '1 minute' WHERE id=$1`,
      [turnId],
    );
    await scheduler.step(w.id, created.id);
    assert.equal((await read()).lifecycle, 'active', 'a reply waiting for its automatic retry still owns the plan');

    await db.platform.query(
      `UPDATE ${table('tf_conversation_turns')} SET status='failed',lease_until=NULL,error_code='attempts-exhausted' WHERE id=$1`,
      [turnId],
    );
    assert.equal(
      (await recovery())?.liveOwners,
      0,
      'recovery still visits the orphaned plan and sees its owners ended, so a backed-off plan wakes at once',
    );
    assert.equal((await scheduler.step(w.id, created.id)).kind, 'terminal');
    const paused = await read();
    assert.equal(paused.lifecycle, 'paused');
    assert.equal(paused.pause, 'progress');
    const lifecycle = (
      await db.platform.query(
        `SELECT changes FROM ${table('tf_agent_plan_events')} WHERE plan_id=$1 ORDER BY version`,
        [created.id],
      )
    ).rows
      .flatMap(row => row.changes)
      .filter(change => change.op === 'lifecycle');
    assert.deepEqual(lifecycle, [{ op: 'lifecycle', to: 'paused', reason: 'progress', cause: 'owner-ended' }]);
    assert.ok(
      !(await scheduler.due(w.id)).some(due => due.id === created.id),
      'a paused plan leaves the recovery queue',
    );

    const conversations = createConversations(runtime, undefined, { retryTurn: resumeOwnerEndedPlans });
    let epoch = 1;
    const claim = async () => {
      epoch += 1;
      await db.platform.query(
        `UPDATE ${table('tf_conversation_turns')} SET status='processing',attempt_epoch=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1`,
        [turnId, epoch],
      );
      const { generation } = (
        await db.platform.query(`SELECT generation FROM ${table('tf_conversation_turns')} WHERE id=$1`, [turnId])
      ).rows[0];
      return { workspaceId: w.id, conversationId: chatId, turnId, generation, epoch };
    };
    const admit = async fence =>
      runtime.transaction(w.id, scheduler.compatibility, tx => coordinatorAdmission(tx, fence, {}));
    await assert.rejects(admit(await claim()), AccessDenied, 'a paused plan admits no model call');
    const fail = () =>
      db.platform.query(
        `UPDATE ${table('tf_conversation_turns')} SET status='failed',lease_until=NULL,error_code='attempts-exhausted' WHERE id=$1`,
        [turnId],
      );
    const retry = async () => {
      const { generation } = (
        await db.platform.query(`SELECT generation FROM ${table('tf_conversation_turns')} WHERE id=$1`, [turnId])
      ).rows[0];
      return conversations.retry(w.id, w.userId, chatId, turnId, {
        commandId: randomUUID(),
        expectedGeneration: generation,
      });
    };
    await fail();
    assert.equal((await retry()).status, 'queued');
    const resumed = await read();
    assert.equal(resumed.lifecycle, 'active');
    assert.equal(resumed.version, paused.version + 1);
    assert.equal(await admit(await claim()), null, 'the retried reply is admitted again');

    await plans.control(w.id, w.userId, created.id, {
      requestId: randomUUID(),
      expectedVersion: (await read()).version,
      action: 'pause',
    });
    await fail();
    await retry();
    assert.equal((await read()).lifecycle, 'paused');
    assert.equal((await read()).pause, 'starter');
  },
);

test('archive continuation retires a failed read only with a matching durable decision', async t => {
  const db = await fixture();
  t.after(() => db.close());
  await loadPlatformBaseline(db.platform);
  const w = await db.create(await workspaceTableMigrations());
  const runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async () => ({ workspaceId: w.id, generation: 1, connectionString: db.login(w) }),
  });
  t.after(() => runtime.close());
  for (const scenario of ['completed list', 'later call', 'new generation', 'unrelated failure', 'blocked list']) {
    await t.test(scenario, () => archiveScenario(scenario, db, w, runtime));
  }
});

test('a live reply releases approved archive steps and keeps undecided or declined ones waiting', async t => {
  const db = await fixture();
  t.after(() => db.close());
  await loadPlatformBaseline(db.platform);
  const w = await db.create(await workspaceTableMigrations());
  const runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async () => ({ workspaceId: w.id, generation: 1, connectionString: db.login(w) }),
  });
  t.after(() => runtime.close());
  const table = name => `"${w.names.schema}".${name}`;
  const query = (sql, args) => db.platform.query(sql, args);
  const conversations = createConversations(runtime);
  const plans = createAgentPlans(runtime);
  const coordinator = createPlanRuntime(runtime);

  async function waitingPlan(keys, prerequisites = []) {
    const chatId = randomUUID();
    await conversations.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    let { turnId } = await conversations.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Archive the agents after review.' }],
    });
    await query(
      `UPDATE ${table('tf_conversation_turns')} SET status='processing',attempt_epoch=1,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1`,
      [turnId],
    );
    const task = key => ({ key, title: `Step ${key}`, criteria: ['Archived'], assignee: { kind: 'coordinator' } });
    const plan = await plans.create(
      w.id,
      w.userId,
      chatId,
      randomUUID(),
      {
        title: 'Archive agents',
        budget: { toolCalls: 100, activeMilliseconds: 60000, credits: 10 },
        planning: {
          requirements: [{ key: 'archived', description: 'Agents archived', tasks: keys }],
          prerequisites,
          verificationTask: 'verify',
        },
        tasks: [...keys.map(task), { ...task('verify'), dependsOn: keys }],
      },
      turnId,
    );
    let sequence = 0;
    const fence = { workspaceId: w.id, conversationId: chatId, turnId, generation: 0, epoch: 1 };
    const record = async tool => {
      const callId = randomUUID();
      await query(
        `INSERT INTO ${table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,$4,$5,'completed')`,
        [callId, chatId, turnId, ++sequence, tool],
      );
      await query(
        `INSERT INTO ${table('tf_conversation_execution_steps')} (call_id,turn_id,call,sources,output) VALUES ($1,$2,$3,'[]',$4)`,
        [callId, turnId, { tool }, { result: { status: 'review-required' }, sources: [] }],
      );
      return { conversationId: chatId, turnId, generation: 0, epoch: 1, callId };
    };
    const read = () => plans.read(w.id, w.userId, plan.id);
    const card = async attemptId => {
      const { callId } = await record('agents.archive');
      const agentId = randomUUID();
      await query(`UPDATE ${table('tf_conversation_execution_steps')} SET plan_attempt_id=$2 WHERE call_id=$1`, [
        callId,
        attemptId,
      ]);
      await query(
        `INSERT INTO ${table('tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources) VALUES ($1,$2,$3,$4,$5,$6,$7,'[]')`,
        [
          callId,
          chatId,
          turnId,
          w.membershipId,
          w.userId,
          { kind: 'agent-archive', targetId: callId, input: { agents: [{ id: agentId, name: 'Helper' }] } },
          'a'.repeat(64),
        ],
      );
      return { callId, agentId };
    };
    const propose = async (key, cards = 1) => {
      const claim = await coordinator.claimCoordinator(w.id, w.userId, await record('plans.claim'), {
        planId: plan.id,
        task: key,
        expectedVersion: (await read()).version,
      });
      const made = [];
      for (let index = 0; index < cards; index += 1) made.push(await card(claim.attemptId));
      await coordinator.reportCoordinator(w.id, w.userId, await record('plans.report'), {
        planId: plan.id,
        attemptId: claim.attemptId,
        report: {
          outcome: 'waiting-approval',
          summary: 'Waiting for archive approval.',
          checks: [
            {
              criterion: 0,
              outcome: 'waiting-approval',
              evidence: made.map(({ callId }) => ({ callId, summary: 'Pending archive.' })),
            },
          ],
        },
      });
      return made;
    };
    const decide = ({ callId, agentId }, approved) =>
      query(
        `INSERT INTO ${table('tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome) VALUES ($1,$2,$3,'{}',$4)`,
        [
          callId,
          w.membershipId,
          randomUUID(),
          approved ? { kind: 'agent-archive', agentIds: [agentId] } : { kind: 'dismissed' },
        ],
      );
    const context = () => runtime.transaction(w.id, coordinator.compatibility, tx => coordinatorContext(tx, fence));
    const finish = () => runtime.transaction(w.id, coordinator.compatibility, tx => continueCoordinator(tx, fence));
    const settleSlice = () =>
      query(`UPDATE ${table('tf_conversation_turns')} SET planning_sequence=$2 WHERE id=$1`, [turnId, sequence]);
    const states = async () => Object.fromEntries((await read()).tasks.map(task => [task.key, task.state]));
    const update = async mutations =>
      plans.update(
        w.id,
        w.userId,
        plan.id,
        randomUUID(),
        { expectedVersion: (await read()).version, mutations },
        undefined,
        turnId,
      );
    const claim = async key => {
      const work = await record('plans.claim');
      const result = await coordinator.claimCoordinator(w.id, w.userId, work, {
        planId: plan.id,
        task: key,
        expectedVersion: (await read()).version,
      });
      await query(`UPDATE ${table('tf_conversation_execution_steps')} SET output=$2 WHERE call_id=$1`, [
        work.callId,
        { result, sources: [] },
      ]);
      return result;
    };
    const report = async (attemptId, outcome, requirement = undefined) => {
      const { callId } = await record('agents.list');
      const evidence = [{ callId, summary: 'Fresh read.' }];
      await coordinator.reportCoordinator(w.id, w.userId, await record('plans.report'), {
        planId: plan.id,
        attemptId,
        report: {
          outcome,
          summary: `Step ${outcome}.`,
          checks: [{ criterion: 0, outcome, evidence }],
          ...(requirement ? { requirements: [{ key: 'archived', outcome: requirement, evidence }] } : {}),
        },
      });
    };
    const admit = input =>
      runtime.transaction(w.id, coordinator.compatibility, tx => coordinatorAdmission(tx, fence, input));
    const lifecycle = value =>
      query(`UPDATE ${table('tf_agent_plans')} SET lifecycle=$2 WHERE id=$1`, [plan.id, value]);
    const step = (wakeReply = undefined) => coordinator.step(w.id, plan.id, undefined, wakeReply);
    const turn = async () =>
      (
        await query(
          `SELECT t.status,t.generation,(SELECT count(*)::integer FROM ${table('tf_conversation_outbox')} o WHERE o.turn_id=t.id AND o.generation>0) AS replays FROM ${table('tf_conversation_turns')} t WHERE t.id=$1`,
          [turnId],
        )
      ).rows[0];
    const reply = async text => {
      const responseId = randomUUID();
      await query(
        `WITH next AS (UPDATE ${table('tf_conversations')} SET next_message_sequence=next_message_sequence+1 WHERE id=$2 RETURNING next_message_sequence-1 AS sequence)
         INSERT INTO ${table('tf_conversation_messages')}(id,conversation_id,sequence,author_kind) SELECT $1,$2,sequence,'assistant' FROM next`,
        [responseId, chatId],
      );
      await query(
        `UPDATE ${table('tf_conversation_turns')} SET status='completed',lease_until=NULL,response_message_id=$2 WHERE id=$1`,
        [turnId, responseId],
      );
      ({ turnId } = await conversations.send(w.id, w.userId, chatId, {
        commandId: randomUUID(),
        messageId: randomUUID(),
        parts: [{ kind: 'text', text }],
      }));
      fence.turnId = turnId;
      await query(
        `UPDATE ${table('tf_conversation_turns')} SET status='processing',attempt_epoch=1,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1`,
        [turnId],
      );
    };
    const wakeable = idle => activeChatPlans(runtime, w.id, { chatId }, { idle });
    const wait = () =>
      runtime.transaction(w.id, coordinator.compatibility, tx => wakePlanWait(tx, { id: plan.id, chatId }));
    return {
      planId: plan.id,
      chatId,
      turn,
      wakeable,
      wait,
      propose,
      decide,
      context,
      finish,
      settleSlice,
      states,
      read,
      record,
      turnId,
      update,
      claim,
      report,
      admit,
      lifecycle,
      step,
      reply,
    };
  }

  await t.test('a step can wait for the person through many replies, then finish once they answer', async () => {
    const run = await waitingPlan(['one']);
    for (const text of ['Here is something else.', 'Still looking.', 'One moment.', 'Not yet.', 'Here is the file.']) {
      await run.report((await run.claim('one')).attemptId, 'waiting-input');
      assert.deepEqual(await run.states(), { one: 'waiting-input', verify: 'pending' });
      await assert.rejects(run.claim('one'), { code: 'answer-required' });
      assert.deepEqual(await run.finish(), { kind: 'complete' });
      await run.reply(text);
      await run.step();
      assert.equal((await run.read()).lifecycle, 'active');
      assert.match(await run.context(), /Steps waiting for the person: one\./);
    }
    await run.report((await run.claim('one')).attemptId, 'passed');
    await run.report((await run.claim('verify')).attemptId, 'passed', 'passed');
    assert.equal((await run.read()).lifecycle, 'completed');
  });

  await t.test('an answer resumes a paused plan before its waiting step is claimed again', async () => {
    const run = await waitingPlan(['one']);
    await run.report((await run.claim('one')).attemptId, 'waiting-input');
    await run.reply('Here is the file.');
    await run.lifecycle('paused');
    await query(`UPDATE ${table('tf_agent_plans')} SET version=version+1 WHERE id=$1`, [run.planId]);
    await query(
      `INSERT INTO ${table('tf_agent_plan_events')} (plan_id,version,actor,kind,changes) SELECT id,version,'runtime','advanced',$2 FROM ${table('tf_agent_plans')} WHERE id=$1`,
      [run.planId, JSON.stringify([{ op: 'lifecycle', to: 'paused', reason: 'progress' }])],
    );
    assert.match(await run.context(), /resume with plans\.start, then claim that step again/);
    await assert.rejects(run.claim('one'));
    const { callId, turnId } = await run.record('plans.start');
    await plans.control(
      w.id,
      w.userId,
      run.planId,
      { requestId: callId, expectedVersion: (await run.read()).version, action: 'start' },
      turnId,
    );
    await run.report((await run.claim('one')).attemptId, 'passed');
    assert.equal((await run.states()).one, 'completed');
  });

  await t.test('a plan finishes without a step the person chose to skip', async () => {
    const run = await waitingPlan(['one', 'two']);
    await run.report((await run.claim('one')).attemptId, 'passed');
    await run.report((await run.claim('two')).attemptId, 'blocked');
    assert.equal((await run.states()).verify, 'blocked');
    await run.update([{ op: 'cancel', key: 'two', reason: 'The person chose to finish without it.' }]);
    assert.deepEqual(await run.states(), { one: 'completed', two: 'cancelled', verify: 'ready' });
    await run.step();
    assert.equal((await run.read()).lifecycle, 'active');
    await run.report((await run.claim('verify')).attemptId, 'passed', 'blocked');
    const done = await run.read();
    assert.equal(done.lifecycle, 'completed');
    assert.equal(done.counts.cancelled, 1);
  });

  await t.test('a plan finishes without a skipped step whose prerequisite was never met', async () => {
    const run = await waitingPlan(
      ['one', 'two'],
      [
        {
          key: 'token',
          title: 'Report token',
          status: 'blocked',
          reason: 'No token was given.',
          userInput: true,
          evidence: [],
          tasks: ['two', 'verify'],
        },
      ],
    );
    await run.report((await run.claim('one')).attemptId, 'passed');
    assert.deepEqual(await run.states(), { one: 'completed', two: 'blocked', verify: 'blocked' });
    await run.lifecycle('paused');
    assert.match((await run.finish()).text, /Reply in this chat with:\n- Report token/);
    assert.match(await run.context(), /unresolved userInput check/);
    await run.lifecycle('active');
    await run.update([{ op: 'cancel', key: 'two', reason: 'The person chose to finish without it.' }]);
    await run.lifecycle('paused');
    assert.doesNotMatch((await run.finish()).text, /Report token/);
    assert.doesNotMatch(await run.context(), /unresolved userInput check/);
    await run.lifecycle('active');
    await run.step();
    await run.report((await run.claim('verify')).attemptId, 'passed', 'blocked');
    assert.equal((await run.read()).lifecycle, 'completed');
  });

  await t.test('skipping a running step closes its claim without stopping the reply', async () => {
    const run = await waitingPlan(['one', 'two']);
    await run.report((await run.claim('one')).attemptId, 'passed');
    await run.claim('two');
    await run.update([{ op: 'cancel', key: 'two', reason: 'The person chose to finish without it.' }]);
    assert.equal(await run.admit({ tool: 'agents.list' }), null);
    await run.claim('verify');
    assert.equal((await run.states()).verify, 'running');
  });

  await t.test('work left waiting only on a skipped step keeps the plan open for repair', async () => {
    const run = await waitingPlan(['one', 'two', 'three']);
    await run.update([{ op: 'depend', key: 'three', on: 'two' }]);
    await run.report((await run.claim('one')).attemptId, 'passed');
    await run.update([{ op: 'cancel', key: 'two', reason: 'The person chose to finish without it.' }]);
    await run.step();
    assert.equal((await run.read()).lifecycle, 'active');
    await run.update([{ op: 'cancel', key: 'three', reason: 'It depended on the skipped step.' }]);
    assert.equal((await run.states()).verify, 'ready');
  });

  await t.test('a reply can still finish after its plan failed, but cannot change anything', async () => {
    const run = await waitingPlan(['one']);
    await run.report((await run.claim('one')).attemptId, 'blocked');
    await run.lifecycle('failed');
    assert.equal(await run.admit({}), null);
    assert.equal(await run.admit({ tool: 'agents.list' }), null);
    await assert.rejects(run.admit({ tool: 'agents.archive', requiresClaim: true }), error => {
      assert.equal(error.failure?.category, 'Conflict');
      assert.equal(error.failure?.error, 'plan-ended');
      return true;
    });
    for (const stopped of ['paused', 'stopped']) {
      await run.lifecycle(stopped);
      await assert.rejects(run.admit({}), AccessDenied);
    }
  });

  await t.test('a failed step gets one repair slice, then the plan pauses', async () => {
    const run = await waitingPlan(['one', 'two']);
    await run.report((await run.claim('one')).attemptId, 'passed');
    await run.report((await run.claim('two')).attemptId, 'blocked');
    assert.deepEqual(await run.finish(), { kind: 'continue' });
    await query(
      `UPDATE ${table('tf_conversation_turns')} SET status='processing',generation=0,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1`,
      [run.turnId],
    );
    await run.record('agents.list');
    const ended = await run.finish();
    assert.equal(ended.kind, 'complete');
    assert.equal((await run.read()).lifecycle, 'paused');
  });

  await t.test('approved steps become ready, and a reply that only reads them continues', async () => {
    const run = await waitingPlan(['one', 'two']);
    const [one] = await run.propose('one');
    const [two] = await run.propose('two');
    await run.settleSlice();
    await run.context();
    assert.deepEqual(await run.states(), {
      one: 'waiting-approval',
      two: 'waiting-approval',
      verify: 'pending',
    });
    await run.decide(one, true);
    await run.decide(two, true);
    const before = (await run.read()).version;
    const note = await run.context();
    assert.deepEqual(await run.states(), { one: 'ready', two: 'ready', verify: 'pending' });
    assert.match(note, new RegExp(one.agentId));
    assert.match(note, new RegExp(two.agentId));
    assert.match(note, /Never archive again/);
    assert.match(note, new RegExp(`"version":${before + 1}\\b`));
    assert.match(await run.context(), new RegExp(one.agentId));
    assert.equal((await run.read()).version, before + 1);
    await run.record('agents.list');
    assert.deepEqual(await run.finish(), { kind: 'continue' });
    assert.equal((await run.read()).lifecycle, 'active');
  });

  await t.test('one approved step continues while another card is still open', async () => {
    const run = await waitingPlan(['one', 'two']);
    const [one] = await run.propose('one');
    await run.propose('two');
    await run.settleSlice();
    await run.decide(one, true);
    await run.context();
    assert.deepEqual(await run.states(), { one: 'ready', two: 'waiting-approval', verify: 'pending' });
    assert.deepEqual(await run.finish(), { kind: 'continue' });
    assert.equal((await run.read()).lifecycle, 'active');
    const turn = await query(`SELECT status FROM ${table('tf_conversation_turns')} WHERE id=$1`, [run.turnId]);
    assert.equal(turn.rows[0].status, 'waiting');
  });

  for (const [name, open] of [
    ['the last approval', false],
    ['one approval, with another card open,', true],
  ] as const)
    await t.test(`${name} during a running reply releases its step when the reply ends`, async () => {
      const run = await waitingPlan(['one', 'two']);
      const [one] = await run.propose('one');
      const [two] = await run.propose('two');
      await run.settleSlice();
      await run.context();
      await run.decide(one, true);
      if (!open) await run.decide(two, true);
      assert.deepEqual(await run.finish(), { kind: 'continue' });
      assert.deepEqual(await run.states(), {
        one: 'ready',
        two: open ? 'waiting-approval' : 'ready',
        verify: 'pending',
      });
      assert.equal((await run.read()).lifecycle, 'active');
      const turn = await query(`SELECT status FROM ${table('tf_conversation_turns')} WHERE id=$1`, [run.turnId]);
      assert.equal(turn.rows[0].status, 'queued');
    });

  await t.test('a reply parked on open cards stays parked until a card is decided', async () => {
    const run = await waitingPlan(['one', 'two']);
    const [one] = await run.propose('one');
    await run.propose('two');
    assert.deepEqual(await run.finish(), { kind: 'continue' });
    const parked = { status: 'waiting', generation: 0, replays: 0 };
    assert.deepEqual(await run.turn(), parked);
    assert.deepEqual(await run.wakeable(true), []);
    assert.deepEqual(await run.wakeable(false), [run.planId]);
    await run.step();
    await run.step();
    assert.deepEqual(await run.turn(), parked);
    assert.equal((await run.read()).lifecycle, 'active');
    await run.decide(one, false);
    await run.wait();
    assert.deepEqual(await run.turn(), { status: 'queued', generation: 1, replays: 1 });
  });

  await t.test('a failed worker step still wakes a reply that also has an open card', async () => {
    const run = await waitingPlan(['one', 'two']);
    await run.propose('one');
    assert.deepEqual(await run.finish(), { kind: 'continue' });
    await query(
      `UPDATE ${table('tf_agent_plan_tasks')} SET coordinator=false,state='failed' WHERE plan_id=$1 AND key='two'`,
      [run.planId],
    );
    await run.step();
    assert.equal((await run.turn()).status, 'queued');
  });

  await t.test('a step that queues a reply starts that reply', async () => {
    const run = await waitingPlan(['one']);
    const [one] = await run.propose('one');
    await query(`UPDATE ${table('tf_conversation_turns')} SET status='cancelled',lease_until=NULL WHERE id=$1`, [
      run.turnId,
    ]);
    await run.decide(one, true);
    const started = [];
    await run.step(async (workspaceId, chatId) => {
      const queued = await query(
        `SELECT 1 FROM ${table('tf_conversation_turns')} WHERE conversation_id=$1 AND status='queued'`,
        [chatId],
      );
      started.push({ workspaceId, chatId, queued: queued.rowCount });
    });
    assert.deepEqual(await run.states(), { one: 'ready', verify: 'pending' });
    assert.deepEqual(started, [{ workspaceId: w.id, chatId: run.chatId, queued: 1 }]);
  });

  await t.test('a table change finds the active plan in its chat', async () => {
    const run = await waitingPlan(['one']);
    const other = await waitingPlan(['one']);
    const proposalId = randomUUID();
    const digest = 'a'.repeat(64);
    await query(
      `INSERT INTO ${table('tf_table_proposals')} (id,conversation_id,turn_id,membership_id,user_id,input_digest,digest,manifest,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$6,'{"plans":[]}',clock_timestamp()+interval '1 hour')`,
      [proposalId, run.chatId, run.turnId, w.membershipId, w.userId, digest],
    );
    assert.deepEqual(await activeChatPlans(runtime, w.id, { table: proposalId }), [run.planId]);
    assert.deepEqual(await activeChatPlans(runtime, w.id, { table: randomUUID() }), []);
    await run.lifecycle('paused');
    assert.deepEqual(await activeChatPlans(runtime, w.id, { table: proposalId }), []);
    assert.deepEqual(await other.wakeable(false), [other.planId]);
  });

  await t.test('a finished reply leaves its active plan ready to wake', async () => {
    const run = await waitingPlan(['one']);
    await run.propose('one');
    await query(`UPDATE ${table('tf_conversation_turns')} SET status='cancelled',lease_until=NULL WHERE id=$1`, [
      run.turnId,
    ]);
    assert.deepEqual(await run.wakeable(true), [run.planId]);
  });

  await t.test('declined and partly decided steps are not released', async () => {
    const run = await waitingPlan(['one', 'two']);
    const [one] = await run.propose('one');
    const [first] = await run.propose('two', 2);
    await run.settleSlice();
    await run.decide(one, false);
    await run.decide(first, true);
    await run.context();
    assert.deepEqual(await run.states(), {
      one: 'waiting-approval',
      two: 'waiting-approval',
      verify: 'pending',
    });
  });

  await t.test('an old approval does not release a step that is waiting on a newer card', async () => {
    const run = await waitingPlan(['one']);
    const [old] = await run.propose('one');
    await run.decide(old, true);
    await run.propose('one');
    await run.settleSlice();
    await run.context();
    assert.equal((await run.states()).one, 'waiting-approval');
  });
});

async function archiveScenario(scenario: string, db, w, runtime) {
  const table = name => `"${w.names.schema}".${name}`;
  const conversations = createConversations(runtime);
  const chatId = randomUUID();
  await conversations.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  const { turnId } = await conversations.send(w.id, w.userId, chatId, {
    commandId: randomUUID(),
    messageId: randomUUID(),
    parts: [{ kind: 'text', text: 'Archive the agent after review.' }],
  });
  const query = (sql, args) => db.platform.query(sql, args);
  await query(
    `UPDATE ${table('tf_conversation_turns')} SET status='processing',attempt_epoch=1,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1`,
    [turnId],
  );
  const plans = createAgentPlans(runtime);
  const coordinator = createPlanRuntime(runtime);
  const plan = await plans.create(
    w.id,
    w.userId,
    chatId,
    randomUUID(),
    {
      title: 'Archive the agent',
      budget: { toolCalls: 20, activeMilliseconds: 60000, credits: 10 },
      planning: {
        requirements: [{ key: 'archived', description: 'Agent archived', tasks: ['archive'] }],
        prerequisites: [],
        verificationTask: 'verify',
      },
      tasks: [
        { key: 'archive', title: 'Archive agent', criteria: ['Archived'], assignee: { kind: 'coordinator' } },
        {
          key: 'verify',
          title: 'Verify archive',
          criteria: ['No longer active'],
          dependsOn: ['archive'],
          assignee: { kind: 'coordinator' },
        },
      ],
    },
    turnId,
  );
  const record = async (sequence, tool, status = 'completed') => {
    const callId = randomUUID();
    await query(
      `INSERT INTO ${table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,$4,$5,$6)`,
      [callId, chatId, turnId, sequence, tool, status],
    );
    await query(
      `INSERT INTO ${table('tf_conversation_execution_steps')} (call_id,turn_id,call,sources,output) VALUES ($1,$2,$3,'[]',$4)`,
      [callId, turnId, { tool }, { result: { status: 'review-required' }, sources: [] }],
    );
    return { conversationId: chatId, turnId, generation: 0, epoch: 1, callId };
  };
  const claim = await coordinator.claimCoordinator(w.id, w.userId, await record(1, 'plans.claim'), {
    planId: plan.id,
    task: 'archive',
    expectedVersion: 0,
  });
  const { callId } = await record(2, 'agents.archive');
  const agentId = randomUUID();
  await query(`UPDATE ${table('tf_conversation_execution_steps')} SET plan_attempt_id=$2 WHERE call_id=$1`, [
    callId,
    claim.attemptId,
  ]);
  await query(
    `INSERT INTO ${table('tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources) VALUES ($1,$2,$3,$4,$5,$6,$7,'[]')`,
    [
      callId,
      chatId,
      turnId,
      w.membershipId,
      w.userId,
      { kind: 'agent-archive', targetId: callId, input: { agents: [{ id: agentId, name: 'Helper' }] } },
      'a'.repeat(64),
    ],
  );
  await coordinator.reportCoordinator(w.id, w.userId, await record(3, 'plans.report'), {
    planId: plan.id,
    attemptId: claim.attemptId,
    report: {
      outcome: 'waiting-approval',
      summary: 'Waiting for archive approval.',
      checks: [{ criterion: 0, outcome: 'waiting-approval', evidence: [{ callId, summary: 'Pending archive.' }] }],
    },
  });
  await record(4, 'agents.list', scenario === 'completed list' ? 'completed' : 'blocked');
  if (scenario === 'later call') await record(5, 'agents.list');
  if (scenario === 'new generation')
    await query(`UPDATE ${table('tf_conversation_turns')} SET generation=generation+1 WHERE id=$1`, [turnId]);
  if (scenario === 'unrelated failure') {
    await query(`UPDATE ${table('tf_conversation_turns')} SET status='cancelled',lease_until=NULL WHERE id=$1`, [
      turnId,
    ]);
    const other = await conversations.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Another request.' }],
    });
    await query(
      `UPDATE ${table('tf_conversation_turns')} SET status='failed',error_code='transient-failure' WHERE id=$1`,
      [other.turnId],
    );
  } else {
    await query(
      `UPDATE ${table('tf_conversation_turns')} SET status='failed',plan_id=$2,lease_until=NULL,error_code='transient-failure' WHERE id=$1`,
      [turnId, plan.id],
    );
  }
  const states = async () =>
    (
      await query(
        `SELECT status FROM ${table('tf_conversation_turns')} WHERE conversation_id=$1 ORDER BY accepted_sequence`,
        [chatId],
      )
    ).rows.map(row => row.status);
  await coordinator.step(w.id, plan.id);
  const initial = scenario === 'unrelated failure' ? ['cancelled', 'failed'] : ['failed'];
  assert.deepEqual(await states(), initial);
  await query(
    `INSERT INTO ${table('tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome) VALUES ($1,$2,$3,'{}',$4)`,
    [callId, w.membershipId, randomUUID(), { kind: 'agent-archive', agentIds: [agentId] }],
  );
  await coordinator.step(w.id, plan.id);
  const expected = scenario === 'blocked list' ? ['cancelled', 'queued'] : initial;
  assert.deepEqual(await states(), expected);
  await coordinator.step(w.id, plan.id);
  assert.deepEqual(await states(), expected);
  const dispatch = await query(
    `SELECT t.plan_id,o.dispatched_at FROM ${table('tf_conversation_turns')} t
     JOIN ${table('tf_conversation_outbox')} o ON o.turn_id=t.id
     WHERE t.conversation_id=$1 AND t.status='queued'`,
    [chatId],
  );
  assert.deepEqual(dispatch.rows, scenario === 'blocked list' ? [{ plan_id: plan.id, dispatched_at: null }] : []);
}

test(
  'resuming a plan cancels its blocking failed turn so the resume reply is dispatched at the head of the queue',
  { timeout: 60000 },
  async t => {
    const db = await fixture();
    let runtime;
    t.after(async () => {
      await runtime?.close();
      await db.close();
    });
    await loadPlatformBaseline(db.platform);
    const w = await db.create(await workspaceTableMigrations());
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 20,
      resolveCredential: async () => ({ workspaceId: w.id, generation: 1, connectionString: db.login(w) }),
    });
    const table = name => `"${w.names.schema}".${name}`;
    const conversations = createConversations(runtime);
    const chatId = randomUUID();
    await conversations.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await conversations.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Route Grafana alerts to Slack.' }],
    });
    const turnId = sent.turnId;
    await db.platform.query(
      `UPDATE ${table('tf_conversation_turns')} SET status='processing',attempt_epoch=1,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1`,
      [turnId],
    );
    const plans = createAgentPlans(runtime),
      scheduler = createPlanRuntime(runtime);
    const created = await plans.create(
      w.id,
      w.userId,
      chatId,
      randomUUID(),
      {
        title: 'Grafana alerts',
        budget: { toolCalls: 2, activeMilliseconds: 60000 },
        planning: {
          requirements: [{ key: 'route', description: 'Route Grafana alerts to Slack.', tasks: ['configure'] }],
          prerequisites: [],
          verificationTask: 'verify',
        },
        tasks: [
          {
            key: 'configure',
            title: 'Configure alert notification',
            criteria: ['Workflow sends firing alerts to Slack'],
            assignee: { kind: 'coordinator' },
          },
          {
            key: 'verify',
            title: 'Verify Slack delivery',
            criteria: ['Test alert reaches Slack'],
            dependsOn: ['configure'],
            assignee: { kind: 'coordinator' },
          },
        ],
      },
      turnId,
    );
    await db.platform.query(
      `UPDATE ${table('tf_conversation_turns')} SET status='failed',lease_until=NULL,error_code='plan-budget' WHERE id=$1`,
      [turnId],
    );
    await scheduler.step(w.id, created.id);
    const paused = await plans.read(w.id, w.userId, created.id);
    assert.equal(paused.lifecycle, 'paused');

    await plans.control(w.id, w.userId, created.id, {
      requestId: randomUUID(),
      expectedVersion: paused.version,
      action: 'approve',
      contentRevision: paused.contentRevision,
      timeZone: 'Asia/Kolkata',
      budget: { toolCalls: 20, activeMilliseconds: 120000 },
    });
    const resumed = await plans.read(w.id, w.userId, created.id);
    assert.equal(paused.approval, null);
    assert.equal(resumed.approval.revision, resumed.contentRevision);
    assert.equal(resumed.approval.approvedByMembershipId, w.membershipId);
    assert.equal(resumed.approval.timeZone, 'Asia/Kolkata');

    const turns = (
      await db.platform.query(
        `SELECT id, status, error_code, plan_id FROM ${table('tf_conversation_turns')} WHERE conversation_id=$1 ORDER BY accepted_sequence`,
        [chatId],
      )
    ).rows;
    assert.equal(turns.length, 2);
    assert.equal(turns[0].id, turnId);
    assert.equal(turns[0].status, 'cancelled');
    assert.equal(turns[0].error_code, null);
    assert.equal(turns[1].status, 'queued');
    assert.equal(turns[1].plan_id, created.id);

    const outbox = (
      await db.platform.query(
        `SELECT turn_id, dispatched_at FROM ${table('tf_conversation_outbox')} WHERE conversation_id=$1 AND turn_id=$2`,
        [chatId, turns[1].id],
      )
    ).rows;
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].dispatched_at, null);

    await t.test('pause and stop cancel in-flight replies, and resume dispatches a fresh reply', async () => {
      const interrupt = async (id: string, action: 'pause' | 'stop') => {
        await db.platform.query(
          `UPDATE ${table('tf_conversation_turns')} SET status='processing',attempt_epoch=1,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1`,
          [id],
        );
        const receipt = await plans.control(w.id, w.userId, created.id, {
          requestId: randomUUID(),
          expectedVersion: (await plans.read(w.id, w.userId, created.id)).version,
          action,
        });
        const interrupted = await db.platform.query(
          `SELECT status,error_code,lease_until FROM ${table('tf_conversation_turns')} WHERE id=$1`,
          [id],
        );
        assert.deepEqual(interrupted.rows, [{ status: 'cancelled', error_code: null, lease_until: null }]);
        return receipt;
      };
      const reply = turns[1].id;
      const pause = await interrupt(reply, 'pause');
      await plans.control(w.id, w.userId, created.id, {
        requestId: randomUUID(),
        expectedVersion: pause.version,
        action: 'resume',
      });
      assert.equal(
        (await db.platform.query(`SELECT 1 FROM ${table('tf_agent_plan_approvals')} WHERE plan_id=$1`, [created.id]))
          .rowCount,
        2,
      );
      const pending = await db.platform.query(
        `SELECT id,status,plan_id FROM ${table('tf_conversation_turns')}
         WHERE conversation_id=$1 AND status NOT IN ('completed','cancelled','blocked')`,
        [chatId],
      );
      assert.equal(pending.rowCount, 1);
      assert.notEqual(pending.rows[0].id, reply);
      assert.equal(pending.rows[0].status, 'queued');
      assert.equal(pending.rows[0].plan_id, created.id);

      await interrupt(pending.rows[0].id, 'stop');
      assert.equal((await plans.read(w.id, w.userId, created.id)).lifecycle, 'stopped');
    });
  },
);
