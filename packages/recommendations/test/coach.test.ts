import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyEmailDomain,
  detectRecurringChatPatterns,
  extractRememberedPreferences,
  inferCoachDirection,
  starterCollapsedFingerprint,
  synthesizeCoachState,
  teammateBriefingFingerprint,
  upsertMemoryPreferenceLine,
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
  const populated = {
    memoryText: [
      '- Primary focus: Founder & leadership briefings',
      '- Reply style: Short bullets',
      '- Daily brief time: 9:00 AM weekdays',
      '- Slack focus: Alerts & blockers',
      '- Proactivity: Draft & ask first',
    ].join('\n'),
    hasSlack: true,
    hasKnowledge: true,
    hasTeammates: true,
    agents: [
      {
        id: '66666666-6666-4666-8666-666666666666',
        name: 'Ops Agent',
        instructions: 'Track ops',
        hasSlackBinding: true,
        hasSchedule: true,
      },
    ],
    tables: [{ id: '77777777-7777-4777-8777-777777777777', name: 'Operations' }],
    workflows: [{ id: '88888888-8888-4888-8888-888888888888', name: 'Morning brief' }],
    savedRecommendations: [
      {
        id: 'gen-brief',
        kind: 'prompt' as const,
        label: 'Draft Monday leadership brief from Slack',
        brands: ['slack' as const],
        action: { kind: 'prompt' as const, prompt: 'Summarize key Slack threads into a Monday leadership brief.' },
      },
    ],
  };

  const initial = synthesizeCoachState(
    baseInput({
      ...populated,
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
    }),
  );
  assert.equal(initial.mode, 'ongoing');
  assert.equal(initial.card?.id, 'rec-gen-brief');
  assert.equal(initial.card?.action?.kind, 'prompt');

  const afterDismiss = synthesizeCoachState(
    baseInput({
      ...populated,
      dismissedFingerprints: new Set([starterCollapsedFingerprint, initial.card!.fingerprint]),
    }),
  );
  assert.equal(afterDismiss.mode, 'quiet');
  assert.equal(afterDismiss.card, null);
  assert.equal(afterDismiss.dismissed?.length, 1);
  assert.equal(afterDismiss.dismissed?.[0]?.id, 'rec-gen-brief');
});

test('ongoing coach proposes new tables, agents, and workflows and classifies AI build suggestions', () => {
  const answeredMemory = [
    '- Primary focus: Engineering, GitHub PRs',
    '- Reply style: Short bullets',
    '- Daily brief time: 8:00 AM weekdays',
    '- Slack focus: Shipping & PRs',
    '- Proactivity: Draft & ask first',
  ].join('\n');
  const missingBlocks = synthesizeCoachState(
    baseInput({
      memoryText: answeredMemory,
      hasGitHub: true,
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
    }),
  );
  assert.deepEqual(
    missingBlocks.cards.slice(0, 3).map(card => ({ id: card.id, visual: card.visual, ctaLabel: card.ctaLabel })),
    [
      { id: 'build-gap-table', visual: 'table', ctaLabel: 'Create table' },
      { id: 'build-gap-agent', visual: 'agent', ctaLabel: 'Create agent' },
      { id: 'build-gap-workflow', visual: 'workflow', ctaLabel: 'Build workflow' },
    ],
  );

  const aiClassified = synthesizeCoachState(
    baseInput({
      memoryText: answeredMemory,
      hasGitHub: true,
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      savedRecommendations: [
        {
          id: 'ai-table',
          kind: 'prompt',
          label: 'Create a Customer Escalations table',
          brands: [],
          action: { kind: 'prompt', prompt: 'Create a Customer Escalations table with priority, owner, and status.' },
        },
        {
          id: 'ai-workflow',
          kind: 'prompt',
          label: 'Build a Friday PR release digest workflow',
          brands: ['github'],
          action: { kind: 'prompt', prompt: 'Build a weekly Friday workflow summarizing merged GitHub PRs.' },
        },
        {
          id: 'ai-agent',
          kind: 'prompt',
          label: 'Create a Release Notes agent',
          brands: ['github'],
          action: { kind: 'prompt', prompt: 'Set up an agent that drafts release notes from merged PRs for review.' },
        },
      ],
    }),
  );
  assert.deepEqual(
    aiClassified.cards.slice(0, 3).map(card => ({ id: card.id, visual: card.visual, ctaLabel: card.ctaLabel })),
    [
      { id: 'rec-ai-table', visual: 'table', ctaLabel: 'Create table' },
      { id: 'rec-ai-workflow', visual: 'workflow', ctaLabel: 'Build workflow' },
      { id: 'rec-ai-agent', visual: 'agent', ctaLabel: 'Create agent' },
    ],
  );
});

