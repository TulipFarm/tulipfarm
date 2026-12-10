import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyEmailDomain,
  inferCoachDirection,
  starterCollapsedFingerprint,
  synthesizeCoachState,
  type CoachSynthesisInput,
} from '../src/coach.ts';

function baseInput(overrides: Partial<CoachSynthesisInput> = {}): CoachSynthesisInput {
  return {
    signals: { signedInWithGoogle: false, emailDomainKind: 'business' },
    bubblesEnabled: true,
    snoozed: false,
    dismissedFingerprints: new Set(),
    answeredFingerprints: new Set(),
    google: { gmail: false, calendar: false, drive: false },
    hasSlack: false,
    hasGitHub: false,
    hasKnowledge: false,
    hasFiles: false,
    hasTeammates: false,
    memoryText: '',
    agents: [],
    tables: [],
    workflows: [],
    savedRecommendations: [],
    ...overrides,
  };
}

test('classifyEmailDomain separates personal providers from business domains', () => {
  assert.equal(classifyEmailDomain('founder@gmail.com'), 'personal');
  assert.equal(classifyEmailDomain('alice@icloud.com'), 'personal');
  assert.equal(classifyEmailDomain('dhruv@tulipfarm.ai'), 'business');
  assert.equal(classifyEmailDomain(null), 'business');
});

test('Google sign-in immediately suggests connecting Gmail, Calendar, and Drive', () => {
  const state = synthesizeCoachState(
    baseInput({
      signals: { signedInWithGoogle: true, emailDomainKind: 'business' },
    }),
  );
  assert.equal(state.mode, 'starter');
  assert.equal(state.starter[0]?.id, 'starter-google');
  assert.equal(state.starter[0]?.completed, false);
  assert.deepEqual(
    state.starter[0]?.card.choices?.map(choice => choice.id),
    ['connect-gmail', 'connect-calendar', 'connect-drive'],
  );
  assert.equal(state.card?.id, 'google-workspace-connect');
  assert.equal(state.card?.choices?.length, 3);
});

test('partial Google Workspace connection suggests only the remaining Google apps', () => {
  const state = synthesizeCoachState(
    baseInput({
      signals: { signedInWithGoogle: true, emailDomainKind: 'personal' },
      google: { gmail: true, calendar: false, drive: false },
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
    }),
  );
  assert.equal(state.mode, 'ongoing');
  assert.equal(state.card?.id, 'google-workspace-connect');
  assert.deepEqual(
    state.card?.choices?.map(choice => choice.id),
    ['connect-calendar', 'connect-drive'],
  );
});

test('creating a ticket agent without Slack notifications prioritizes Slack setup', () => {
  const agentId = '11111111-1111-4111-8111-111111111111';
  const withSlack = synthesizeCoachState(
    baseInput({
      hasSlack: true,
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      agents: [
        {
          id: agentId,
          name: 'Ticket Triage Agent',
          instructions: 'Triage incoming support tickets and escalate blockers.',
          hasSlackBinding: false,
          hasSchedule: true,
        },
      ],
    }),
  );
  assert.equal(withSlack.mode, 'ongoing');
  assert.equal(withSlack.card?.id, `agent-slack-${agentId}`);
  assert.deepEqual(withSlack.card?.action, {
    kind: 'bind-slack',
    agentId,
    agentName: 'Ticket Triage Agent',
  });

  const withoutSchedule = synthesizeCoachState(
    baseInput({
      hasSlack: true,
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      agents: [
        {
          id: agentId,
          name: 'Ticket Triage Agent',
          instructions: 'Triage incoming support tickets and escalate blockers.',
          hasSlackBinding: true,
          hasSchedule: false,
        },
      ],
    }),
  );
  assert.equal(withoutSchedule.card?.id, `agent-trigger-${agentId}`);
  assert.equal(withoutSchedule.card?.action?.kind, 'prompt');
  assert.equal(withoutSchedule.card?.ctaLabel, 'Schedule in chat');

  const withoutSlack = synthesizeCoachState(
    baseInput({
      hasSlack: false,
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      agents: [
        {
          id: agentId,
          name: 'Ticket Triage Agent',
          instructions: 'Triage incoming support tickets.',
          hasSlackBinding: false,
          hasSchedule: true,
        },
      ],
    }),
  );
  assert.equal(withoutSlack.card?.id, `agent-slack-${agentId}`);
  assert.equal(withoutSlack.card?.choices?.[0]?.action.kind, 'connect');
});