test('surfaces source-picker saved recommendations and live coach context metadata', () => {
  const updatedAt = '2026-12-10T18:00:00.000Z';
  const state = synthesizeCoachState(
    baseInput({
      memoryText: [
        '- Primary focus: Engineering, GitHub PRs',
        '- Reply style: Short bullets',
        '- Daily brief time: 9:00 AM weekdays',
        '- Slack focus: Shipping & PRs',
        '- Proactivity: Draft & ask first',
      ].join('\n'),
      google: { gmail: true, calendar: true, drive: true },
      hasSlack: true,
      hasGitHub: true,
      hasKnowledge: true,
      hasTeammates: true,
      agents: [
        {
          id: '33333333-3333-4333-8333-333333333333',
          name: 'Release Agent',
          instructions: 'Track PRs',
          hasSlackBinding: true,
          hasSchedule: true,
        },
      ],
      tables: [{ id: '44444444-4444-4444-8444-444444444444', name: 'Bugs' }],
      workflows: [{ id: '55555555-5555-4555-8555-555555555555', name: 'PR digest' }],
      recommendationsStatus: 'ready',
      lastUpdatedAt: updatedAt,
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      savedRecommendations: [
        {
          id: 'index-slack',
          kind: 'action',
          label: 'Choose Slack channels for knowledge',
          brands: ['slack'],
          action: { kind: 'open', destination: 'integrations', sourcePicker: 'slack' },
        },
        {
          id: 'index-google',
          kind: 'action',
          label: 'Choose Google sources for knowledge',
          brands: ['google-drive'],
          action: { kind: 'open', destination: 'integrations', sourcePicker: 'google' },
        },
      ],
    }),
  );
  assert.equal(state.mode, 'ongoing');
  assert.deepEqual(
    state.cards.slice(0, 2).map(card => card.id),
    ['rec-index-slack', 'rec-index-google'],
  );
  assert.ok(!state.cards.some(card => card.id === 'ops-bridge-github-slack'));
  assert.ok(state.cards.some(card => card.id === 'ops-bridge-gmail-slack'));
  assert.deepEqual(state.cards[0]?.action, {
    kind: 'open',
    destination: 'integrations',
    sourcePicker: 'slack',
  });
  assert.equal(state.cards[0]?.ctaLabel, 'Choose channels');
  assert.equal(state.cards[1]?.ctaLabel, 'Choose sources');
  assert.deepEqual(state.context, {
    direction: 'engineering',
    connected: { gmail: true, calendar: true, drive: true, slack: true, github: true },
    counts: { agents: 1, tables: 1, workflows: 1 },
    recommendationsStatus: 'ready',
    lastUpdatedAt: updatedAt,
  });
});