test('adapts recommendations to engineering vs marketing direction and inline micro-question', () => {
  const fresh = synthesizeCoachState(
    baseInput({
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
    }),
  );
  assert.equal(fresh.card?.kind, 'question');
  assert.equal(fresh.card?.id, 'question-focus');
  assert.equal(fresh.card?.choices?.length, 4);

  const engDirection = inferCoachDirection({
    memoryText: '- Primary focus: Engineering, GitHub PRs, issue triage',
    agents: [],
    tables: [],
    workflows: [],
    hasGitHub: false,
  });
  assert.equal(engDirection, 'engineering');

  const engState = synthesizeCoachState(
    baseInput({
      memoryText: '- Primary focus: Engineering, GitHub PRs, issue triage',
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
    }),
  );
  assert.equal(engState.card?.id, 'direction-eng-github');

  const mktState = synthesizeCoachState(
    baseInput({
      memoryText: '- Primary focus: Marketing campaigns, content, launches',
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
    }),
  );
  assert.equal(mktState.card?.id, 'direction-mkt-drive');
});

test('transitions from starter to ongoing once 3 milestones complete and respects quiet states', () => {
  const progressed = synthesizeCoachState(
    baseInput({
      signals: { signedInWithGoogle: true, emailDomainKind: 'business' },
      google: { gmail: true, calendar: true, drive: true },
      hasSlack: true,
      hasTeammates: true,
      tables: [{ id: '22222222-2222-4222-8222-222222222222', name: 'Customer Requests' }],
    }),
  );
  assert.equal(progressed.mode, 'ongoing');
  assert.ok(progressed.progress.completed >= 3);

  const snoozedUntil = '2026-12-10T18:30:00.000Z';
  const snoozed = synthesizeCoachState(baseInput({ snoozed: true, cooldownUntil: snoozedUntil }));
  assert.equal(snoozed.mode, 'quiet');
  assert.equal(snoozed.card, null);
  assert.equal(snoozed.cooldownUntil, snoozedUntil);
  assert.ok(snoozed.cards.length > 0, 'hub cards remain available while sidebar is paused');
  assert.ok(snoozed.starter.length > 0, 'starter checklist remains available for /hello while sidebar is paused');

  const disabled = synthesizeCoachState(baseInput({ bubblesEnabled: false }));
  assert.equal(disabled.mode, 'quiet');
  assert.equal(disabled.card, null);
  assert.ok(disabled.cards.length > 0);
});

test('dismissed cards are skipped and LLM-synthesized prompt recommendations surface in ongoing mode', () => {
  const initial = synthesizeCoachState(
    baseInput({
      memoryText: '- Primary focus: Founder & leadership briefings\n- Reply style: Short bullets',
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      savedRecommendations: [
        {
          id: 'gen-brief',
          kind: 'prompt',
          label: 'Draft Monday leadership brief from Slack',
          brands: ['slack'],
          action: { kind: 'prompt', prompt: 'Summarize key Slack threads into a Monday leadership brief.' },
        },
      ],
    }),
  );
  assert.equal(initial.mode, 'ongoing');
  assert.equal(initial.card?.id, 'rec-gen-brief');
  assert.equal(initial.card?.action?.kind, 'prompt');

  const afterDismiss = synthesizeCoachState(
    baseInput({
      memoryText: '- Primary focus: Founder & leadership briefings\n- Reply style: Short bullets',
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      dismissedFingerprints: new Set([starterCollapsedFingerprint, initial.card!.fingerprint]),
      savedRecommendations: [
        {
          id: 'gen-brief',
          kind: 'prompt',
          label: 'Draft Monday leadership brief from Slack',
          brands: ['slack'],
          action: { kind: 'prompt', prompt: 'Summarize key Slack threads into a Monday leadership brief.' },
        },
      ],
    }),
  );
  assert.equal(afterDismiss.mode, 'quiet');
  assert.equal(afterDismiss.card, null);
});