test('extracts remembered Keep preferences, updates topics in-place, and unlocks progressive micro-questions one at a time', () => {
  const initialMemory = 'Timezone: IST\n- Primary focus: Engineering, GitHub PRs\n- Reply style: Short bullets';
  const updated = upsertMemoryPreferenceLine(initialMemory, 'reply-style', 'Action-first drafts');
  assert.equal(updated, 'Timezone: IST\n- Primary focus: Engineering, GitHub PRs\n- Reply style: Action-first drafts');
  const appended = upsertMemoryPreferenceLine(updated, 'briefing-time', '9:00 AM weekdays');
  assert.deepEqual(extractRememberedPreferences(appended), [
    { topic: 'focus', label: 'Primary focus', value: 'Engineering, GitHub PRs' },
    { topic: 'reply-style', label: 'Reply style', value: 'Action-first drafts' },
    { topic: 'briefing-time', label: 'Daily brief time', value: '9:00 AM weekdays' },
  ]);

  const step1 = synthesizeCoachState(
    baseInput({
      memoryText: '- Primary focus: Engineering, GitHub PRs\n- Reply style: Short bullets',
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      agents: [
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          name: 'Release Agent',
          instructions: 'Track PRs',
          hasSlackBinding: true,
          hasSchedule: true,
        },
      ],
      tables: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Releases' }],
      workflows: [{ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Weekly Digest' }],
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
    }),
  );
  assert.deepEqual(
    step1.cards.filter(card => card.kind === 'question').map(card => card.id),
    ['question-signal-channels'],
  );
  assert.equal(step1.remembered.length, 2);

  const step2 = synthesizeCoachState(
    baseInput({
      memoryText:
        '- Primary focus: Engineering, GitHub PRs\n- Reply style: Short bullets\n- Slack focus: Alerts & blockers',
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      agents: [
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          name: 'Release Agent',
          instructions: 'Track PRs',
          hasSlackBinding: true,
          hasSchedule: true,
        },
      ],
      tables: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Releases' }],
      workflows: [{ id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Weekly Digest' }],
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
    }),
  );
  assert.deepEqual(
    step2.cards.filter(card => card.kind === 'question').map(card => card.id),
    ['question-briefing-time'],
  );
});

test('onboarding memory choices prioritize matching everyday tools in starter recommendations and skip focus question', () => {
  const state = synthesizeCoachState(
    baseInput({
      memoryText:
        '- Primary focus: Engineering, Product\n- Everyday tools: GitHub, Slack\n- First agent: Bug & PR Triage',
    }),
  );
  assert.equal(state.context.direction, 'engineering');
  assert.ok(!state.cards.some(card => card.id === 'question-focus'));
  const toolsStep = state.starter.find(step => step.id === 'starter-tools');
  assert.ok(toolsStep);
  assert.deepEqual(
    toolsStep.card.choices?.map(choice => choice.id),
    ['connect-slack', 'connect-github', 'connect-gmail'],
  );
  assert.match(toolsStep.card.description, /Slack and GitHub/);
});

test('invited teammates joining an active workspace get a team briefing and tailored starter steps', () => {
  const agentId = '11111111-1111-4111-8111-111111111111';
  const tableId = '22222222-2222-4222-8222-222222222222';
  const workflowId = '33333333-3333-4333-8333-333333333333';
  const state = synthesizeCoachState(
    baseInput({
      joinedExistingWorkspace: true,
      activeMemberCount: 5,
      hasTeammates: true,
      agents: [
        {
          id: agentId,
          name: 'Support Triage',
          instructions: 'Handle incoming customer tickets',
          hasSlackBinding: true,
          hasSchedule: true,
        },
      ],
      tables: [{ id: tableId, name: 'Customer Issues' }],
      workflows: [{ id: workflowId, name: 'Daily SLA Digest' }],
    }),
  );
  assert.ok(state.briefing);
  assert.equal(state.briefing.activeMemberCount, 5);
  assert.deepEqual(
    state.briefing.highlights.map(item => `${item.kind}:${item.name}`),
    ['agent:Support Triage', 'table:Customer Issues', 'workflow:Daily SLA Digest'],
  );
  assert.ok(state.starter.some(step => step.id === 'starter-team-briefing'));
  assert.ok(state.starter.some(step => step.id === 'starter-personalize'));
  assert.ok(!state.starter.some(step => step.id === 'starter-team'));

  const dismissed = synthesizeCoachState(
    baseInput({
      joinedExistingWorkspace: true,
      activeMemberCount: 5,
      hasTeammates: true,
      dismissedFingerprints: new Set([teammateBriefingFingerprint]),
      tables: [{ id: tableId, name: 'Customer Issues' }],
    }),
  );
  assert.equal(dismissed.briefing, null);
});

test('living workspace ops signals prioritize failing workflows, stalled knowledge, empty/stale tables, and unbridged pairs', () => {
  const now = new Date('2026-12-11T12:00:00.000Z');
  const workflowId = '44444444-4444-4444-8444-444444444444';
  const emptyOldTableId = '55555555-5555-4555-8555-555555555555';
  const emptyFreshTableId = '66666666-6666-4666-8666-666666666666';
  const staleTableId = '77777777-7777-4777-8777-777777777777';
  const freshTableId = '88888888-8888-4888-8888-888888888888';

  const state = synthesizeCoachState(
    baseInput({
      now,
      hasGitHub: true,
      hasSlack: true,
      google: { gmail: true, calendar: false, drive: false },
      hasKnowledge: true,
      hasTeammates: true,
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      memoryText:
        '- Primary focus: Engineering\n- Reply style: Short bullets\n- Slack focus: Alerts\n- Daily brief time: 9:00 AM\n- Proactivity: Draft first',
      workflows: [
        {
          id: workflowId,
          name: 'Nightly Sync',
          latestRunStatus: 'failed',
          latestRunError: 'Provider token expired',
          failedRuns7d: 3,
          definitionText: '{"trigger":"cron"}',
        },
      ],
      stalledKnowledgeSources: [{ provider: 'google', state: 'disconnected', count: 1 }],
      tables: [
        {
          id: emptyOldTableId,
          name: 'Vendor Contracts',
          createdAt: '2026-12-08T12:00:00.000Z',
          liveRows: 0,
          lastUpdatedAt: null,
        },
        {
          id: emptyFreshTableId,
          name: 'Brand New Table',
          createdAt: '2026-12-11T10:00:00.000Z',
          liveRows: 0,
          lastUpdatedAt: null,
        },
        {
          id: staleTableId,
          name: 'Q3 Leads',
          createdAt: '2026-10-01T12:00:00.000Z',
          liveRows: 12,
          lastUpdatedAt: '2026-11-20T12:00:00.000Z',
        },
        {
          id: freshTableId,
          name: 'Active Deals',
          createdAt: '2026-11-01T12:00:00.000Z',
          liveRows: 8,
          lastUpdatedAt: '2026-12-10T12:00:00.000Z',
        },
      ],
    }),
  );

  const attentionIds = state.cards.filter(card => card.category === 'attention').map(card => card.id);
  assert.deepEqual(attentionIds, [
    `ops-workflow-failed-${workflowId}`,
    'ops-knowledge-google-disconnected',
    `ops-table-empty-${emptyOldTableId}`,
    `ops-table-stale-${staleTableId}`,
  ]);
  assert.equal(state.card?.id, `ops-workflow-failed-${workflowId}`);
  assert.equal(state.card?.category, 'attention');
  assert.ok(!state.cards.some(card => card.id.includes(emptyFreshTableId)));
  assert.ok(!state.cards.some(card => card.id.includes(freshTableId)));

  assert.ok(state.cards.some(card => card.id === 'ops-bridge-github-slack'));
  assert.ok(state.cards.some(card => card.id === 'ops-bridge-gmail-slack'));

  const alreadyBridged = synthesizeCoachState(
    baseInput({
      now,
      hasGitHub: true,
      hasSlack: true,
      google: { gmail: true, calendar: false, drive: false },
      hasKnowledge: true,
      hasTeammates: true,
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      workflows: [
        {
          id: workflowId,
          name: 'GitHub PR to Slack Digest',
          latestRunStatus: 'completed',
          failedRuns7d: 0,
          definitionText: '{"source":"github","target":"slack"}',
        },
      ],
    }),
  );
  assert.ok(!alreadyBridged.cards.some(card => card.id === 'ops-bridge-github-slack'));
  assert.ok(alreadyBridged.cards.some(card => card.id === 'ops-bridge-gmail-slack'));
});

test('chat-to-automation graduation clusters recurring private prompts across chats and suppresses covered patterns', () => {
  const prompts = [
    {
      conversationId: 'c1',
      text: 'Can you summarize overdue customer bills and flag late accounts?',
      createdAt: '2026-12-01T09:00:00.000Z',
    },
    {
      conversationId: 'c2',
      text: 'Please summarize overdue customer bills and highlight late accounts',
      createdAt: '2026-12-04T09:00:00.000Z',
    },
    {
      conversationId: 'c3',
      text: 'Hey Bud, summarize overdue customer bills for late accounts',
      createdAt: '2026-12-09T09:00:00.000Z',
    },
    {
      conversationId: 'single-chat',
      text: 'Compare enterprise pricing tiers across our competitors',
      createdAt: '2026-12-10T10:00:00.000Z',
    },
    {
      conversationId: 'single-chat',
      text: 'Compare enterprise pricing tiers across our competitors again',
      createdAt: '2026-12-10T10:05:00.000Z',
    },
    {
      conversationId: 'single-chat',
      text: 'Compare enterprise pricing tiers across our competitors in detail',
      createdAt: '2026-12-10T10:10:00.000Z',
    },
  ];

  const patterns = detectRecurringChatPatterns(prompts);
  assert.equal(patterns.length, 1);
  assert.equal(patterns[0]?.promptCount, 3);
  assert.equal(patterns[0]?.conversationCount, 3);
  assert.equal(patterns[0]?.suggestedKind, 'workflow');

  const state = synthesizeCoachState(
    baseInput({
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      recentChatPrompts: prompts,
    }),
  );
  const graduationCard = state.cards.find(card => card.category === 'graduation');
  assert.ok(graduationCard);
  assert.equal(graduationCard.evidence, 'Asked 3× across 3 chats');
  assert.equal(graduationCard.visual, 'workflow');
  assert.equal(graduationCard.ctaLabel, 'Turn into workflow');
  assert.equal(graduationCard.choices?.[0]?.id, 'graduate-workflow');

  const alreadyAutomated = synthesizeCoachState(
    baseInput({
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      recentChatPrompts: prompts,
      workflows: [
        {
          id: '99999999-9999-4999-8999-999999999999',
          name: 'Overdue Customer Bills Digest',
          latestRunStatus: 'completed',
          failedRuns7d: 0,
        },
      ],
    }),
  );
  assert.ok(!alreadyAutomated.cards.some(card => card.category === 'graduation'));
});

test('bundled mini-systems synthesize direction-matched multi-asset stacks and skip covered stacks', () => {
  const engState = synthesizeCoachState(
    baseInput({
      hasGitHub: true,
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      memoryText: '- Primary focus: Engineering, GitHub PRs, and release ops',
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
    }),
  );
  const engSystem = engState.cards.find(card => card.id === 'system-engineering-release');
  assert.ok(engSystem);
  assert.equal(engSystem.category, 'system');
  assert.equal(engSystem.ctaLabel, 'Build system');
  assert.equal(engSystem.bundle?.steps.length, 4);
  assert.equal(engSystem.bundle?.steps[0]?.brand, 'github');
  assert.equal(engSystem.bundle?.steps[3]?.brand, 'slack');
  assert.equal(engSystem.action?.kind, 'prompt');

  const coveredEngState = synthesizeCoachState(
    baseInput({
      hasGitHub: true,
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      memoryText: '- Primary focus: Engineering, GitHub PRs, and release ops',
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      tables: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Release Tracker' }],
      workflows: [{ id: '22222222-2222-4222-8222-222222222222', name: 'Weekly Release Notes Digest' }],
    }),
  );
  assert.ok(!coveredEngState.cards.some(card => card.id === 'system-engineering-release'));

  const supportState = synthesizeCoachState(
    baseInput({
      google: { gmail: true, calendar: true, drive: false },
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      memoryText: '- Primary focus: Customer support tickets and escalation triage',
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
    }),
  );
  const supportSystem = supportState.cards.find(card => card.id === 'system-support-escalation');
  assert.ok(supportSystem);
  assert.equal(supportSystem.category, 'system');
  assert.equal(supportSystem.bundle?.steps[0]?.brand, 'gmail');
  assert.equal(supportSystem.bundle?.steps[3]?.brand, 'slack');
});

test('live 7-day samples pass through without changing card fingerprints and dry-run samples fill non-live cards', () => {
  const liveGitHubPreview = {
    kind: 'live' as const,
    sourceLabel: 'GitHub · last 7 days',
    summary: 'Sampled 2 active open items involving you',
    items: [
      { title: 'Fix billing retry race', subtitle: 'acme/api', meta: 'PR #412' },
      { title: 'Upgrade Temporal SDK', subtitle: 'acme/worker', meta: 'Issue #98' },
    ],
    sampledAt: '2026-12-12T10:00:00.000Z',
  };

  const withoutLive = synthesizeCoachState(
    baseInput({
      hasGitHub: true,
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      memoryText: '- Primary focus: Engineering, GitHub PRs, and release ops',
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      savedRecommendations: [
        {
          id: 'gh-digest',
          kind: 'prompt',
          label: 'Build a weekly GitHub PR digest workflow',
          brands: ['github'],
          action: { kind: 'prompt', prompt: 'Build a weekly GitHub PR digest workflow for my review.' },
        },
      ],
    }),
  );

  const withLive = synthesizeCoachState(
    baseInput({
      hasGitHub: true,
      hasSlack: true,
      hasKnowledge: true,
      hasTeammates: true,
      memoryText: '- Primary focus: Engineering, GitHub PRs, and release ops',
      dismissedFingerprints: new Set([starterCollapsedFingerprint]),
      savedRecommendations: [
        {
          id: 'gh-digest',
          kind: 'prompt',
          label: 'Build a weekly GitHub PR digest workflow',
          brands: ['github'],
          preview: liveGitHubPreview,
          action: { kind: 'prompt', prompt: 'Build a weekly GitHub PR digest workflow for my review.' },
        },
      ],
    }),
  );

  const recDryRun = withoutLive.cards.find(card => card.id === 'rec-gh-digest');
  const recLive = withLive.cards.find(card => card.id === 'rec-gh-digest');
  assert.ok(recDryRun && recLive);
  assert.equal(recDryRun.preview?.kind, 'dry-run');
  assert.equal(recLive.preview?.kind, 'live');
  assert.equal(recLive.preview?.items[0]?.title, 'Fix billing retry race');
  assert.equal(recLive.fingerprint, recDryRun.fingerprint);

  const systemDryRun = withoutLive.cards.find(card => card.id === 'system-engineering-release');
  const systemLive = withLive.cards.find(card => card.id === 'system-engineering-release');
  assert.ok(systemDryRun && systemLive);
  assert.equal(systemDryRun.preview?.kind, 'dry-run');
  assert.equal(systemLive.preview?.kind, 'live');
  assert.equal(systemLive.fingerprint, systemDryRun.fingerprint);

  const bridgeDryRun = withoutLive.cards.find(card => card.id === 'ops-bridge-github-slack');
  const bridgeLive = withLive.cards.find(card => card.id === 'ops-bridge-github-slack');
  assert.ok(bridgeDryRun && bridgeLive);
  assert.equal(bridgeDryRun.preview?.kind, 'dry-run');
  assert.equal(bridgeLive.preview?.kind, 'live');
});

test('a proactivity answer saved under the old label is kept, shown and replaced without the name Bud', () => {
  const saved = '- Primary focus: Engineering\n- Bud autonomy: Draft & ask first\n- Bud autonomy notes stay as written';
  assert.deepEqual(
    extractRememberedPreferences(saved).find(item => item.topic === 'autonomy'),
    { topic: 'autonomy', label: 'Proactivity', value: 'Draft & ask first' },
  );
  const state = synthesizeCoachState(
    baseInput({ memoryText: saved, tables: [{ id: '77777777-7777-4777-8777-777777777777', name: 'Operations' }] }),
  );
  assert.ok(!state.cards.some(card => card.id === 'question-autonomy'));
  assert.equal(
    upsertMemoryPreferenceLine(saved, 'autonomy', 'Blockers only'),
    '- Primary focus: Engineering\n- Proactivity: Blockers only\n- Bud autonomy notes stay as written',
  );
});
