import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  currentMember,
  definitionGrantPredicate,
  humanTableGrantPredicate,
  lockAuthorization,
  type AuthorizationTransaction,
  type HumanActor,
} from '@tulipfarm/access';
import { billWords } from '@tulipfarm/config/legacy-terms';
import {
  PersonalMemoryUnavailable,
  readPersonalMemory,
  replacePersonalMemory,
} from '@tulipfarm/conversations/personal-memory';
import { readableWorkflow } from '@tulipfarm/workflows/authorization';
import { isAutoMode } from '@tulipfarm/workspace-storage/action-review';
import { hasMessages, saveProactivity } from '@tulipfarm/workspace-storage/proactivity';
import {
  proactivityAnswers,
  proactivityFromAnswer,
  type ProactivityMode,
} from '@tulipfarm/workspace-storage/proactivity-contracts';
import { afterCommit, qualified } from '@tulipfarm/workspace-storage/runtime';
import { modelUsageVersion } from '@tulipfarm/workspace-storage/model-usage';
import { publishRealtimeEvent } from '@tulipfarm/workspace-storage/realtime';
import {
  recommendationCompatibility,
  recommendationEventChannel,
  recordRecommendationChange,
} from '@tulipfarm/workspace-storage/recommendations';
import { withoutReviewStepsInCoach } from './auto-text.ts';
import { assistant, withAssistantName } from './assistant-name-text.ts';
import { readAssistantName } from '@tulipfarm/conversations/assistant-name';
import { defaultAssistantName } from '@tulipfarm/conversations/bud-contracts';
import {
  coachCardSchema,
  coachStateSchema,
  type CoachBrand,
  type CoachBriefingAsset,
  type CoachCard,
  type CoachChoice,
  type CoachDirection,
  type CoachLearnedPreference,
  type CoachPreview,
  type CoachRecommendationStatus,
  type CoachSignals,
  type CoachState,
  type CoachStep,
  type CoachTeammateBriefing,
  type CoachTopic,
  type CoachVisual,
} from './coach-contracts.ts';
import { recommendationPolicy, type Recommendation } from './contracts.ts';
import { readSavedRecommendations } from './index.ts';
import { coachRefreshSourcePrefix } from './work.ts';

const workflowRecoveryCommonVersion = 176;

type CoachTransaction = AuthorizationTransaction & { workspaceId: string; commonVersion: number };

const budSystemAgentId = '00000000-0000-4000-8000-000000000b0d';

const personalEmailDomains = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'yahoo.com',
  'ymail.com',
  'proton.me',
  'protonmail.com',
  'fastmail.com',
  'hey.com',
  'aol.com',
]);

export type { CoachDirection };

export type CoachAgentSnapshot = {
  id: string;
  name: string;
  instructions: string;
  hasSlackBinding: boolean;
  hasSchedule: boolean;
};

export type CoachEntitySnapshot = {
  id: string;
  name: string;
};

export type CoachTableSnapshot = CoachEntitySnapshot & {
  createdAt?: string | null;
  liveRows?: number;
  lastUpdatedAt?: string | null;
};

export type CoachWorkflowSnapshot = CoachEntitySnapshot & {
  latestRunStatus?: string | null;
  latestRunError?: string | null;
  failedRuns7d?: number;
  definitionText?: string;
};

export type CoachStalledKnowledgeSnapshot = {
  provider: 'note' | 'file' | 'google' | 'slack' | 'github' | 'confluence' | 'jira';
  state: 'paused' | 'disconnected';
  count: number;
};

export type CoachChatPromptSnapshot = {
  conversationId: string;
  text: string;
  createdAt: string;
};

export type CoachRecurringChatPattern = {
  key: string;
  topicLabel: string;
  samplePrompt: string;
  sharedTokens: string[];
  promptCount: number;
  conversationCount: number;
  dayCount: number;
  suggestedKind: 'workflow' | 'table' | 'agent';
};

export type CoachReferralOffer = {
  newUserCredits: number;
  linkReward: number;
  teammateReward: number;
  promptAfterReplies: number;
};

export type CoachSynthesisInput = {
  assistantName?: string;
  auto?: boolean;
  referral?: CoachReferralOffer | null;
  signals: CoachSignals;
  bubblesEnabled: boolean;
  snoozed: boolean;
  cooldownUntil?: string | null;
  dismissedFingerprints: ReadonlySet<string>;
  answeredFingerprints: ReadonlySet<string>;
  google: { gmail: boolean; calendar: boolean; drive: boolean };
  hasSlack: boolean;
  hasGitHub: boolean;
  hasKnowledge: boolean;
  hasFiles: boolean;
  hasTeammates: boolean;
  joinedExistingWorkspace?: boolean;
  activeMemberCount?: number;
  preparedReplies?: 'offer' | 'on' | null;
  memoryText: string;
  agents: readonly CoachAgentSnapshot[];
  tables: readonly CoachTableSnapshot[];
  workflows: readonly CoachWorkflowSnapshot[];
  stalledKnowledgeSources?: readonly CoachStalledKnowledgeSnapshot[];
  recentChatPrompts?: readonly CoachChatPromptSnapshot[];
  savedRecommendations: readonly Recommendation[];
  recommendationsStatus?: CoachRecommendationStatus;
  lastUpdatedAt?: string | null;
  now?: Date;
};

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const starterCollapsedFingerprint = hash(['coach:starter-collapsed:v1']);
export const teammateBriefingFingerprint = hash(['coach:teammate-briefing:v1']);

const topicLabels: Record<CoachTopic, string> = {
  focus: 'Primary focus',
  'reply-style': 'Reply style',
  'workflow-goal': 'Workflow goal',
  'briefing-time': 'Daily brief time',
  'signal-channels': 'Slack focus',
  autonomy: 'Proactivity',
};
const earlierTopicLabels: Partial<Record<CoachTopic, string>> = { autonomy: `${defaultAssistantName} autonomy` };

const topicEntries = Object.entries(topicLabels) as readonly [CoachTopic, string][];

const preferencePrefix = (line: string, topic: CoachTopic) =>
  [topicLabels[topic], earlierTopicLabels[topic]]
    .flatMap(label => (label ? [`${label.toLowerCase()}:`] : []))
    .find(prefix => line.toLowerCase().startsWith(prefix));

export function extractRememberedPreferences(memoryText: string): CoachLearnedPreference[] {
  const byTopic = new Map<CoachTopic, CoachLearnedPreference>();
  for (const rawLine of memoryText.split(/\r?\n/)) {
    const trimmed = rawLine.trim().replace(/^[-*]\s+/, '');
    if (!trimmed) continue;
    for (const [topic, label] of topicEntries) {
      const prefix = preferencePrefix(trimmed, topic);
      if (prefix) {
        const value = trimmed.slice(prefix.length).trim().slice(0, 240);
        if (value) {
          byTopic.set(topic, { topic, label, value });
        }
        break;
      }
    }
  }
  return topicEntries.flatMap(([topic]) => {
    const found = byTopic.get(topic);
    return found ? [found] : [];
  });
}

export function upsertMemoryPreferenceLine(existingContent: string, topic: CoachTopic, value: string): string {
  const label = topicLabels[topic];
  const normalizedValue = value.trim().slice(0, 240);
  const nextLine = `- ${label}: ${normalizedValue}`;
  const lines = existingContent ? existingContent.split(/\r?\n/) : [];
  let replaced = false;
  const updated = lines.map(line => {
    const stripped = line.trim().replace(/^[-*]\s+/, '');
    if (preferencePrefix(stripped, topic)) {
      replaced = true;
      return nextLine;
    }
    return line;
  });
  if (replaced) return updated.join('\n').trim();
  const trimmed = existingContent.trim();
  return trimmed ? `${trimmed}\n${nextLine}` : nextLine;
}

export function classifyEmailDomain(email: string | null | undefined): 'business' | 'personal' {
  if (!email) return 'business';
  const at = email.lastIndexOf('@');
  if (at === -1) return 'business';
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase();
  if (!domain) return 'business';
  return personalEmailDomains.has(domain) ? 'personal' : 'business';
}

const ticketAgentPattern =
  /\b(ticket|support|triage|alert|incident|helpdesk|issue|bug|inbox|lead|escalation|oncall)\b/i;
const engineeringPattern =
  /\b(engineer|engineering|github|pr|pull request|deploy|code|bug|sprint|repo|ci|incident|release|dev)\b/i;
const marketingPattern =
  /\b(marketing|campaign|content|seo|growth|launch|newsletter|social|blog|competitor|brand|copy)\b/i;
const supportPattern = /\b(support|ticket|customer|helpdesk|onboarding|crm|sla|escalation|triage|churn)\b/i;
const opsPattern = new RegExp(
  String.raw`\b(ops|operations|finance|${billWords}|procurement|vendor|compliance|founder|executive|leadership|calendar)\b`,
  'i',
);

export function inferCoachDirection(input: {
  memoryText: string;
  agents: readonly CoachAgentSnapshot[];
  tables: readonly CoachEntitySnapshot[];
  workflows: readonly CoachEntitySnapshot[];
  hasGitHub: boolean;
}): CoachDirection | null {
  const corpus = [
    input.memoryText,
    ...input.agents.map(agent => `${agent.name} ${agent.instructions}`),
    ...input.tables.map(table => table.name),
    ...input.workflows.map(workflow => workflow.name),
  ].join('\n');

  const scores: Record<CoachDirection, number> = {
    engineering: (input.hasGitHub ? 2 : 0) + (engineeringPattern.test(corpus) ? 3 : 0),
    marketing: marketingPattern.test(corpus) ? 3 : 0,
    support: supportPattern.test(corpus) ? 3 : 0,
    operations: opsPattern.test(corpus) ? 2 : 0,
  };

  let best: CoachDirection | null = null;
  let bestScore = 0;
  for (const direction of ['engineering', 'marketing', 'support', 'operations'] as const) {
    if (scores[direction] > bestScore) {
      best = direction;
      bestScore = scores[direction];
    }
  }
  return best;
}

const buildVerbPattern = /\b(create|build|set up|make|add|start|design|launch|draft|spin up|automate|schedule)\b/i;
const tableIntentPattern = /\b(table|tracker|crm|spreadsheet|log|database|register)\b/i;
const workflowIntentPattern = /\b(workflow|automation|digest|briefing|schedule|recurring|alert|cron)\b/i;
const agentIntentPattern = /\b(agent|assistant|triage bot|bot)\b/i;

type BuildCategory = 'table' | 'workflow' | 'agent';

function classifyPromptRecommendation(item: Recommendation): {
  category: BuildCategory | null;
  visual: CoachVisual;
  ctaLabel: string;
  description: string;
} {
  const promptText = item.action.kind === 'prompt' ? item.action.prompt : '';
  const text = `${item.label}\n${promptText}`;
  if (buildVerbPattern.test(text)) {
    if (tableIntentPattern.test(text)) {
      return {
        category: 'table',
        visual: 'table',
        ctaLabel: 'Create table',
        description: `Create a structured table with ${assistant} — review the columns before saving.`,
      };
    }
    if (workflowIntentPattern.test(text)) {
      return {
        category: 'workflow',
        visual: 'workflow',
        ctaLabel: 'Build workflow',
        description: `Design a recurring workflow with ${assistant} — review before enabling.`,
      };
    }
    if (agentIntentPattern.test(text)) {
      return {
        category: 'agent',
        visual: 'agent',
        ctaLabel: 'Create agent',
        description: `Draft a focused agent with ${assistant} — review instructions before saving.`,
      };
    }
  }
  const visual: CoachVisual = item.brands.includes('github')
    ? 'code'
    : item.brands.includes('slack')
      ? 'channels'
      : item.brands.includes('gmail')
        ? 'inbox'
        : item.brands.includes('google-calendar')
          ? 'google'
          : 'agent';
  return {
    category: null,
    visual,
    ctaLabel: `Run with ${assistant}`,
    description: 'Tailored from your live workspace context — click to run in chat.',
  };
}

function buildWorkspaceGapCards(
  input: CoachSynthesisInput,
  direction: CoachDirection | null,
  customAgentsCount: number,
  coveredCategories: ReadonlySet<BuildCategory>,
  hasWorkflowCard: boolean,
): CoachCard[] {
  const anyGoogle = input.google.gmail || input.google.calendar || input.google.drive;
  const hasContextSignal =
    customAgentsCount > 0 ||
    input.tables.length > 0 ||
    input.workflows.length > 0 ||
    input.hasSlack ||
    input.hasGitHub ||
    anyGoogle ||
    Boolean(input.memoryText.trim());
  if (!hasContextSignal) return [];

  const cards: CoachCard[] = [];
  if (input.tables.length === 0 && !coveredCategories.has('table')) {
    const spec =
      direction === 'engineering'
        ? {
            title: 'Create a Release & Incident Tracker table',
            description: 'Track releases, owners, target dates, and open blockers in a live workspace table.',
            prompt:
              'Create a structured Release & Incident Tracker table with columns for release, owner, target date, status, and blockers for my review.',
          }
        : direction === 'marketing'
          ? {
              title: 'Create a Campaign & Launch Tracker table',
              description: 'Organize launches, channels, owners, and key milestones in a structured table.',
              prompt:
                'Create a Campaign & Launch Tracker table with columns for campaign, channel, launch date, owner, status, and goal for my review.',
            }
          : {
              title: 'Create a Live Operations Tracker table',
              description: 'Track customer requests, priorities, status, and owners in a shared workspace table.',
              prompt:
                'Create a structured Live Operations Tracker table with columns for item, customer or team, priority, status, owner, and next step for my review.',
            };
    cards.push(
      makeCard({
        id: 'build-gap-table',
        kind: 'action',
        title: spec.title,
        description: spec.description,
        visual: 'table',
        brands: [],
        ctaLabel: 'Create table',
        action: { kind: 'prompt', prompt: spec.prompt },
        facts: { tables: 0, direction },
      }),
    );
  }

  if (customAgentsCount === 0 && !coveredCategories.has('agent')) {
    const spec =
      direction === 'engineering'
        ? {
            title: 'Create a Bug & PR Triage agent',
            description: 'Classify incoming issues, flag release blockers, and draft concise summaries.',
            brands: (input.hasGitHub ? ['github'] : []) as CoachBrand[],
            prompt:
              'Help me create a Bug & PR Triage agent that categorizes open issues and summarizes blockers, and propose the setup for my review.',
          }
        : direction === 'marketing'
          ? {
              title: 'Create a Content & Research agent',
              description: 'Draft launch copy, summarize positioning, and keep campaign notes consistent.',
              brands: [] as CoachBrand[],
              prompt:
                'Help me create a Content & Research agent grounded in our workspace docs and brand tone, and propose the setup for my review.',
            }
          : {
              title: 'Create a Support & Ops Triage agent',
              description: 'Categorize incoming requests, highlight urgent items, and prepare next steps.',
              brands: (input.hasSlack ? ['slack'] : []) as CoachBrand[],
              prompt:
                'Help me create a Support & Ops Triage agent that categorizes incoming requests and flags urgent escalations, and propose the setup for my review.',
            };
    cards.push(
      makeCard({
        id: 'build-gap-agent',
        kind: 'action',
        title: spec.title,
        description: spec.description,
        visual: 'agent',
        brands: spec.brands,
        ctaLabel: 'Create agent',
        action: { kind: 'prompt', prompt: spec.prompt },
        facts: { agents: 0, direction, hasGitHub: input.hasGitHub, hasSlack: input.hasSlack },
      }),
    );
  }

  if (input.workflows.length === 0 && !hasWorkflowCard && !coveredCategories.has('workflow')) {
    const spec =
      direction === 'engineering'
        ? {
            title: 'Build a daily engineering standup workflow',
            description: 'Automate a weekday morning digest of active work, open PRs, and blockers.',
            brands: (input.hasGitHub ? ['github'] : []) as CoachBrand[],
            prompt:
              'Design a recurring weekday engineering standup summary workflow pulling active priorities and blockers for my review before enabling.',
          }
        : direction === 'marketing'
          ? {
              title: 'Build a weekly marketing digest workflow',
              description: 'Automatically summarize active campaigns, launches, and next-week priorities.',
              brands: [] as CoachBrand[],
              prompt:
                'Build a weekly marketing briefing workflow that summarizes active campaigns and upcoming launches for my review before enabling.',
            }
          : {
              title: 'Build a morning action briefing workflow',
              description: 'Start each workday with a recurring summary of priorities and pending follow-ups.',
              brands: (input.hasSlack ? ['slack'] : []) as CoachBrand[],
              prompt:
                'Create a recurring weekday morning briefing workflow that pulls together my top priorities and pending items for my review before enabling.',
            };
    cards.push(
      makeCard({
        id: 'build-gap-workflow',
        kind: 'action',
        title: spec.title,
        description: spec.description,
        visual: 'workflow',
        brands: spec.brands,
        ctaLabel: 'Build workflow',
        action: { kind: 'prompt', prompt: spec.prompt },
        facts: { workflows: 0, direction, hasGitHub: input.hasGitHub, hasSlack: input.hasSlack },
      }),
    );
  }

  return cards;
}

function makeCard(data: Omit<CoachCard, 'fingerprint'> & { facts: unknown }): CoachCard {
  const { facts, ...rest } = data;
  return coachCardSchema.parse({
    ...rest,
    fingerprint: hash([rest.id, facts]),
  });
}

function referralCard(offer: CoachReferralOffer): CoachCard {
  const credits = (amount: number) => `${amount.toLocaleString('en-US')} credits`;
  return makeCard({
    id: 'refer-people',
    kind: 'action',
    title: 'Invite people and earn credits',
    description: `Friends who sign up with your link get ${credits(offer.newUserCredits)}. You earn credits for this workspace once they use their assistant.`,
    visual: 'team',
    brands: [],
    ctaLabel: 'Invite people',
    choices: [
      {
        id: 'share-referral-link',
        label: 'Refer a friend',
        description: `Share your link and earn ${credits(offer.linkReward)}.`,
        visual: 'team',
        action: { kind: 'open', destination: 'usage' },
      },
      {
        id: 'invite-new-teammate',
        label: 'Invite a teammate',
        description: `Earn ${credits(offer.teammateReward)} when they are new to TulipFarm.`,
        visual: 'team',
        action: { kind: 'open', destination: 'members' },
      },
    ],
    facts: { offer: 1 },
  });
}

function preparedRepliesCard(): CoachCard {
  return makeCard({
    id: 'prepare-email-replies',
    kind: 'action',
    title: 'Have replies ready and miss nothing important',
    description: `${assistant} can check your new email, write replies for people who are waiting, and flag bills, security warnings and other important messages. Nothing is sent until you approve it.`,
    visual: 'inbox',
    brands: ['gmail'],
    ctaLabel: 'Set up messages',
    action: { kind: 'open', destination: 'integrations', tab: 'gmail' },
    facts: { offer: 1 },
  });
}

function missingGoogleChoices(google: CoachSynthesisInput['google']): CoachChoice[] {
  const choices: CoachChoice[] = [];
  if (!google.gmail) {
    choices.push({
      id: 'connect-gmail',
      label: 'Connect Gmail',
      description: 'Triage priority threads, follow-ups, and draft replies.',
      visual: 'inbox',
      brands: ['gmail'],
      action: { kind: 'connect', provider: 'google', googleApp: 'gmail' },
    });
  }
  if (!google.calendar) {
    choices.push({
      id: 'connect-calendar',
      label: 'Connect Google Calendar',
      description: 'Prepare meeting briefs and catch scheduling conflicts.',
      visual: 'google',
      brands: ['google-calendar'],
      action: { kind: 'connect', provider: 'google', googleApp: 'calendar' },
    });
  }
  if (!google.drive) {
    choices.push({
      id: 'connect-drive',
      label: 'Connect Google Drive',
      description: 'Search docs, specs, and sheets right inside your workspace.',
      visual: 'knowledge',
      brands: ['google-drive'],
      action: { kind: 'connect', provider: 'google', googleApp: 'drive' },
    });
  }
  return choices;
}

function starterBuildChoices(direction: CoachDirection | null): CoachChoice[] {
  if (direction === 'engineering') {
    return [
      {
        id: 'build-eng-triage',
        label: 'Bug & PR triage agent',
        description: 'Classify incoming issues and summarize release blockers.',
        visual: 'code',
        brands: ['github'],
        action: {
          kind: 'prompt',
          prompt:
            'Help me create an engineering triage agent that tracks open bugs and PR blockers, and propose the setup for my review.',
        },
      },
      {
        id: 'build-eng-table',
        label: 'Release & incident tracker',
        description: 'A structured table for incidents, owners, and ship status.',
        visual: 'table',
        action: {
          kind: 'prompt',
          prompt: 'Create a structured table to track releases, owners, target dates, and open blockers.',
        },
      },
      {
        id: 'build-eng-workflow',
        label: 'Daily engineering standup brief',
        description: 'Automated morning digest of active work and blockers.',
        visual: 'workflow',
        action: {
          kind: 'prompt',
          prompt: 'Design a recurring weekday engineering standup summary workflow I can review and enable.',
        },
      },
    ];
  }
  if (direction === 'marketing') {
    return [
      {
        id: 'build-mkt-table',
        label: 'Campaign & launch tracker',
        description: 'Track launches, channels, owners, and key milestones.',
        visual: 'table',
        action: {
          kind: 'prompt',
          prompt: 'Create a marketing campaign tracker table with channel, launch date, owner, status, and goal.',
        },
      },
      {
        id: 'build-mkt-agent',
        label: 'Content & research agent',
        description: 'Draft launch copy and monitor competitor positioning.',
        visual: 'agent',
        action: {
          kind: 'prompt',
          prompt: 'Help me create a marketing research and content agent grounded in our brand and docs.',
        },
      },
      {
        id: 'build-mkt-workflow',
        label: 'Weekly marketing digest',
        description: 'Summarize campaign updates and next-week priorities.',
        visual: 'workflow',
        action: {
          kind: 'prompt',
          prompt: 'Build a weekly marketing briefing workflow that summarizes active campaigns for review.',
        },
      },
    ];
  }
  return [
    {
      id: 'build-support-agent',
      label: 'Support & ticket agent',
      description: 'Triage incoming requests and route urgent updates.',
      visual: 'agent',
      brands: ['slack'],
      action: {
        kind: 'prompt',
        prompt: 'Help me set up a support ticket triage agent that categorizes issues and flags urgent escalations.',
      },
    },
    {
      id: 'build-ops-table',
      label: 'Live operations tracker',
      description: 'Structure accounts, requests, or tasks in a live table.',
      visual: 'table',
      action: {
        kind: 'prompt',
        prompt: 'Create a structured table to track our active customer requests, status, priority, and owner.',
      },
    },
    {
      id: 'build-brief-workflow',
      label: 'Morning action briefing',
      description: 'Start each day with priorities from your real workspace.',
      visual: 'workflow',
      action: {
        kind: 'prompt',
        prompt: 'Create a morning briefing workflow that pulls together my top priorities and pending items.',
      },
    },
  ];
}

function pluralCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function buildTeammateBriefing(
  input: CoachSynthesisInput,
  customAgents: readonly CoachAgentSnapshot[],
  direction: CoachDirection | null,
): CoachTeammateBriefing | null {
  if (!input.joinedExistingWorkspace) return null;
  if (input.dismissedFingerprints.has(teammateBriefingFingerprint)) return null;
  const totalAssets = customAgents.length + input.tables.length + input.workflows.length;
  if (totalAssets === 0) return null;

  const picked: CoachBriefingAsset[] = [];
  const used = new Set<string>();
  const addAsset = (asset: CoachBriefingAsset) => {
    const key = `${asset.kind}:${asset.id}`;
    if (used.has(key) || picked.length >= 6) return;
    used.add(key);
    picked.push(asset);
  };

  for (const agent of customAgents.slice(0, 2)) addAsset({ id: agent.id, name: agent.name, kind: 'agent' });
  for (const table of input.tables.slice(0, 2)) addAsset({ id: table.id, name: table.name, kind: 'table' });
  for (const workflow of input.workflows.slice(0, 2))
    addAsset({ id: workflow.id, name: workflow.name, kind: 'workflow' });
  for (const agent of customAgents) addAsset({ id: agent.id, name: agent.name, kind: 'agent' });
  for (const table of input.tables) addAsset({ id: table.id, name: table.name, kind: 'table' });
  for (const workflow of input.workflows) addAsset({ id: workflow.id, name: workflow.name, kind: 'workflow' });

  const parts: string[] = [];
  if (customAgents.length > 0) parts.push(pluralCount(customAgents.length, 'agent', 'agents'));
  if (input.tables.length > 0) parts.push(pluralCount(input.tables.length, 'live table', 'live tables'));
  if (input.workflows.length > 0) parts.push(pluralCount(input.workflows.length, 'workflow', 'workflows'));

  const summary = `Your team already runs ${parts.join(', ')} here. Jump straight into what is active or ask ${assistant} for a 60-second orientation.`;
  const highlightList = picked.map(item => `${item.name} (${item.kind})`).join(', ');
  const roleHint = direction ? ` focused on ${direction}` : '';
  const topPrompt = `Give me a concise 60-second onboarding briefing for this workspace${roleHint}. Summarize how our active assets (${highlightList}) fit together, what I should check first, and how I can plug into the team's workflow.`;

  return {
    fingerprint: teammateBriefingFingerprint,
    activeMemberCount: Math.max(2, input.activeMemberCount ?? 2),
    summary: summary.slice(0, 240),
    highlights: picked,
    topPrompt: topPrompt.slice(0, 2000),
  };
}

function buildStarterSteps(
  input: CoachSynthesisInput,
  direction: CoachDirection | null,
  remembered: readonly CoachLearnedPreference[],
  briefing: CoachTeammateBriefing | null,
): CoachStep[] {
  const anyGoogle = input.google.gmail || input.google.calendar || input.google.drive;
  const anyIntegration = anyGoogle || input.hasSlack || input.hasGitHub;
  const customAgents = input.agents.filter(agent => agent.id !== budSystemAgentId);
  const existingSharedAssets = customAgents.length + input.tables.length + input.workflows.length > 0;
  const isTeammateJoiner = Boolean(input.joinedExistingWorkspace && existingSharedAssets);
  const unwiredAgent =
    customAgents.find(agent => ticketAgentPattern.test(agent.name) && !agent.hasSlackBinding) ??
    customAgents.find(agent => !agent.hasSlackBinding);

  const steps: CoachStep[] = [];

  if (input.signals.signedInWithGoogle) {
    const remainingGoogle = missingGoogleChoices(input.google);
    steps.push({
      id: 'starter-google',
      label: anyGoogle ? 'Google Workspace connected' : 'Connect Gmail, Calendar & Drive',
      completed: anyGoogle,
      card: makeCard({
        id: 'starter-google',
        kind: 'action',
        title: 'Connect your Google Workspace',
        description: 'You signed in with Google — link Gmail, Calendar, or Drive so agents work on real context.',
        visual: 'google',
        brands: ['gmail', 'google-calendar', 'google-drive'],
        ctaLabel: 'Choose apps',
        choices:
          remainingGoogle.length > 0
            ? remainingGoogle
            : missingGoogleChoices({ gmail: false, calendar: false, drive: false }),
        facts: { google: input.google },
      }),
    });
  } else {
    const memoryLower = input.memoryText.toLowerCase();
    const allToolChoices: readonly { match: RegExp; name: string; choice: CoachChoice; brand: CoachBrand }[] = [
      {
        match: /\b(gmail|google workspace|google calendar|google drive|google sheets)\b/i,
        name: 'Gmail',
        brand: 'gmail',
        choice: {
          id: 'connect-gmail',
          label: 'Connect Gmail',
          description: 'Read threads, summarize follow-ups, and draft replies.',
          visual: 'inbox',
          brands: ['gmail'],
          action: { kind: 'connect', provider: 'google', googleApp: 'gmail' },
        },
      },
      {
        match: /\bslack\b/i,
        name: 'Slack',
        brand: 'slack',
        choice: {
          id: 'connect-slack',
          label: 'Connect Slack',
          description: 'Receive agent notifications and collaborate in channels.',
          visual: 'channels',
          brands: ['slack'],
          action: { kind: 'connect', provider: 'slack' },
        },
      },
      {
        match: /\bgithub\b/i,
        name: 'GitHub',
        brand: 'github',
        choice: {
          id: 'connect-github',
          label: 'Connect GitHub',
          description: 'Track PRs, issues, and repository activity directly.',
          visual: 'code',
          brands: ['github'],
          action: { kind: 'connect', provider: 'github' },
        },
      },
    ];
    const prioritized = [...allToolChoices].sort((left, right) => {
      const leftMatched = left.match.test(memoryLower) ? 1 : 0;
      const rightMatched = right.match.test(memoryLower) ? 1 : 0;
      return rightMatched - leftMatched;
    });
    const matchedNames = prioritized.filter(item => item.match.test(memoryLower)).map(item => item.name);
    const description =
      matchedNames.length > 0
        ? `You use ${matchedNames.join(' and ')} — connect them so your agents work on live context from day one.`
        : 'Give agents live context from Gmail, Slack, or GitHub instead of starting from scratch.';
    steps.push({
      id: 'starter-tools',
      label: anyIntegration ? 'Workspace tools connected' : 'Connect your daily tools',
      completed: anyIntegration,
      card: makeCard({
        id: 'starter-tools',
        kind: 'action',
        title: 'Connect your daily tools',
        description,
        visual: prioritized[0]?.choice.visual ?? 'channels',
        brands: prioritized.map(item => item.brand),
        ctaLabel: 'Connect tools',
        choices: prioritized.map(item => item.choice),
        facts: { anyIntegration, matchedNames },
      }),
    });
  }

  if (isTeammateJoiner) {
    const primaryAsset = briefing?.highlights[0];
    const briefingReviewed = input.dismissedFingerprints.has(teammateBriefingFingerprint);
    steps.push({
      id: 'starter-team-briefing',
      label: briefingReviewed ? 'Team workspace reviewed' : "Explore your team's live setup",
      completed: briefingReviewed,
      card: makeCard({
        id: 'starter-team-briefing',
        kind: 'action',
        title: "Get your team's 60-second briefing",
        description:
          briefing?.summary ??
          'Review the active agents, tables, and workflows your team already runs in this workspace.',
        visual: 'team',
        brands: [],
        ctaLabel: 'Run briefing',
        action: briefing
          ? { kind: 'prompt', prompt: briefing.topPrompt }
          : primaryAsset
            ? {
                kind: 'open',
                destination:
                  primaryAsset.kind === 'agent' ? 'agents' : primaryAsset.kind === 'table' ? 'tables' : 'workflows',
                entityId: primaryAsset.id,
              }
            : { kind: 'open', destination: 'agents' },
        facts: { briefingReviewed, primaryAssetId: primaryAsset?.id ?? null },
      }),
    });

    const personalized = remembered.length > 0 || Boolean(input.memoryText.trim());
    steps.push({
      id: 'starter-personalize',
      label: personalized ? `${assistant} tailored to your role` : `Tell ${assistant} how you work`,
      completed: personalized,
      card: makeCard({
        id: 'starter-personalize',
        kind: 'question',
        title: 'What is your focus on this team?',
        description: `Saves to your Keep personal memory so ${assistant} adapts replies and suggestions to your role.`,
        visual: 'agent',
        brands: [],
        ctaLabel: 'Set focus',
        choices: [
          {
            id: 'teammate-focus-eng',
            label: 'Engineering & shipping',
            description: 'PRs, incidents, releases, and technical docs.',
            visual: 'code',
            action: {
              kind: 'answer',
              topic: 'focus',
              value: 'Engineering, GitHub PRs, issue triage, and technical operations',
            },
          },
          {
            id: 'teammate-focus-support',
            label: 'Support & customer ops',
            description: 'Customer requests, escalations, and SLAs.',
            visual: 'channels',
            action: {
              kind: 'answer',
              topic: 'focus',
              value: 'Customer support tickets, Slack alerts, and operations trackers',
            },
          },
          {
            id: 'teammate-focus-mkt',
            label: 'Marketing & growth',
            description: 'Campaigns, content, launches, and research.',
            visual: 'agent',
            action: {
              kind: 'answer',
              topic: 'focus',
              value: 'Marketing campaigns, content, launches, and competitor research',
            },
          },
        ],
        facts: { personalized },
      }),
    });

    return steps.slice(0, 4);
  }

  if (unwiredAgent) {
    steps.push({
      id: 'starter-agent-slack',
      label: `Connect ${unwiredAgent.name} to Slack`,
      completed: unwiredAgent.hasSlackBinding,
      card: makeCard({
        id: 'starter-agent-slack',
        kind: 'action',
        title: `Connect ${unwiredAgent.name} to Slack`,
        description: input.hasSlack
          ? `Pick a Slack channel so teammates can @mention ${unwiredAgent.name} directly.`
          : `Connect Slack to let ${unwiredAgent.name} post updates and respond in channels.`,
        visual: 'channels',
        brands: ['slack'],
        ctaLabel: input.hasSlack ? 'Pick channel' : 'Connect Slack',
        action: input.hasSlack
          ? { kind: 'bind-slack', agentId: unwiredAgent.id, agentName: unwiredAgent.name }
          : { kind: 'connect', provider: 'slack' },
        facts: { agentId: unwiredAgent.id, hasSlack: input.hasSlack, hasSlackBinding: unwiredAgent.hasSlackBinding },
      }),
    });
  } else if (direction === 'engineering' || input.hasGitHub) {
    steps.push({
      id: 'starter-github',
      label: input.hasGitHub ? 'GitHub connected' : 'Connect GitHub repositories',
      completed: input.hasGitHub,
      card: makeCard({
        id: 'starter-github',
        kind: 'action',
        title: 'Connect GitHub repositories',
        description: 'Link your repos so agents can track pull requests, issues, and releases.',
        visual: 'code',
        brands: ['github'],
        ctaLabel: 'Connect GitHub',
        action: { kind: 'connect', provider: 'github' },
        facts: { hasGitHub: input.hasGitHub },
      }),
    });
  } else if (input.signals.emailDomainKind === 'business' && !input.hasSlack) {
    steps.push({
      id: 'starter-slack',
      label: 'Connect Slack workspace',
      completed: input.hasSlack,
      card: makeCard({
        id: 'starter-slack',
        kind: 'action',
        title: 'Connect Slack for team alerts',
        description: 'Let agents notify channels, handle mentions, and post summaries.',
        visual: 'channels',
        brands: ['slack'],
        ctaLabel: 'Connect Slack',
        action: { kind: 'connect', provider: 'slack' },
        facts: { hasSlack: input.hasSlack },
      }),
    });
  } else {
    const grounded = input.hasKnowledge || input.hasFiles;
    steps.push({
      id: 'starter-knowledge',
      label: grounded ? 'Workspace knowledge added' : 'Add docs or files',
      completed: grounded,
      card: makeCard({
        id: 'starter-knowledge',
        kind: 'action',
        title: 'Ground agents in your docs',
        description: 'Upload files or add knowledge sources so every answer reflects your real business.',
        visual: 'knowledge',
        brands: input.signals.signedInWithGoogle ? ['google-drive'] : [],
        ctaLabel: 'Add knowledge',
        choices: [
          {
            id: 'open-files',
            label: 'Upload workspace files',
            description: 'Drop PDFs, decks, specs, or CSVs to share with agents.',
            visual: 'knowledge',
            action: { kind: 'open', destination: 'files' },
          },
          {
            id: 'open-knowledge',
            label: 'Add a knowledge source',
            description: 'Index notes, Drive folders, Slack channels, or repos.',
            visual: 'knowledge',
            brands: input.signals.signedInWithGoogle ? ['google-drive'] : [],
            action: { kind: 'open', destination: 'knowledge' },
          },
        ],
        facts: { grounded },
      }),
    });
  }

  const hasBuiltWork = input.agents.length > 0 || input.tables.length > 0 || input.workflows.length > 0;
  steps.push({
    id: 'starter-build',
    label: hasBuiltWork ? 'First agent or tracker live' : 'Launch your first agent or tracker',
    completed: hasBuiltWork,
    card: makeCard({
      id: 'starter-build',
      kind: 'action',
      title: 'Put TulipFarm to work',
      description: 'Pick one real operational flow to stand up right now — no mock data or tours.',
      visual: 'agent',
      brands: [],
      ctaLabel: 'Pick a flow',
      choices: starterBuildChoices(direction),
      facts: { hasBuiltWork, direction },
    }),
  });

  if ((input.signals.emailDomainKind === 'business' && !input.referral) || input.hasTeammates) {
    steps.push({
      id: 'starter-team',
      label: input.hasTeammates ? 'Team invited' : 'Invite a teammate',
      completed: input.hasTeammates,
      card: makeCard({
        id: 'starter-team',
        kind: 'action',
        title: 'Bring your team in',
        description: 'Share agents, tables, and approvals with your teammates under clear permissions.',
        visual: 'team',
        brands: [],
        ctaLabel: 'Invite team',
        action: { kind: 'open', destination: 'members' },
        facts: { hasTeammates: input.hasTeammates },
      }),
    });
  }

  return steps.slice(0, 4);
}

const knowledgeProviderLabels: Record<CoachStalledKnowledgeSnapshot['provider'], string> = {
  google: 'Google Drive',
  slack: 'Slack',
  github: 'GitHub',
  confluence: 'Confluence',
  jira: 'Jira',
  file: 'File',
  note: 'Note',
};

const emptyTableMinAgeMs = 24 * 3_600_000;
const staleTableMinAgeMs = 14 * 24 * 3_600_000;

function truncateInline(value: string, maxLength: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

type LivePreviewMap = Partial<Record<'gmail' | 'google-calendar' | 'github', CoachPreview>>;

function collectLiveProviderPreviews(savedRecommendations: readonly Recommendation[]): LivePreviewMap {
  const map: LivePreviewMap = {};
  for (const item of savedRecommendations) {
    if (item.preview?.kind !== 'live') continue;
    for (const brand of item.brands) {
      if ((brand === 'gmail' || brand === 'google-calendar' || brand === 'github') && !map[brand]) {
        map[brand] = item.preview;
      }
    }
  }
  return map;
}

function buildDryRunPreviewForPrompt(item: Recommendation, category: BuildCategory | null): CoachPreview | undefined {
  if (category === 'table') {
    return {
      kind: 'dry-run',
      sourceLabel: 'Sample table schema',
      summary: 'Proposed table structure you will review before saving',
      items: [
        { title: 'Item / Record name', subtitle: 'Primary title column', meta: 'Text' },
        { title: 'Owner & Status', subtitle: 'Assignee and workflow stage', meta: 'Select' },
        { title: 'Priority & Next step', subtitle: 'Due date and follow-up action', meta: 'Date' },
      ],
    };
  }
  if (category === 'workflow') {
    return {
      kind: 'dry-run',
      sourceLabel: 'Sample workflow output',
      summary: 'Example recurring run output before you activate it',
      items: [
        { title: '1. Gather live workspace signals', subtitle: 'Reads only authorized sources', meta: 'Read' },
        { title: '2. Summarize highlights & blockers', subtitle: 'Grouped by urgency and owner', meta: 'Draft' },
        { title: '3. Deliver for review', subtitle: 'Nothing sends without approval', meta: 'Review' },
      ],
    };
  }
  if (category === 'agent') {
    return {
      kind: 'dry-run',
      sourceLabel: 'Sample agent setup',
      summary: 'Proposed specialist setup reviewed with you first',
      items: [
        { title: 'Focused instructions', subtitle: truncateInline(item.label, 100), meta: 'Scope' },
        { title: 'Grounded context', subtitle: 'Workspace docs, tables, and linked apps', meta: 'Context' },
        { title: 'Approval guardrails', subtitle: 'Drafts actions for human sign-off', meta: 'Safe' },
      ],
    };
  }
  return undefined;
}

function buildGraduationDryRunPreview(pattern: CoachRecurringChatPattern): CoachPreview {
  if (pattern.suggestedKind === 'table') {
    return {
      kind: 'dry-run',
      sourceLabel: 'Sample table layout',
      summary: `Turns "${truncateInline(pattern.topicLabel, 72)}" into a live tracker`,
      items: [
        { title: 'Tracked item', subtitle: 'Structured record for every update', meta: 'Column' },
        { title: 'Owner & Status', subtitle: 'Clear accountability across chats', meta: 'Column' },
        { title: 'Last updated & Notes', subtitle: 'Keeps history instead of re-asking', meta: 'Column' },
      ],
    };
  }
  if (pattern.suggestedKind === 'agent') {
    return {
      kind: 'dry-run',
      sourceLabel: 'Sample agent playbook',
      summary: `Dedicated specialist for "${truncateInline(pattern.topicLabel, 68)}"`,
      items: [
        { title: 'Repeatable playbook', subtitle: 'Captures your recurring instructions once', meta: 'Rules' },
        { title: 'Consistent format', subtitle: 'Same structure every time you ask', meta: 'Output' },
        { title: 'Review before acting', subtitle: 'No external writes without approval', meta: 'Guardrail' },
      ],
    };
  }
  return {
    kind: 'dry-run',
    sourceLabel: 'Sample schedule',
    summary: `Sample automated brief for "${truncateInline(pattern.topicLabel, 64)}"`,
    items: [
      { title: 'Scheduled run', subtitle: 'Runs automatically on your chosen cadence', meta: 'Trigger' },
      { title: 'Key changes & blockers', subtitle: 'Pulls fresh context without manual prompting', meta: 'Summary' },
      { title: 'Delivered digest', subtitle: 'Ready for quick scan or follow-up', meta: 'Output' },
    ],
  };
}

function buildLivingOpsCards(
  input: CoachSynthesisInput,
  customAgents: readonly CoachAgentSnapshot[],
  livePreviews: LivePreviewMap,
): { attention: CoachCard[]; bridges: CoachCard[] } {
  const attention: CoachCard[] = [];
  const bridges: CoachCard[] = [];
  const nowMs = (input.now ?? new Date()).getTime();

  const failingWorkflows = input.workflows
    .filter(
      workflow =>
        workflow.latestRunStatus === 'failed' ||
        workflow.latestRunStatus === 'blocked' ||
        (workflow.failedRuns7d ?? 0) >= 2,
    )
    .slice(0, 2);

  for (const workflow of failingWorkflows) {
    const failedCount = Math.max(workflow.failedRuns7d ?? 0, 1);
    const blocked = workflow.latestRunStatus === 'blocked';
    const errorSnippet = workflow.latestRunError ? truncateInline(workflow.latestRunError, 72) : '';
    const detail = blocked
      ? 'Latest run is blocked waiting on access or review.'
      : failedCount > 1
        ? `${failedCount} failed runs in the last 7 days${errorSnippet ? ` (${errorSnippet})` : ''}.`
        : `Latest run failed${errorSnippet ? `: ${errorSnippet}` : ''}.`;
    const titlePrefix = blocked ? 'Unblock workflow: ' : 'Fix failing workflow: ';
    attention.push(
      makeCard({
        id: `ops-workflow-failed-${workflow.id}`.slice(0, 100),
        kind: 'action',
        category: 'attention',
        title: `${titlePrefix}${truncateInline(workflow.name, 120 - titlePrefix.length)}`,
        description: truncateInline(`${detail} Inspect the run or ask ${assistant} to diagnose it.`, 220),
        visual: 'workflow',
        brands: [],
        ctaLabel: 'Review workflow',
        choices: [
          {
            id: 'open-failing-workflow',
            label: `Open ${truncateInline(workflow.name, 65)}`,
            description: 'Inspect recent runs, trigger setup, and error details.',
            visual: 'workflow',
            action: { kind: 'open', destination: 'workflows', entityId: workflow.id },
          },
          {
            id: 'diagnose-failing-workflow',
            label: `Diagnose with ${assistant}`,
            description: 'Walk through the failure and propose a concrete fix.',
            visual: 'agent',
            action: {
              kind: 'prompt',
              prompt: `Help me diagnose why my "${workflow.name}" workflow is ${blocked ? 'blocked' : 'failing'}${errorSnippet ? ` (latest error: "${errorSnippet}")` : ''} and propose a fix I can review.`,
              mode: 'diagnose',
            },
          },
        ],
        facts: {
          workflowId: workflow.id,
          status: workflow.latestRunStatus ?? null,
          failedRuns7d: failedCount,
        },
      }),
    );
  }

  for (const source of (input.stalledKnowledgeSources ?? []).slice(0, 2)) {
    const label = knowledgeProviderLabels[source.provider];
    const isDisconnected = source.state === 'disconnected';
    const brands: CoachBrand[] =
      source.provider === 'google'
        ? ['google-drive']
        : source.provider === 'slack'
          ? ['slack']
          : source.provider === 'github'
            ? ['github']
            : source.provider === 'jira'
              ? ['jira']
              : [];
    const sourcePicker =
      source.provider === 'google' || source.provider === 'slack' || source.provider === 'github'
        ? source.provider
        : undefined;
    const countText =
      source.count > 1 ? `${source.count} ${label} knowledge sources are` : `Your ${label} knowledge source is`;
    attention.push(
      makeCard({
        id: `ops-knowledge-${source.provider}-${source.state}`.slice(0, 100),
        kind: 'action',
        category: 'attention',
        title: `${isDisconnected ? 'Reconnect' : 'Resume'} ${label} knowledge`,
        description: truncateInline(
          `${countText} ${source.state}, so ${assistant} and agents cannot search recent updates until it is active again.`,
          220,
        ),
        visual: 'knowledge',
        brands,
        ctaLabel: isDisconnected ? 'Reconnect source' : 'Review source',
        action: sourcePicker
          ? { kind: 'open', destination: 'integrations', sourcePicker }
          : { kind: 'open', destination: 'knowledge' },
        facts: { provider: source.provider, state: source.state, count: source.count },
      }),
    );
  }

  let tableAttentionCount = 0;
  for (const tbl of input.tables) {
    if (tableAttentionCount >= 2) break;
    const liveRows = tbl.liveRows;
    if (liveRows === undefined) continue;

    if (liveRows === 0 && tbl.createdAt) {
      const createdMs = Date.parse(tbl.createdAt);
      if (!Number.isNaN(createdMs) && nowMs - createdMs >= emptyTableMinAgeMs) {
        const prefix = 'Populate empty table: ';
        attention.push(
          makeCard({
            id: `ops-table-empty-${tbl.id}`.slice(0, 100),
            kind: 'action',
            category: 'attention',
            title: `${prefix}${truncateInline(tbl.name, 120 - prefix.length)}`,
            description: `This table has no rows yet. Import records from your files or connected tools with ${assistant}.`,
            visual: 'table',
            brands: [],
            ctaLabel: 'Add rows',
            choices: [
              {
                id: 'populate-empty-table-bud',
                label: `Populate with ${assistant}`,
                description: 'Draft initial rows from your workspace files or tools.',
                visual: 'agent',
                action: {
                  kind: 'prompt',
                  prompt: `Help me populate my empty "${tbl.name}" table with real records from my workspace context or connected tools, and let me review every row first.`,
                },
              },
              {
                id: 'open-empty-table',
                label: `Open ${truncateInline(tbl.name, 65)}`,
                description: 'Review columns and add rows directly.',
                visual: 'table',
                action: { kind: 'open', destination: 'tables', entityId: tbl.id },
              },
            ],
            facts: { tableId: tbl.id, liveRows: 0 },
          }),
        );
        tableAttentionCount += 1;
      }
      continue;
    }

    if (liveRows > 0 && tbl.lastUpdatedAt) {
      const updatedMs = Date.parse(tbl.lastUpdatedAt);
      if (!Number.isNaN(updatedMs) && nowMs - updatedMs >= staleTableMinAgeMs) {
        const daysStale = Math.floor((nowMs - updatedMs) / (24 * 3_600_000));
        const prefix = 'Refresh stale table: ';
        attention.push(
          makeCard({
            id: `ops-table-stale-${tbl.id}`.slice(0, 100),
            kind: 'action',
            category: 'attention',
            title: `${prefix}${truncateInline(tbl.name, 120 - prefix.length)}`,
            description: `No rows have been updated in ${daysStale} days. Review the data or schedule a workflow to keep it current.`,
            visual: 'table',
            brands: [],
            ctaLabel: 'Review table',
            choices: [
              {
                id: 'automate-stale-table',
                label: 'Automate updates',
                description: 'Set up a recurring workflow to refresh or flag stale rows.',
                visual: 'workflow',
                action: {
                  kind: 'prompt',
                  prompt: `My "${tbl.name}" table has not been updated in ${daysStale} days. Propose a recurring workflow or check to keep it fresh and surface overdue rows.`,
                },
              },
              {
                id: 'open-stale-table',
                label: `Open ${truncateInline(tbl.name, 65)}`,
                description: 'Inspect current rows and views directly.',
                visual: 'table',
                action: { kind: 'open', destination: 'tables', entityId: tbl.id },
              },
            ],
            facts: { tableId: tbl.id, staleBucket: Math.floor(daysStale / 7) },
          }),
        );
        tableAttentionCount += 1;
      }
    }
  }

  const automationCorpus = [
    ...input.workflows.map(workflow => `${workflow.name} ${workflow.definitionText ?? ''}`),
    ...customAgents.map(agent => `${agent.name} ${agent.instructions} ${agent.hasSlackBinding ? 'slack' : ''}`),
  ];
  const hasBridge = (patternA: RegExp, patternB: RegExp) =>
    automationCorpus.some(entry => patternA.test(entry) && patternB.test(entry));

  if (
    input.hasGitHub &&
    input.hasSlack &&
    !hasBridge(/\b(github|prs?|pull requests?|repos?|issues?)\b/i, /\bslack\b/i)
  ) {
    bridges.push(
      makeCard({
        id: 'ops-bridge-github-slack',
        kind: 'action',
        category: 'suggestion',
        title: 'Bridge GitHub updates into Slack',
        description:
          'Both GitHub and Slack are connected, but no workflow routes PR reviews or open issues into Slack yet.',
        visual: 'workflow',
        brands: ['github', 'slack'],
        preview: livePreviews.github ?? {
          kind: 'dry-run',
          sourceLabel: 'Dry-run Slack digest',
          summary: 'Sample GitHub → Slack summary posted after you approve',
          items: [
            { title: 'Open PRs awaiting review', subtitle: 'Grouped by repository and age', meta: 'GitHub' },
            { title: 'High-priority issues', subtitle: 'Newly opened or blocked items', meta: 'Triage' },
            { title: 'Slack channel digest', subtitle: 'Concise morning update with links', meta: 'Slack' },
          ],
        },
        ctaLabel: 'Build bridge',
        action: {
          kind: 'prompt',
          prompt:
            'Build a recurring GitHub-to-Slack workflow that summarizes open pull requests waiting on review and urgent issues, then posts a concise digest to Slack for my approval.',
        },
        facts: { hasGitHub: true, hasSlack: true, workflows: input.workflows.length },
      }),
    );
  }

  if (input.google.gmail && input.hasSlack && !hasBridge(/\b(gmail|emails?|inbox|threads?)\b/i, /\bslack\b/i)) {
    bridges.push(
      makeCard({
        id: 'ops-bridge-gmail-slack',
        kind: 'action',
        category: 'suggestion',
        title: 'Route priority Gmail alerts to Slack',
        description:
          'Both Gmail and Slack are connected, but nothing surfaces urgent customer or partner threads in Slack yet.',
        visual: 'workflow',
        brands: ['gmail', 'slack'],
        preview: livePreviews.gmail ?? {
          kind: 'dry-run',
          sourceLabel: 'Dry-run Slack alert',
          summary: 'Sample Gmail → Slack triage alert before enabling',
          items: [
            { title: 'Urgent unanswered threads', subtitle: 'Flagged by sender and recency', meta: 'Gmail' },
            { title: 'Suggested reply draft', subtitle: 'Prepared for review before sending', meta: 'Draft' },
            { title: 'Slack escalation summary', subtitle: 'Sent to your chosen channel', meta: 'Slack' },
          ],
        },
        ctaLabel: 'Build bridge',
        action: {
          kind: 'prompt',
          prompt:
            'Create a Gmail-to-Slack triage workflow that checks for urgent unanswered emails and drafts a daily summary for Slack, letting me review the setup first.',
        },
        facts: { hasGmail: true, hasSlack: true, workflows: input.workflows.length },
      }),
    );
  }

  if (
    bridges.length < 2 &&
    input.google.calendar &&
    input.hasSlack &&
    !hasBridge(/\b(calendar|meetings?|standups?|schedules?)\b/i, /\bslack\b/i)
  ) {
    bridges.push(
      makeCard({
        id: 'ops-bridge-calendar-slack',
        kind: 'action',
        category: 'suggestion',
        title: 'Send daily Calendar prep to Slack',
        description: 'Both Google Calendar and Slack are connected — turn upcoming meetings into a morning prep brief.',
        visual: 'workflow',
        brands: ['google-calendar', 'slack'],
        preview: livePreviews['google-calendar'] ?? {
          kind: 'dry-run',
          sourceLabel: 'Dry-run prep brief',
          summary: 'Sample morning Calendar → Slack briefing',
          items: [
            { title: 'Upcoming meetings today', subtitle: 'Attendees, timing, and open goals', meta: 'Calendar' },
            { title: 'Related workspace context', subtitle: 'Pulls notes and open action items', meta: 'Context' },
            { title: 'Morning Slack post', subtitle: 'Delivered before your first call', meta: 'Slack' },
          ],
        },
        ctaLabel: 'Build bridge',
        action: {
          kind: 'prompt',
          prompt:
            'Set up a weekday morning workflow that reads my Google Calendar meetings and posts a concise prep brief to Slack, starting with a draft for my review.',
        },
        facts: { hasCalendar: true, hasSlack: true, workflows: input.workflows.length },
      }),
    );
  }

  return { attention, bridges: bridges.slice(0, 2) };
}

const chatStopWords = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'what',
  'when',
  'where',
  'which',
  'have',
  'has',
  'had',
  'are',
  'was',
  'were',
  'been',
  'will',
  'would',
  'could',
  'should',
  'can',
  'please',
  'help',
  'bud',
  'hey',
  'give',
  'show',
  'tell',
  'make',
  'get',
  'put',
  'let',
  'you',
  'your',
  'our',
  'their',
  'all',
  'any',
  'some',
  'into',
  'about',
  'over',
  'after',
  'before',
  'today',
  'yesterday',
  'tomorrow',
  'morning',
  'afternoon',
  'evening',
  'last',
  'next',
  'past',
  'recent',
  'new',
  'current',
  'latest',
  'now',
  'just',
  'also',
  'need',
  'want',
  'like',
  'anything',
  'something',
  'everything',
  'there',
  'here',
  'them',
  'they',
  'than',
  'then',
  'into',
  'onto',
  'each',
  'more',
  'most',
  'only',
  'still',
]);

const chatIgnorePattern =
  /^(hi|hello|hey|thanks|thank you|ok|okay|yes|no|sure|looks good|approve|proceed|done)[!.?\s]*$/i;
const chatFillerPrefixPattern =
  /^(?:(?:hey|hi)\s+bud[,:\s]+)?(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?(?:help\s+me\s+)?(?:give\s+me\s+|show\s+me\s+|tell\s+me\s+|check\s+if\s+)?/i;

function stemChatToken(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (
    token.length > 4 &&
    token.endsWith('s') &&
    !token.endsWith('ss') &&
    !token.endsWith('us') &&
    !token.endsWith('is')
  ) {
    return token.slice(0, -1);
  }
  return token;
}

function extractChatTokens(text: string): string[] {
  const cleaned = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9\s-]/g, ' ');
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const raw of cleaned.split(/\s+/)) {
    const normalized = raw.replace(/^-+|-+$/g, '');
    if (normalized.length < 3 || /^\d+$/.test(normalized)) continue;
    const stemmed = stemChatToken(normalized);
    if (stemmed.length < 3 || chatStopWords.has(stemmed) || chatStopWords.has(normalized)) continue;
    if (!seen.has(stemmed)) {
      seen.add(stemmed);
      tokens.push(stemmed);
    }
  }
  return tokens;
}

function deriveChatTopicLabel(samplePrompt: string): string {
  const singleLine = samplePrompt.replace(/\s+/g, ' ').trim();
  const stripped = singleLine
    .replace(chatFillerPrefixPattern, '')
    .replace(/[?!.\s]+$/, '')
    .trim();
  const candidate = stripped.length >= 8 ? stripped : singleLine.replace(/[?!.\s]+$/, '').trim();
  const capped = truncateInline(candidate, 52);
  return capped ? capped.charAt(0).toUpperCase() + capped.slice(1) : 'Recurring task';
}

function inferGraduationKind(corpus: string): 'workflow' | 'table' | 'agent' {
  if (/\b(track|tracker|table|log|spreadsheet|crm|pipeline|inventory|list of|rows?|columns?)\b/i.test(corpus)) {
    return 'table';
  }
  if (/\b(draft|reply|respond|triage|review|write|research|monitor|answer)\b/i.test(corpus)) {
    return 'agent';
  }
  return 'workflow';
}

export function detectRecurringChatPatterns(prompts: readonly CoachChatPromptSnapshot[]): CoachRecurringChatPattern[] {
  type ParsedPrompt = {
    conversationId: string;
    text: string;
    dayKey: string;
    timestamp: number;
    tokens: string[];
    tokenSet: Set<string>;
  };

  const parsed: ParsedPrompt[] = [];
  for (const item of prompts) {
    const text = item.text.replace(/\s+/g, ' ').trim();
    if (text.length < 18 || chatIgnorePattern.test(text)) continue;
    const tokens = extractChatTokens(text);
    if (tokens.length < 3) continue;
    const timestamp = Date.parse(item.createdAt);
    const dayKey = Number.isNaN(timestamp)
      ? item.createdAt.slice(0, 10)
      : new Date(timestamp).toISOString().slice(0, 10);
    parsed.push({
      conversationId: item.conversationId,
      text,
      dayKey,
      timestamp: Number.isNaN(timestamp) ? 0 : timestamp,
      tokens,
      tokenSet: new Set(tokens),
    });
  }

  parsed.sort((a, b) => b.timestamp - a.timestamp);

  type Cluster = {
    items: ParsedPrompt[];
    tokenCounts: Map<string, number>;
    conversations: Set<string>;
    days: Set<string>;
  };

  const clusters: Cluster[] = [];

  for (const item of parsed) {
    let bestCluster: Cluster | null = null;
    let bestScore = 0;

    for (const cluster of clusters) {
      const anchor = cluster.items[0]!;
      let shared = 0;
      for (const token of item.tokenSet) {
        if (
          anchor.tokenSet.has(token) ||
          (cluster.tokenCounts.get(token) ?? 0) >= Math.ceil(cluster.items.length / 2)
        ) {
          shared += 1;
        }
      }
      const union = new Set([...anchor.tokens, ...item.tokens]).size;
      const jaccard = union > 0 ? shared / union : 0;
      if ((jaccard >= 0.4 || shared >= 3) && jaccard > bestScore) {
        bestScore = jaccard;
        bestCluster = cluster;
      }
    }

    if (bestCluster) {
      bestCluster.items.push(item);
      bestCluster.conversations.add(item.conversationId);
      bestCluster.days.add(item.dayKey);
      for (const token of item.tokens) {
        bestCluster.tokenCounts.set(token, (bestCluster.tokenCounts.get(token) ?? 0) + 1);
      }
    } else {
      const tokenCounts = new Map<string, number>();
      for (const token of item.tokens) tokenCounts.set(token, 1);
      clusters.push({
        items: [item],
        tokenCounts,
        conversations: new Set([item.conversationId]),
        days: new Set([item.dayKey]),
      });
    }
  }

  const patterns: (CoachRecurringChatPattern & { latestTimestamp: number })[] = [];

  for (const cluster of clusters) {
    const promptCount = cluster.items.length;
    const conversationCount = cluster.conversations.size;
    const dayCount = cluster.days.size;
    if (conversationCount < 2 || promptCount < 2) continue;
    if (promptCount < 3 && dayCount < 2) continue;

    const sharedTokens = [...cluster.tokenCounts.entries()]
      .filter(([, count]) => count >= 2)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 6)
      .map(([token]) => token);
    if (sharedTokens.length < 2) continue;

    const latest = cluster.items[0]!;
    const corpus = cluster.items.map(entry => entry.text).join('\n');
    const suggestedKind = inferGraduationKind(corpus);
    const key = hash(sharedTokens.slice(0, 4).sort()).slice(0, 16);

    patterns.push({
      key,
      topicLabel: deriveChatTopicLabel(latest.text),
      samplePrompt: truncateInline(latest.text, 160),
      sharedTokens,
      promptCount,
      conversationCount,
      dayCount,
      suggestedKind,
      latestTimestamp: latest.timestamp,
    });
  }

  return patterns
    .sort(
      (a, b) =>
        b.promptCount - a.promptCount ||
        b.conversationCount - a.conversationCount ||
        b.latestTimestamp - a.latestTimestamp,
    )
    .slice(0, 2)
    .map(({ latestTimestamp: _latest, ...pattern }) => pattern);
}

function buildGraduationCards(input: CoachSynthesisInput, customAgents: readonly CoachAgentSnapshot[]): CoachCard[] {
  const patterns = detectRecurringChatPatterns(input.recentChatPrompts ?? []);
  if (patterns.length === 0) return [];

  const existingTokens = [
    ...input.workflows.map(workflow => new Set(extractChatTokens(`${workflow.name} ${workflow.definitionText ?? ''}`))),
    ...input.tables.map(tbl => new Set(extractChatTokens(tbl.name))),
    ...customAgents.map(agent => new Set(extractChatTokens(`${agent.name} ${agent.instructions}`))),
  ];

  const cards: CoachCard[] = [];
  for (const pattern of patterns) {
    const alreadyCovered = existingTokens.some(tokenSet => {
      let overlap = 0;
      for (const token of pattern.sharedTokens) {
        if (tokenSet.has(token)) overlap += 1;
      }
      return overlap >= 2;
    });
    if (alreadyCovered) continue;

    const brands: CoachBrand[] = [];
    const corpus = `${pattern.samplePrompt} ${pattern.sharedTokens.join(' ')}`;
    if (input.hasGitHub && /\b(github|prs?|pull request|repo|issue|commit)\b/i.test(corpus)) brands.push('github');
    if (input.hasSlack && /\b(slack|channel|digest|standup)\b/i.test(corpus)) brands.push('slack');
    if (input.google.gmail && /\b(gmail|email|inbox|thread|reply)\b/i.test(corpus)) brands.push('gmail');
    if (input.google.calendar && /\b(calendar|meeting|schedule|agenda)\b/i.test(corpus)) brands.push('google-calendar');

    const workflowChoice: CoachChoice = {
      id: 'graduate-workflow',
      label: 'Turn into a recurring workflow',
      description: 'Run automatically on a schedule and deliver updates for your review.',
      visual: 'workflow',
      brands: brands.slice(0, 3),
      action: {
        kind: 'prompt',
        prompt: `I've asked you about "${pattern.samplePrompt}" ${pattern.promptCount} times recently. Turn this into a recurring workflow with a clear trigger, steps, and output, and let me review the setup before activating it.`,
      },
    };
    const tableChoice: CoachChoice = {
      id: 'graduate-table',
      label: 'Turn into a structured table',
      description: 'Track items, owners, and status cleanly across sessions.',
      visual: 'table',
      action: {
        kind: 'prompt',
        prompt: `I've repeatedly asked about "${pattern.samplePrompt}" (${pattern.promptCount} times). Design a structured TulipFarm table with the right columns and views to track this ongoing work, and let me review the schema first.`,
      },
    };
    const agentChoice: CoachChoice = {
      id: 'graduate-agent',
      label: 'Turn into a dedicated agent',
      description: 'Give a specialist assistant clear instructions and bounded access.',
      visual: 'agent',
      brands: brands.slice(0, 3),
      action: {
        kind: 'prompt',
        prompt: `I've asked about "${pattern.samplePrompt}" ${pattern.promptCount} times across recent chats. Create a focused agent with clear instructions for this recurring job and ask for my approval before saving.`,
      },
    };

    const choices =
      pattern.suggestedKind === 'table'
        ? [tableChoice, workflowChoice, agentChoice]
        : pattern.suggestedKind === 'agent'
          ? [agentChoice, workflowChoice, tableChoice]
          : [workflowChoice, tableChoice, agentChoice];

    const titlePrefix =
      pattern.suggestedKind === 'table'
        ? 'Track in a table: '
        : pattern.suggestedKind === 'agent'
          ? 'Create an agent for: '
          : 'Automate: ';
    const ctaLabel =
      pattern.suggestedKind === 'table'
        ? 'Turn into table'
        : pattern.suggestedKind === 'agent'
          ? 'Turn into agent'
          : 'Turn into workflow';

    cards.push(
      makeCard({
        id: `graduate-${pattern.key}`.slice(0, 100),
        kind: 'action',
        category: 'graduation',
        evidence: `Asked ${pattern.promptCount}× across ${pattern.conversationCount} chats`,
        preview: buildGraduationDryRunPreview(pattern),
        title: `${titlePrefix}${truncateInline(pattern.topicLabel, 120 - titlePrefix.length)}`,
        description: truncateInline(
          `You asked ${assistant} about this ${pattern.promptCount} times across ${pattern.conversationCount} chats. Turn it into a reusable ${pattern.suggestedKind} so it runs for you.`,
          220,
        ),
        visual: pattern.suggestedKind,
        brands: brands.slice(0, 3),
        ctaLabel,
        choices,
        facts: {
          patternKey: pattern.key,
          suggestedKind: pattern.suggestedKind,
          countBucket: pattern.promptCount >= 5 ? '5+' : String(pattern.promptCount),
        },
      }),
    );
  }

  return cards;
}

function hasCoveredSystemStack(
  input: CoachSynthesisInput,
  customAgents: readonly CoachAgentSnapshot[],
  pattern: RegExp,
): boolean {
  const hasTable = input.tables.some(tbl => pattern.test(tbl.name));
  if (!hasTable) return false;
  const hasWorkflow = input.workflows.some(workflow =>
    pattern.test(`${workflow.name} ${workflow.definitionText ?? ''}`),
  );
  const hasAgent = customAgents.some(agent => pattern.test(`${agent.name} ${agent.instructions}`));
  return hasWorkflow || hasAgent;
}

function buildBundledSystemCards(
  input: CoachSynthesisInput,
  direction: CoachDirection | null,
  customAgents: readonly CoachAgentSnapshot[],
  livePreviews: LivePreviewMap,
): CoachCard[] {
  const cards: CoachCard[] = [];
  const anyGoogle = input.google.gmail || input.google.calendar || input.google.drive;

  if (
    (direction === 'engineering' || input.hasGitHub) &&
    !hasCoveredSystemStack(input, customAgents, /\b(release|sprint|ship|prs?|pull requests?|changelog|issues?)\b/i)
  ) {
    const brands: CoachBrand[] = [
      ...(input.hasGitHub ? (['github'] as const) : []),
      ...(input.hasSlack ? (['slack'] as const) : []),
    ];
    cards.push(
      makeCard({
        id: 'system-engineering-release',
        kind: 'action',
        category: 'system',
        title: 'Engineering Release System',
        description:
          'Stand up a connected Release Tracker table, Release Notes agent, and weekly digest workflow — each step approved by you.',
        visual: 'workflow',
        brands,
        bundle: {
          steps: [
            {
              kind: 'source',
              label: input.hasGitHub ? 'GitHub PRs' : 'Repo updates',
              brand: input.hasGitHub ? 'github' : undefined,
            },
            { kind: 'table', label: 'Release Tracker' },
            { kind: 'agent', label: 'Release Notes Agent' },
            {
              kind: 'workflow',
              label: input.hasSlack ? 'Weekly Slack Brief' : 'Weekly Digest',
              brand: input.hasSlack ? 'slack' : undefined,
            },
          ],
        },
        preview: livePreviews.github ?? {
          kind: 'dry-run',
          sourceLabel: 'Sample system setup',
          summary: 'Three assets created step-by-step with your approval',
          items: [
            { title: 'Release Tracker table', subtitle: 'PR, owner, risk level, target release', meta: 'Table' },
            { title: 'Release Notes Agent', subtitle: 'Summarizes merged changes and highlights', meta: 'Agent' },
            { title: 'Weekly Digest workflow', subtitle: 'Shares ship readiness every week', meta: 'Workflow' },
          ],
        },
        ctaLabel: 'Build system',
        action: {
          kind: 'prompt',
          prompt: `Set up an Engineering Release System with three connected pieces: (1) a "Release Tracker" table for PRs, owners, risk, and release status, (2) a "Release Notes Agent" that summarizes merged work${input.hasGitHub ? ' from GitHub' : ''}, and (3) a weekly digest workflow${input.hasSlack ? ' posting to Slack' : ''}. Walk me through each approval card before saving or activating.`,
        },
        facts: {
          direction,
          hasGitHub: input.hasGitHub,
          hasSlack: input.hasSlack,
          tables: input.tables.length,
          workflows: input.workflows.length,
        },
      }),
    );
  }

  if (
    (direction === 'support' || (input.google.gmail && input.hasSlack)) &&
    !hasCoveredSystemStack(input, customAgents, /\b(support|tickets?|triage|escalations?|customers?|helpdesk)\b/i)
  ) {
    const brands: CoachBrand[] = [
      ...(input.google.gmail ? (['gmail'] as const) : []),
      ...(input.hasSlack ? (['slack'] as const) : []),
    ];
    cards.push(
      makeCard({
        id: 'system-support-escalation',
        kind: 'action',
        category: 'system',
        title: 'Support Escalation System',
        description:
          'Wire an inbound Ticket Queue table, a Triage Agent for priority replies, and escalation alerts in one coordinated setup.',
        visual: 'inbox',
        brands,
        bundle: {
          steps: [
            {
              kind: 'source',
              label: input.google.gmail ? 'Gmail Inbox' : 'Inbound Mail',
              brand: input.google.gmail ? 'gmail' : undefined,
            },
            { kind: 'table', label: 'Ticket Queue' },
            { kind: 'agent', label: 'Triage Agent' },
            {
              kind: 'destination',
              label: input.hasSlack ? 'Slack Alerts' : 'Priority Summary',
              brand: input.hasSlack ? 'slack' : undefined,
            },
          ],
        },
        preview: livePreviews.gmail ?? {
          kind: 'dry-run',
          sourceLabel: 'Sample system setup',
          summary: 'Three assets created step-by-step with your approval',
          items: [
            { title: 'Ticket Queue table', subtitle: 'Customer, severity, owner, SLA status', meta: 'Table' },
            { title: 'Support Triage Agent', subtitle: 'Categorizes requests and drafts replies', meta: 'Agent' },
            { title: 'Escalation alerts', subtitle: 'Flags urgent customer threads quickly', meta: 'Workflow' },
          ],
        },
        ctaLabel: 'Build system',
        action: {
          kind: 'prompt',
          prompt: `Build a Support Escalation System with three connected pieces: (1) a "Ticket Queue" table tracking customer, severity, owner, and SLA status, (2) a "Support Triage Agent" that categorizes urgent threads and drafts replies${input.google.gmail ? ' from Gmail' : ''}, and (3) an escalation workflow${input.hasSlack ? ' routing urgent items to Slack' : ''}. Ask for my approval on each asset before saving.`,
        },
        facts: {
          direction,
          hasGmail: input.google.gmail,
          hasSlack: input.hasSlack,
          tables: input.tables.length,
          workflows: input.workflows.length,
        },
      }),
    );
  }

  if (
    direction === 'marketing' &&
    !hasCoveredSystemStack(input, customAgents, /\b(campaigns?|content|launch|editorial|marketing|newsletter)\b/i)
  ) {
    const brands: CoachBrand[] = [
      ...(input.google.drive ? (['google-drive'] as const) : []),
      ...(input.hasSlack ? (['slack'] as const) : []),
    ];
    cards.push(
      makeCard({
        id: 'system-marketing-launch',
        kind: 'action',
        category: 'system',
        title: 'Marketing Launch System',
        description:
          'Combine a Campaign Calendar table, a Launch Copy Agent, and a weekly status workflow so every launch stays on track.',
        visual: 'table',
        brands,
        bundle: {
          steps: [
            {
              kind: 'source',
              label: input.google.drive ? 'Drive Briefs' : 'Campaign Docs',
              brand: input.google.drive ? 'google-drive' : undefined,
            },
            { kind: 'table', label: 'Campaign Calendar' },
            { kind: 'agent', label: 'Launch Copy Agent' },
            {
              kind: 'workflow',
              label: input.hasSlack ? 'Weekly Slack Check' : 'Weekly Status Brief',
              brand: input.hasSlack ? 'slack' : undefined,
            },
          ],
        },
        preview: {
          kind: 'dry-run',
          sourceLabel: 'Sample system setup',
          summary: 'Three assets created step-by-step with your approval',
          items: [
            { title: 'Campaign Calendar table', subtitle: 'Launch date, channel, owner, readiness', meta: 'Table' },
            { title: 'Launch Copy Agent', subtitle: 'Drafts messaging grounded in your briefs', meta: 'Agent' },
            { title: 'Weekly Status Brief', subtitle: 'Surfaces upcoming launch milestones', meta: 'Workflow' },
          ],
        },
        ctaLabel: 'Build system',
        action: {
          kind: 'prompt',
          prompt: `Set up a Marketing Launch System with three connected pieces: (1) a "Campaign Calendar" table tracking launch date, channel, owner, and readiness, (2) a "Launch Copy Agent" grounded in our docs${input.google.drive ? ' from Google Drive' : ''}, and (3) a weekly status workflow highlighting upcoming deadlines${input.hasSlack ? ' in Slack' : ''}. Let me approve each piece before creating it.`,
        },
        facts: {
          direction,
          hasDrive: input.google.drive,
          hasSlack: input.hasSlack,
          tables: input.tables.length,
          workflows: input.workflows.length,
        },
      }),
    );
  }

  if (
    cards.length < 2 &&
    (direction === 'operations' ||
      (input.google.gmail && input.google.calendar) ||
      (cards.length === 0 && (anyGoogle || input.hasSlack))) &&
    !hasCoveredSystemStack(
      input,
      customAgents,
      /\b(brief|actions?|ops|operations?|executive|meetings?|decisions?|follow-ups?)\b/i,
    )
  ) {
    const brands: CoachBrand[] = [
      ...(input.google.calendar ? (['google-calendar'] as const) : []),
      ...(input.google.gmail ? (['gmail'] as const) : []),
      ...(input.hasSlack ? (['slack'] as const) : []),
    ];
    cards.push(
      makeCard({
        id: 'system-daily-ops',
        kind: 'action',
        category: 'system',
        title: 'Daily Executive Ops System',
        description:
          'Connect an Action Tracker table, a Chief of Staff agent, and a weekday morning briefing workflow in one guided flow.',
        visual: 'workflow',
        brands: brands.slice(0, 3),
        bundle: {
          steps: [
            {
              kind: 'source',
              label: input.google.calendar ? 'Calendar & Mail' : 'Workspace Signals',
              brand: input.google.calendar ? 'google-calendar' : input.google.gmail ? 'gmail' : undefined,
            },
            { kind: 'table', label: 'Action Tracker' },
            { kind: 'agent', label: 'Chief of Staff' },
            {
              kind: 'workflow',
              label: input.hasSlack ? 'Morning Slack Brief' : 'Morning Brief',
              brand: input.hasSlack ? 'slack' : undefined,
            },
          ],
        },
        preview: livePreviews['google-calendar'] ??
          livePreviews.gmail ?? {
            kind: 'dry-run',
            sourceLabel: 'Sample system setup',
            summary: 'Three assets created step-by-step with your approval',
            items: [
              { title: 'Action Tracker table', subtitle: 'Decision, owner, due date, status', meta: 'Table' },
              { title: 'Chief of Staff agent', subtitle: 'Prepares meeting context and follow-ups', meta: 'Agent' },
              { title: 'Morning Brief workflow', subtitle: 'Weekday priorities summary', meta: 'Workflow' },
            ],
          },
        ctaLabel: 'Build system',
        action: {
          kind: 'prompt',
          prompt: `Set up a Daily Executive Ops System with three connected pieces: (1) an "Action Tracker" table for decisions, owners, and due dates, (2) a "Chief of Staff" agent that prepares meeting context and follow-ups, and (3) a weekday morning briefing workflow${input.hasSlack ? ' posted to Slack' : ''}. Walk me through each approval card before saving.`,
        },
        facts: {
          direction,
          hasCalendar: input.google.calendar,
          hasGmail: input.google.gmail,
          hasSlack: input.hasSlack,
          tables: input.tables.length,
          workflows: input.workflows.length,
        },
      }),
    );
  }

  return cards.slice(0, 2);
}

function buildOngoingCandidates(
  input: CoachSynthesisInput,
  direction: CoachDirection | null,
  remembered: readonly CoachLearnedPreference[],
): CoachCard[] {
  const candidates: CoachCard[] = [];
  const customAgents = input.agents.filter(agent => agent.id !== budSystemAgentId);
  const rememberedTopics = new Set(remembered.map(item => item.topic));
  const anyGoogle = input.google.gmail || input.google.calendar || input.google.drive;
  const livePreviews = collectLiveProviderPreviews(input.savedRecommendations);
  const livingOps = buildLivingOpsCards(input, customAgents, livePreviews);
  const graduationCards = buildGraduationCards(input, customAgents);

  candidates.push(...livingOps.attention);
  if (input.preparedReplies === 'offer') candidates.push(preparedRepliesCard());
  if (input.referral) candidates.push(referralCard(input.referral));
  candidates.push(...graduationCards);

  const unwiredAgents = [
    ...customAgents.filter(agent => ticketAgentPattern.test(agent.name) && !agent.hasSlackBinding),
    ...customAgents.filter(agent => !ticketAgentPattern.test(agent.name) && !agent.hasSlackBinding),
  ].slice(0, 3);

  for (const agent of unwiredAgents) {
    const isTicketLike = ticketAgentPattern.test(agent.name);
    candidates.push(
      makeCard({
        id: `agent-slack-${agent.id}`,
        kind: 'action',
        title: isTicketLike ? `Set up Slack alerts for ${agent.name}` : `Connect ${agent.name} to Slack`,
        description: input.hasSlack
          ? `Pick a Slack channel so teammates can @mention ${agent.name} directly.`
          : `You created ${agent.name} — connect Slack so it can respond and post updates in channels.`,
        visual: 'channels',
        brands: ['slack'],
        ctaLabel: input.hasSlack ? 'Pick channel' : 'Connect Slack',
        action: input.hasSlack ? { kind: 'bind-slack', agentId: agent.id, agentName: agent.name } : undefined,
        choices: input.hasSlack
          ? undefined
          : [
              {
                id: 'connect-slack-for-agent',
                label: 'Connect Slack workspace',
                description: `Install Slack to route ${agent.name} updates into channels.`,
                visual: 'channels',
                brands: ['slack'],
                action: { kind: 'connect', provider: 'slack' },
              },
              {
                id: 'open-agent-slack-tab',
                label: `Review ${agent.name}`,
                description: 'Inspect instructions, permissions, and triggers.',
                visual: 'agent',
                action: { kind: 'open', destination: 'agents', entityId: agent.id, tab: 'slack' },
              },
            ],
        facts: {
          agentId: agent.id,
          hasSlack: input.hasSlack,
          hasSlackBinding: agent.hasSlackBinding,
        },
      }),
    );
  }

  if (input.signals.signedInWithGoogle) {
    const missingGoogle = missingGoogleChoices(input.google);
    if (missingGoogle.length > 0) {
      const someConnected = input.google.gmail || input.google.calendar || input.google.drive;
      const missingBrands: CoachBrand[] = [
        ...(input.google.gmail ? [] : (['gmail'] as const)),
        ...(input.google.calendar ? [] : (['google-calendar'] as const)),
        ...(input.google.drive ? [] : (['google-drive'] as const)),
      ];
      const names = missingGoogle.map(choice => choice.label.replace(/^Connect\s+/, ''));
      const singleMissing = missingGoogle.length === 1 ? missingGoogle[0] : undefined;
      candidates.push(
        makeCard({
          id: 'google-workspace-connect',
          kind: 'action',
          title: someConnected ? `Add ${names.join(' & ')}` : 'Connect Gmail, Calendar & Drive',
          description: someConnected
            ? 'Finish linking your Google apps so agents can connect emails, meetings, and docs.'
            : 'Signed in with Google? Connect your apps in one click to start working on real data.',
          visual: 'google',
          brands: missingBrands,
          ctaLabel: singleMissing ? singleMissing.label : 'Connect Google',
          action: singleMissing ? singleMissing.action : undefined,
          choices: singleMissing ? undefined : missingGoogle,
          facts: { signedInWithGoogle: true, google: input.google },
        }),
      );
    }
  }

  const unscheduledAgent = customAgents.find(agent => !agent.hasSchedule);
  if (unscheduledAgent && input.workflows.length === 0) {
    candidates.push(
      makeCard({
        id: `agent-trigger-${unscheduledAgent.id}`,
        kind: 'action',
        title: `Run ${unscheduledAgent.name} automatically`,
        description: `Set up a schedule or trigger in chat so ${unscheduledAgent.name} runs on its own.`,
        visual: 'workflow',
        brands: [],
        ctaLabel: 'Schedule in chat',
        action: {
          kind: 'prompt',
          prompt: `Help me set up an automatic schedule or trigger for my "${unscheduledAgent.name}" agent. Ask me when it should run and what it should send or update.`,
        },
        facts: { agentId: unscheduledAgent.id, hasSchedule: false, workflows: input.workflows.length },
      }),
    );
  }

  if (!rememberedTopics.has('focus') && (!input.memoryText.trim() || !direction)) {
    candidates.push(
      makeCard({
        id: 'question-focus',
        kind: 'question',
        title: 'What are you focusing on first?',
        description: `Pick one so ${assistant} tailors your agents, tables, and recommendations.`,
        visual: 'agent',
        brands: [],
        choices: [
          {
            id: 'focus-engineering',
            label: 'Engineering & shipping',
            action: {
              kind: 'answer',
              topic: 'focus',
              value: 'Engineering, GitHub PRs, issue triage, and technical operations',
            },
          },
          {
            id: 'focus-marketing',
            label: 'Marketing & growth',
            action: {
              kind: 'answer',
              topic: 'focus',
              value: 'Marketing campaigns, content, launches, and competitor research',
            },
          },
          {
            id: 'focus-support',
            label: 'Support & ops',
            action: {
              kind: 'answer',
              topic: 'focus',
              value: 'Customer support tickets, Slack alerts, and operations trackers',
            },
          },
          {
            id: 'focus-leadership',
            label: 'Founder & leadership',
            action: {
              kind: 'answer',
              topic: 'focus',
              value: 'Executive briefings, calendar prep, and cross-functional tracking',
            },
          },
        ],
        facts: { hasMemory: Boolean(input.memoryText.trim()), direction },
      }),
    );
  }

  if (direction === 'engineering' && !input.hasGitHub) {
    candidates.push(
      makeCard({
        id: 'direction-eng-github',
        kind: 'action',
        title: 'Connect GitHub for PR & issue context',
        description: 'Track pull requests, triage bugs, and automate release notes from your repositories.',
        visual: 'code',
        brands: ['github'],
        ctaLabel: 'Connect GitHub',
        action: { kind: 'connect', provider: 'github' },
        facts: { direction, hasGitHub: false },
      }),
    );
  }

  if (direction === 'marketing' && !input.google.drive) {
    candidates.push(
      makeCard({
        id: 'direction-mkt-drive',
        kind: 'action',
        title: 'Connect Google Drive for campaign docs',
        description: 'Pull briefs, launch plans, and sheets directly into your marketing agents.',
        visual: 'knowledge',
        brands: ['google-drive'],
        ctaLabel: 'Connect Drive',
        action: { kind: 'connect', provider: 'google', googleApp: 'drive' },
        facts: { direction, hasDrive: false },
      }),
    );
  }

  if ((direction === 'support' || direction === 'operations') && !input.hasSlack) {
    candidates.push(
      makeCard({
        id: 'direction-ops-slack',
        kind: 'action',
        title: 'Connect Slack for live alerts',
        description: 'Route ticket escalations, daily summaries, and approvals straight to Slack.',
        visual: 'channels',
        brands: ['slack'],
        ctaLabel: 'Connect Slack',
        action: { kind: 'connect', provider: 'slack' },
        facts: { direction, hasSlack: false },
      }),
    );
  }

  const firstTable = input.tables[0];
  if (firstTable && input.workflows.length === 0) {
    candidates.push(
      makeCard({
        id: `table-automate-${firstTable.id}`,
        kind: 'action',
        title: `Automate updates for ${firstTable.name}`,
        description: `Create a recurring check or alert workflow around your ${firstTable.name} table.`,
        visual: 'table',
        brands: input.hasSlack ? ['slack'] : [],
        ctaLabel: 'Explore automations',
        choices: [
          {
            id: 'table-digest',
            label: `Weekly ${firstTable.name} digest`,
            description: 'Summarize new and overdue rows for your team.',
            visual: 'workflow',
            action: {
              kind: 'prompt',
              prompt: `Build a weekly summary workflow for my "${firstTable.name}" table highlighting new, blocked, or overdue items.`,
            },
          },
          {
            id: 'table-open',
            label: `Open ${firstTable.name}`,
            description: 'Review columns, rows, and views directly.',
            visual: 'table',
            action: { kind: 'open', destination: 'tables', entityId: firstTable.id },
          },
        ],
        facts: { tableId: firstTable.id, workflows: input.workflows.length },
      }),
    );
  }

  const coveredBuildCategories = new Set<BuildCategory>();
  const hasWorkflowCard = Boolean(
    (unscheduledAgent && input.workflows.length === 0) || (firstTable && input.workflows.length === 0),
  );

  for (const item of input.savedRecommendations) {
    if (item.action.kind === 'prompt' && item.kind === 'prompt') {
      const presentation = classifyPromptRecommendation(item);
      if (presentation.category) coveredBuildCategories.add(presentation.category);
      const preview = item.preview ?? buildDryRunPreviewForPrompt(item, presentation.category);
      candidates.push(
        makeCard({
          id: `rec-${item.id}`.slice(0, 100),
          kind: 'action',
          title: item.label.slice(0, 120),
          description: presentation.description,
          visual: presentation.visual,
          brands: item.brands,
          ...(preview ? { preview } : {}),
          ctaLabel: presentation.ctaLabel,
          action: { kind: 'prompt', prompt: item.action.prompt },
          facts: { id: item.id, label: item.label, facts: item.facts ?? '' },
        }),
      );
      continue;
    }

    if (item.action.kind === 'open' && item.action.sourcePicker) {
      const picker = item.action.sourcePicker;
      const visual: CoachVisual = picker === 'github' ? 'code' : picker === 'slack' ? 'channels' : 'google';
      const brands: CoachBrand[] = picker === 'github' ? ['github'] : picker === 'slack' ? ['slack'] : ['google-drive'];
      const ctaLabel = picker === 'github' ? 'Choose repos' : picker === 'slack' ? 'Choose channels' : 'Choose sources';
      const description =
        picker === 'github'
          ? 'Pick which GitHub repositories TulipFarm indexes into workspace knowledge.'
          : picker === 'slack'
            ? 'Pick which Slack channels TulipFarm indexes into workspace knowledge.'
            : 'Pick which Google Drive files and folders TulipFarm indexes into workspace knowledge.';
      candidates.push(
        makeCard({
          id: `rec-${item.id}`.slice(0, 100),
          kind: 'action',
          title: item.label.slice(0, 120),
          description,
          visual,
          brands,
          ctaLabel,
          action: { kind: 'open', destination: item.action.destination, sourcePicker: picker },
          facts: { id: item.id, sourcePicker: picker },
        }),
      );
    }
  }

  candidates.push(
    ...buildWorkspaceGapCards(input, direction, customAgents.length, coveredBuildCategories, hasWorkflowCard),
  );

  candidates.push(...livingOps.bridges);
  candidates.push(...buildBundledSystemCards(input, direction, customAgents, livePreviews));

  if (!rememberedTopics.has('reply-style') && !/reply style|concise|detailed|bullet/i.test(input.memoryText)) {
    candidates.push(
      makeCard({
        id: 'question-reply-style',
        kind: 'question',
        title: `How should ${assistant} reply to you?`,
        description: 'Saves to your Keep personal memory for every future response.',
        visual: 'agent',
        brands: [],
        choices: [
          {
            id: 'style-concise',
            label: 'Short bullets',
            action: {
              kind: 'answer',
              topic: 'reply-style',
              value: 'Keep replies concise with scannable bullet points and lead with the answer',
            },
          },
          {
            id: 'style-action',
            label: 'Action-first drafts',
            action: {
              kind: 'answer',
              topic: 'reply-style',
              value: 'Lead with a ready-to-review draft or concrete next action before explaining',
            },
          },
          {
            id: 'style-detailed',
            label: 'Full context',
            action: {
              kind: 'answer',
              topic: 'reply-style',
              value: 'Give thorough explanations with full supporting context and trade-offs',
            },
          },
        ],
        facts: { hasStyle: false },
      }),
    );
  }

  const progressiveQuestions: CoachCard[] = [];
  if (!rememberedTopics.has('signal-channels') && input.hasSlack) {
    progressiveQuestions.push(
      makeCard({
        id: 'question-signal-channels',
        kind: 'question',
        title: `What should ${assistant} watch in Slack?`,
        description: `Helps ${assistant} separate high-signal threads from background noise in your Slack workspace.`,
        visual: 'channels',
        brands: ['slack'],
        choices: [
          {
            id: 'slack-alerts',
            label: 'Alerts & blockers',
            action: {
              kind: 'answer',
              topic: 'signal-channels',
              value: 'Focus on incident alerts, blockers, and urgent escalations',
            },
          },
          {
            id: 'slack-customers',
            label: 'Customer threads',
            action: {
              kind: 'answer',
              topic: 'signal-channels',
              value: 'Focus on customer questions, support requests, and account updates',
            },
          },
          {
            id: 'slack-eng',
            label: 'Shipping & PRs',
            action: {
              kind: 'answer',
              topic: 'signal-channels',
              value: 'Focus on pull requests, deploys, and engineering release channels',
            },
          },
          {
            id: 'slack-mentions',
            label: 'Only @mentions',
            action: {
              kind: 'answer',
              topic: 'signal-channels',
              value: 'Only flag direct @mentions and items assigned to me',
            },
          },
        ],
        facts: { hasSlack: true, hasSignalChannels: false },
      }),
    );
  }

  if (
    !rememberedTopics.has('briefing-time') &&
    (anyGoogle || input.hasSlack || customAgents.length > 0 || input.workflows.length > 0)
  ) {
    progressiveQuestions.push(
      makeCard({
        id: 'question-briefing-time',
        kind: 'question',
        title: 'When do you want your daily brief?',
        description: `${assistant} remembers your preferred schedule in Keep when proposing workflows and summaries.`,
        visual: 'workflow',
        brands: [],
        choices: [
          {
            id: 'brief-8am',
            label: '8:00 AM',
            action: {
              kind: 'answer',
              topic: 'briefing-time',
              value: '8:00 AM weekdays before standup',
            },
          },
          {
            id: 'brief-9am',
            label: '9:00 AM',
            action: {
              kind: 'answer',
              topic: 'briefing-time',
              value: '9:00 AM weekdays at the start of the workday',
            },
          },
          {
            id: 'brief-noon',
            label: 'Midday check-in',
            action: {
              kind: 'answer',
              topic: 'briefing-time',
              value: '12:00 PM midday progress and blocker check-in',
            },
          },
          {
            id: 'brief-on-demand',
            label: 'On demand only',
            action: {
              kind: 'answer',
              topic: 'briefing-time',
              value: 'On demand only — do not schedule automatic morning briefs',
            },
          },
        ],
        facts: { hasBriefingTime: false },
      }),
    );
  }

  if (
    !rememberedTopics.has('autonomy') &&
    (input.preparedReplies === 'on' || customAgents.length > 0 || input.tables.length > 0 || input.workflows.length > 0)
  ) {
    progressiveQuestions.push(
      makeCard({
        id: 'question-autonomy',
        kind: 'question',
        title: `How proactive should ${assistant} be?`,
        description: 'Sets your default operating style in Keep memory for drafts, tables, and automations.',
        visual: 'agent',
        brands: [],
        choices: [
          {
            id: 'autonomy-draft',
            label: 'Draft & ask first',
            action: {
              kind: 'answer',
              topic: 'autonomy',
              value: proactivityAnswers.draft,
            },
          },
          {
            id: 'autonomy-daily',
            label: 'Batch daily',
            action: {
              kind: 'answer',
              topic: 'autonomy',
              value: proactivityAnswers.daily,
            },
          },
          {
            id: 'autonomy-blockers',
            label: 'Blockers only',
            action: {
              kind: 'answer',
              topic: 'autonomy',
              value: proactivityAnswers.blockers,
            },
          },
        ],
        facts: { hasAutonomy: false },
      }),
    );
  }

  const nextProgressiveQuestion = progressiveQuestions.find(
    card => !input.dismissedFingerprints.has(card.fingerprint) && !input.answeredFingerprints.has(card.fingerprint),
  );
  if (nextProgressiveQuestion) {
    candidates.push(nextProgressiveQuestion);
  }
  for (const card of progressiveQuestions) {
    if (input.dismissedFingerprints.has(card.fingerprint)) {
      candidates.push(card);
    }
  }

  if (!input.hasKnowledge && !input.hasFiles) {
    candidates.push(
      makeCard({
        id: 'add-workspace-knowledge',
        kind: 'action',
        title: 'Ground answers in your docs',
        description: 'Upload specs, playbooks, or customer docs so every agent works from real context.',
        visual: 'knowledge',
        brands: [],
        ctaLabel: 'Add docs',
        choices: [
          {
            id: 'upload-files',
            label: 'Upload files',
            description: 'Add PDFs, docs, or spreadsheets directly.',
            visual: 'knowledge',
            action: { kind: 'open', destination: 'files' },
          },
          {
            id: 'connect-knowledge',
            label: 'Open Knowledge',
            description: 'Create notes or index connected tools.',
            visual: 'knowledge',
            action: { kind: 'open', destination: 'knowledge' },
          },
        ],
        facts: { hasKnowledge: false, hasFiles: false },
      }),
    );
  }

  if (!input.referral && input.signals.emailDomainKind === 'business' && !input.hasTeammates) {
    candidates.push(
      makeCard({
        id: 'invite-teammate',
        kind: 'action',
        title: 'Invite a teammate',
        description: 'Share agents, live tables, and review approvals with your team.',
        visual: 'team',
        brands: [],
        ctaLabel: 'Invite team',
        action: { kind: 'open', destination: 'members' },
        facts: { hasTeammates: false },
      }),
    );
  }

  return candidates;
}

export function synthesizeCoachState(input: CoachSynthesisInput): CoachState {
  const state = buildCoachState(input);
  return withAssistantName(input.auto ? withoutReviewStepsInCoach(state) : state, input.assistantName);
}

function buildCoachState(input: CoachSynthesisInput): CoachState {
  const customAgents = input.agents.filter(agent => agent.id !== budSystemAgentId);
  const remembered = extractRememberedPreferences(input.memoryText);
  const direction = inferCoachDirection({
    memoryText: input.memoryText,
    agents: customAgents,
    tables: input.tables,
    workflows: input.workflows,
    hasGitHub: input.hasGitHub,
  });

  const briefing = buildTeammateBriefing(input, customAgents, direction);
  const starter = buildStarterSteps(input, direction, remembered, briefing);
  const completedCount = starter.filter(step => step.completed).length;
  const starterCollapsed = input.dismissedFingerprints.has(starterCollapsedFingerprint);
  const ongoingCandidates = buildOngoingCandidates(input, direction, remembered);
  const activeCards = ongoingCandidates.filter(
    candidate =>
      !input.dismissedFingerprints.has(candidate.fingerprint) && !input.answeredFingerprints.has(candidate.fingerprint),
  );
  const dismissedCards = ongoingCandidates.filter(candidate => input.dismissedFingerprints.has(candidate.fingerprint));
  const nextCard = activeCards[0] ?? null;
  const context = {
    direction,
    connected: {
      gmail: input.google.gmail,
      calendar: input.google.calendar,
      drive: input.google.drive,
      slack: input.hasSlack,
      github: input.hasGitHub,
    },
    counts: {
      agents: customAgents.length,
      tables: input.tables.length,
      workflows: input.workflows.length,
    },
    recommendationsStatus: input.recommendationsStatus ?? 'ready',
    lastUpdatedAt: input.lastUpdatedAt ?? null,
  };

  if (!input.bubblesEnabled || input.snoozed) {
    return coachStateSchema.parse({
      mode: 'quiet',
      progress: { completed: completedCount, total: starter.length },
      starter,
      card: null,
      cards: activeCards,
      dismissed: dismissedCards,
      cooldownUntil: input.snoozed ? (input.cooldownUntil ?? null) : null,
      signals: input.signals,
      context,
      remembered,
      briefing,
    });
  }

  const starterThreshold = Math.min(3, starter.length);
  const showStarter = starter.length > 0 && completedCount < starterThreshold && !starterCollapsed;

  if (showStarter) {
    return coachStateSchema.parse({
      mode: 'starter',
      progress: { completed: completedCount, total: starter.length },
      starter,
      card: nextCard,
      cards: activeCards,
      dismissed: dismissedCards,
      cooldownUntil: null,
      signals: input.signals,
      context,
      remembered,
      briefing,
    });
  }

  if (nextCard) {
    return coachStateSchema.parse({
      mode: 'ongoing',
      progress: { completed: completedCount, total: starter.length },
      starter,
      card: nextCard,
      cards: activeCards,
      dismissed: dismissedCards,
      cooldownUntil: null,
      signals: input.signals,
      context,
      remembered,
      briefing,
    });
  }

  return coachStateSchema.parse({
    mode: 'quiet',
    progress: { completed: completedCount, total: starter.length },
    starter,
    card: null,
    cards: activeCards,
    dismissed: dismissedCards,
    cooldownUntil: null,
    signals: input.signals,
    context,
    remembered,
    briefing,
  });
}

async function notifyCoachChange(tx: AuthorizationTransaction, workspaceId: string, membershipId: string) {
  const result = await tx.client.query(
    `SELECT COALESCE((SELECT generation FROM ${qualified(tx.schema, 'tf_recommendation_refresh')} WHERE membership_id=$1),0) AS version`,
    [membershipId],
  );
  const version = z.object({ version: z.coerce.number().int().nonnegative() }).parse(result.rows[0]).version;
  const payload = JSON.stringify({ workspaceId, membershipId, version, kind: 'changed' });
  afterCommit(tx.client, () => {
    void publishRealtimeEvent(recommendationEventChannel, payload);
  });
}

const googleScopePrefix = 'https://www.googleapis.com/auth/';
function hasGoogleScope(scopes: readonly string[], names: readonly string[]) {
  return names.some(name => scopes.includes(`${googleScopePrefix}${name}`));
}

export async function readCoachState(
  tx: CoachTransaction,
  actor: HumanActor,
  signals: CoachSignals,
  referral: CoachReferralOffer | null = null,
): Promise<CoachState> {
  if (tx.commonVersion < recommendationCompatibility.minimum) {
    return coachStateSchema.parse({
      mode: 'quiet',
      progress: { completed: 0, total: 0 },
      starter: [],
      card: null,
      signals,
    });
  }

  await lockAuthorization(tx);
  const member = await currentMember(tx, actor);
  const table = (name: string) => qualified(tx.schema, name);

  const budRow = z
    .object({
      bubbles_enabled: z.boolean(),
      snoozed_until: z.date().nullable(),
    })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT bubbles_enabled, snoozed_until FROM ${table('tf_bud_state')} WHERE membership_id=$1`,
          [actor.membershipId],
        )
      ).rows[0],
    );

  const bubblesEnabled = budRow?.bubbles_enabled ?? true;
  const snoozed = budRow?.snoozed_until ? budRow.snoozed_until.getTime() > Date.now() : false;
  const cooldownUntil = snoozed && budRow?.snoozed_until ? budRow.snoozed_until.toISOString() : null;

  const nudgeRows = z
    .array(z.object({ fingerprint: z.string(), status: z.string() }))
    .parse(
      (
        await tx.client.query(
          `SELECT fingerprint, status FROM ${table('tf_bud_nudges')} WHERE membership_id=$1 AND status IN ('dismissed','answered')`,
          [actor.membershipId],
        )
      ).rows,
    );
  const dismissedFingerprints = new Set(
    nudgeRows.filter(row => row.status === 'dismissed').map(row => row.fingerprint),
  );
  const answeredFingerprints = new Set(nudgeRows.filter(row => row.status === 'answered').map(row => row.fingerprint));

  const googleRows = z
    .array(z.object({ scopes: z.array(z.string()) }))
    .parse(
      (
        await tx.client.query(
          `SELECT scopes FROM ${table('tf_google_integrations')} WHERE membership_id=$1 AND user_id=$2 AND status='connected' AND credential IS NOT NULL LIMIT 12`,
          [actor.membershipId, actor.userId],
        )
      ).rows,
    );
  const allGoogleScopes = googleRows.flatMap(row => row.scopes);
  const google = {
    gmail:
      hasGoogleScope(allGoogleScopes, ['gmail.modify', 'gmail.readonly']) ||
      allGoogleScopes.includes('https://mail.google.com/'),
    calendar: hasGoogleScope(allGoogleScopes, [
      'calendar',
      'calendar.readonly',
      'calendar.events',
      'calendar.events.readonly',
    ]),
    drive: hasGoogleScope(allGoogleScopes, ['drive', 'drive.readonly', 'documents', 'documents.readonly']),
  };

  const replyScopes = ['gmail.modify', 'gmail.send'].map(name => `${googleScopePrefix}${name}`);
  const canPrepareReplies =
    hasMessages(tx) && googleRows.some(row => replyScopes.every(scope => row.scopes.includes(scope)));
  const replySettings = canPrepareReplies
    ? z
        .object({ enabled: z.boolean() })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT enabled FROM ${table('tf_message_sources')} WHERE membership_id=$1 AND app='gmail'`,
              [actor.membershipId],
            )
          ).rows[0],
        )
    : undefined;
  const preparedReplies = !canPrepareReplies ? null : !replySettings ? 'offer' : replySettings.enabled ? 'on' : null;

  const { found: hasSlack } = z.object({ found: z.boolean() }).parse(
    (
      await tx.client.query(
        `SELECT EXISTS(
          SELECT 1 FROM ${table('tf_slack_installations')} i
          WHERE i.state='active' AND i.bot_credential IS NOT NULL
            AND EXISTS (SELECT 1 FROM ${table('tf_slack_installation_grants')} g WHERE g.installation_id=i.id AND
              (g.membership_id=$1 OR EXISTS(SELECT 1 FROM ${table('tf_member_teams')} mt WHERE mt.team_id=g.team_id AND mt.membership_id=$1)))
        ) AS found`,
        [actor.membershipId],
      )
    ).rows[0],
  );

  const { found: hasGitHub } = z.object({ found: z.boolean() }).parse(
    (
      await tx.client.query(
        `SELECT (
          EXISTS(
            SELECT 1 FROM ${table('tf_github_accounts')}
            WHERE owner_membership_id=$1 AND state='active' AND credential IS NOT NULL AND (expires_at IS NULL OR expires_at>now())
          )
          OR EXISTS(
            SELECT 1 FROM ${table('tf_integrations')} c
            WHERE c.enabled AND c.deleted_at IS NULL AND (
              EXISTS(SELECT 1 FROM ${table('tf_integration_person_grants')} g WHERE g.integration_id=c.id AND g.membership_id=$1 AND g.permission='use')
              OR EXISTS(SELECT 1 FROM ${table('tf_integration_grants')} g JOIN ${table('tf_member_teams')} mt ON mt.team_id=g.team_id WHERE g.integration_id=c.id AND mt.membership_id=$1 AND g.permission='use')
            )
          )
        ) AS found`,
        [actor.membershipId],
      )
    ).rows[0],
  );

  const {
    has_knowledge: hasKnowledge,
    has_files: hasFiles,
    has_teammates: hasTeammates,
    active_member_count: activeMemberCount,
    joined_existing_workspace: joinedExistingWorkspace,
  } = z
    .object({
      has_knowledge: z.boolean(),
      has_files: z.boolean(),
      has_teammates: z.boolean(),
      active_member_count: z.number().int().nonnegative(),
      joined_existing_workspace: z.boolean(),
    })
    .parse(
      (
        await tx.client.query(
          `SELECT
              EXISTS(SELECT 1 FROM ${table('tf_knowledge_sources')} WHERE owner_membership_id=$1 AND state='active') AS has_knowledge,
              EXISTS(SELECT 1 FROM ${table('tf_files')} WHERE creator_membership_id=$1 AND kind='file' AND object_owner='files' AND ready AND trashed_at IS NULL AND deleting_at IS NULL) AS has_files,
              EXISTS(
                SELECT 1 FROM ${table('tf_memberships')} WHERE removed_at IS NULL AND id<>$1
                UNION ALL
                SELECT 1 FROM ${table('tf_invitations')} WHERE revoked_at IS NULL AND consumed_membership_id IS NULL AND expires_at>now()
              ) AS has_teammates,
              (SELECT count(*)::int FROM ${table('tf_memberships')} WHERE removed_at IS NULL) AS active_member_count,
              (
                EXISTS(SELECT 1 FROM ${table('tf_invitations')} WHERE consumed_membership_id=$1)
                OR EXISTS(
                  SELECT 1 FROM ${table('tf_memberships')} older
                  JOIN ${table('tf_memberships')} self ON self.id=$1
                  WHERE older.removed_at IS NULL AND older.id<>$1 AND older.created_at < self.created_at
                )
              ) AS joined_existing_workspace`,
          [actor.membershipId],
        )
      ).rows[0],
    );

  const agentRows = z
    .array(
      z.object({
        id: z.uuid(),
        name: z.string(),
        instructions: z.string(),
        has_slack_binding: z.boolean(),
        has_schedule: z.boolean(),
      }),
    )
    .parse(
      (
        await tx.client.query(
          `SELECT a.id,
            left(COALESCE(d.definition->>'name', a.display_name), 120) AS name,
            left(COALESCE(d.definition->>'instructions', ''), 600) AS instructions,
            EXISTS(
              SELECT 1 FROM ${table('tf_slack_channel_attachments')} s
              JOIN ${table('tf_slack_installations')} i ON i.id=s.installation_id AND i.generation=s.generation AND i.state='active'
              WHERE s.agent_id=a.id
            ) AS has_slack_binding,
            EXISTS(
              SELECT 1 FROM ${table('tf_workflows')} w
              JOIN ${table('tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.active_revision
              WHERE w.enabled AND w.archived_at IS NULL AND w.next_run_at IS NOT NULL
                AND r.definition::text LIKE '%' || a.id::text || '%'
            ) AS has_schedule
          FROM ${table('tf_agents')} a
          LEFT JOIN LATERAL (
            SELECT v.definition_revision FROM ${table('tf_agent_activations')} v
            WHERE v.agent_id=a.id AND v.revoked_at IS NULL
            ORDER BY v.activated_at DESC NULLS LAST, v.id DESC LIMIT 1
          ) active ON true
          LEFT JOIN ${table('tf_agent_definitions')} d ON d.agent_id=a.id AND d.revision=COALESCE(active.definition_revision, a.saved_revision)
          WHERE a.enabled AND a.deleted_at IS NULL AND a.id<>$2 AND ${definitionGrantPredicate(tx, 'agent', 'a.id', '$1', "'read'")}
          ORDER BY a.id DESC LIMIT 12`,
          [actor.membershipId, budSystemAgentId],
        )
      ).rows,
    );

  const tableGrant =
    member.role === 'admin'
      ? 'true'
      : await humanTableGrantPredicate(tx, {
          membershipId: '$1',
          assetId: 'generation.table_id',
          permissions: "ARRAY['table.row.read']::text[]",
        });
  const tableRows = z
    .array(
      z.object({
        id: z.uuid(),
        name: z.string(),
        created_at: z.date(),
        live_rows: z.number().int().nonnegative(),
        last_updated_at: z.date().nullable(),
      }),
    )
    .parse(
      (
        await tx.client.query(
          `SELECT generation.table_id AS id,
            left(COALESCE(generation.definition->>'label', 'Table'), 120) AS name,
            c.created_at,
            COALESCE(stats.live_rows, 0)::int AS live_rows,
            stats.last_updated_at
          FROM ${table('tf_table_generations')} generation
          JOIN ${table('tf_table_catalog')} c ON c.id=generation.table_id
          LEFT JOIN LATERAL (
            SELECT count(*) FILTER (WHERE live) AS live_rows,
              max(updated_at) FILTER (WHERE live) AS last_updated_at
            FROM ${table('tf_table_identities')} i
            WHERE i.table_id=generation.table_id
          ) stats ON true
          WHERE generation.state='active' AND c.archived_at IS NULL AND ${tableGrant}
            AND NOT EXISTS (SELECT 1 FROM ${table('tf_system_tables')} s WHERE s.table_id=generation.table_id)
          ORDER BY generation.table_id DESC LIMIT 12`,
          member.role === 'admin' ? [] : [actor.membershipId],
        )
      ).rows,
    );

  const recovers = tx.commonVersion >= workflowRecoveryCommonVersion;
  const workflowRows = z
    .array(
      z.object({
        id: z.uuid(),
        name: z.string(),
        definition_text: z.string(),
        latest_run_status: z.string().nullable(),
        latest_run_error: z.string().nullable(),
        failed_runs_7d: z.number().int().nonnegative(),
      }),
    )
    .parse(
      (
        await tx.client.query(
          `SELECT w.id,
            left(COALESCE(r.definition->>'name', 'Workflow'), 120) AS name,
            left(COALESCE(r.definition::text, ''), 1200) AS definition_text,
            ${recovers ? 'CASE WHEN latest_run.recovering THEN NULL ELSE latest_run.status END' : 'latest_run.status'} AS latest_run_status,
            ${recovers ? "CASE WHEN latest_run.recovering THEN '' ELSE left(COALESCE(latest_run.error, ''), 160) END" : "left(COALESCE(latest_run.error, ''), 160)"} AS latest_run_error,
            COALESCE(failed_runs.failed_count, 0)::int AS failed_runs_7d
          FROM ${table('tf_workflows')} w
          JOIN ${table('tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.active_revision
          LEFT JOIN LATERAL (
            SELECT wr.status, wr.error${recovers ? `,(COALESCE(wr.recovery_state IN ('held','failed'),false) OR EXISTS (SELECT 1 FROM ${table('tf_workflow_recoveries')} v WHERE v.workflow_id=w.id AND v.ended_at IS NULL)) AS recovering` : ''}
            FROM ${table('tf_workflow_runs')} wr
            WHERE wr.workflow_id=w.id
              AND ((wr.sponsorship_id IS NULL AND wr.membership_id=$1) OR (wr.sponsorship_id IS NOT NULL AND COALESCE(w.sponsor_membership_id, wr.membership_id)=$1))
            ORDER BY wr.created_at DESC
            LIMIT 1
          ) latest_run ON true
          LEFT JOIN LATERAL (
            SELECT count(*)::int AS failed_count
            FROM ${table('tf_workflow_runs')} wr
            WHERE wr.workflow_id=w.id
              AND ((wr.sponsorship_id IS NULL AND wr.membership_id=$1) OR (wr.sponsorship_id IS NOT NULL AND COALESCE(w.sponsor_membership_id, wr.membership_id)=$1))
              AND wr.status IN ('failed','blocked')
              ${recovers ? "AND COALESCE(wr.recovery_state,'unsafe')='unsafe'" : ''}
              AND wr.created_at >= now() - interval '7 days'
          ) failed_runs ON true
          WHERE w.enabled AND w.archived_at IS NULL AND ${readableWorkflow(tx, 'w', '$1')}
          ORDER BY w.id DESC LIMIT 12`,
          [actor.membershipId],
        )
      ).rows,
    );

  const stalledKnowledgeRows = z
    .array(
      z.object({
        provider: z.enum(['note', 'file', 'google', 'slack', 'github', 'confluence', 'jira']),
        state: z.enum(['paused', 'disconnected']),
        source_count: z.number().int().positive(),
      }),
    )
    .parse(
      (
        await tx.client.query(
          `SELECT provider, state, count(*)::int AS source_count
          FROM ${table('tf_knowledge_sources')}
          WHERE owner_membership_id=$1 AND state IN ('paused','disconnected')
          GROUP BY provider, state
          ORDER BY provider, state
          LIMIT 6`,
          [actor.membershipId],
        )
      ).rows,
    );

  const recentChatPromptRows = z
    .array(
      z.object({
        conversation_id: z.uuid(),
        text: z.string(),
        created_at: z.date(),
      }),
    )
    .parse(
      (
        await tx.client.query(
          `SELECT c.id AS conversation_id,
            left(p.text, 400) AS text,
            m.created_at
          FROM ${table('tf_conversations')} c
          JOIN ${table('tf_conversation_messages')} m ON m.conversation_id=c.id
          JOIN LATERAL (
            SELECT string_agg(part.text, ' ' ORDER BY part.ordinal) AS text
            FROM ${table('tf_conversation_parts')} part
            WHERE part.conversation_id=m.conversation_id
              AND part.message_id=m.id
              AND part.kind='text'
              AND part.text IS NOT NULL
          ) p ON true
          WHERE c.owner_membership_id=$1
            AND m.membership_id=$1
            AND m.author_kind='human'
            AND c.deleted_at IS NULL
            AND c.archived_at IS NULL
            AND m.created_at >= now() - interval '30 days'
            AND p.text IS NOT NULL
            AND length(trim(p.text)) >= 18
          ORDER BY m.created_at DESC
          LIMIT 80`,
          [actor.membershipId],
        )
      ).rows,
    );

  const usedEnough =
    referral !== null &&
    (tx.commonVersion ?? 0) >= modelUsageVersion &&
    (
      await tx.client.query(
        `SELECT 1 FROM ${table('tf_conversation_messages')} q
        JOIN ${table('tf_conversation_turns')} t ON t.source_message_id=q.id AND t.status='completed'
        WHERE q.membership_id=$1 AND EXISTS (SELECT 1 FROM ${table('tf_model_usage')} u
          WHERE u.flow_id=q.conversation_id::text AND u.membership_id=$1 AND u.activity='chat')
        LIMIT $2`,
        [actor.membershipId, referral.promptAfterReplies],
      )
    ).rows.length >= referral.promptAfterReplies;

  const memory = await readPersonalMemory(tx, actor).catch((error: unknown) => {
    if (error instanceof PersonalMemoryUnavailable) return undefined;
    throw error;
  });

  const saved = await readSavedRecommendations(tx, actor.membershipId);
  const refreshRow = z
    .object({ updated_at: z.date().nullable(), has_snapshot: z.boolean() })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT COALESCE(s.generated_at, r.updated_at) AS updated_at,
            (s.membership_id IS NOT NULL AND s.policy=$2) AS has_snapshot
          FROM ${table('tf_recommendation_refresh')} r
          FULL JOIN ${table('tf_recommendation_snapshots')} s USING (membership_id)
          WHERE COALESCE(r.membership_id, s.membership_id)=$1`,
          [actor.membershipId, recommendationPolicy],
        )
      ).rows[0],
    );
  const savedRecommendations = saved.status === 'ready' || refreshRow?.has_snapshot ? saved.items : [];

  return synthesizeCoachState({
    assistantName: await readAssistantName(tx, actor),
    auto: await isAutoMode(tx),
    signals,
    referral: usedEnough ? referral : null,
    bubblesEnabled,
    snoozed,
    cooldownUntil,
    dismissedFingerprints,
    answeredFingerprints,
    google,
    preparedReplies,
    hasSlack,
    hasGitHub,
    hasKnowledge,
    hasFiles,
    hasTeammates,
    joinedExistingWorkspace,
    activeMemberCount,
    memoryText: memory?.content ?? '',
    agents: agentRows.map(row => ({
      id: row.id,
      name: row.name,
      instructions: row.instructions,
      hasSlackBinding: row.has_slack_binding,
      hasSchedule: row.has_schedule,
    })),
    tables: tableRows.map(row => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at.toISOString(),
      liveRows: row.live_rows,
      lastUpdatedAt: row.last_updated_at ? row.last_updated_at.toISOString() : null,
    })),
    workflows: workflowRows.map(row => ({
      id: row.id,
      name: row.name,
      definitionText: row.definition_text,
      latestRunStatus: row.latest_run_status,
      latestRunError: row.latest_run_error || null,
      failedRuns7d: row.failed_runs_7d,
    })),
    stalledKnowledgeSources: stalledKnowledgeRows.map(row => ({
      provider: row.provider,
      state: row.state,
      count: row.source_count,
    })),
    recentChatPrompts: recentChatPromptRows.map(row => ({
      conversationId: row.conversation_id,
      text: row.text,
      createdAt: row.created_at.toISOString(),
    })),
    savedRecommendations,
    recommendationsStatus: saved.status,
    lastUpdatedAt: refreshRow?.updated_at ? refreshRow.updated_at.toISOString() : null,
  });
}

const sidebarCooldownMs = 3_600_000;

async function applySidebarCooldown(tx: CoachTransaction, membershipId: string) {
  const pausedUntil = new Date(Date.now() + sidebarCooldownMs).toISOString();
  await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_bud_state')}(membership_id, onboarding, snoozed_until)
    VALUES ($1, 'ineligible', $2::timestamptz)
    ON CONFLICT (membership_id) DO UPDATE
      SET snoozed_until = GREATEST(COALESCE(${qualified(tx.schema, 'tf_bud_state')}.snoozed_until, EXCLUDED.snoozed_until), EXCLUDED.snoozed_until)`,
    [membershipId, pausedUntil],
  );
}

export async function dismissCoachCard(
  tx: CoachTransaction,
  actor: HumanActor,
  input: { fingerprint: string; suggestionId: string; pauseSidebar?: boolean | undefined },
) {
  await lockAuthorization(tx);
  await currentMember(tx, actor);
  await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_bud_nudges')}(membership_id, fingerprint, suggestion_id, status)
    VALUES ($1, $2, $3, 'dismissed')
    ON CONFLICT (membership_id, fingerprint) DO UPDATE SET status='dismissed', suggestion_id=EXCLUDED.suggestion_id`,
    [actor.membershipId, input.fingerprint, input.suggestionId],
  );
  if (input.pauseSidebar !== false) {
    await applySidebarCooldown(tx, actor.membershipId);
  }
  await notifyCoachChange(tx, tx.workspaceId, actor.membershipId);
}

export async function restoreCoachCard(tx: CoachTransaction, actor: HumanActor, input: { fingerprint: string }) {
  await lockAuthorization(tx);
  await currentMember(tx, actor);
  await tx.client.query(
    `DELETE FROM ${qualified(tx.schema, 'tf_bud_nudges')} WHERE membership_id=$1 AND fingerprint=$2 AND status='dismissed'`,
    [actor.membershipId, input.fingerprint],
  );
  await notifyCoachChange(tx, tx.workspaceId, actor.membershipId);
}

export async function refreshCoachRecommendations(tx: CoachTransaction, actor: HumanActor) {
  await lockAuthorization(tx);
  await currentMember(tx, actor);
  await recordRecommendationChange(tx, {
    id: randomUUID(),
    kind: 'repair',
    sourceId: `${coachRefreshSourcePrefix}${actor.membershipId}`,
    membershipIds: [actor.membershipId],
  });
  await tx.client.query(
    `UPDATE ${qualified(tx.schema, 'tf_recommendation_refresh')}
    SET due_at=LEAST(COALESCE(due_at, clock_timestamp()), clock_timestamp()), updated_at=clock_timestamp()
    WHERE membership_id=$1 AND status='pending'`,
    [actor.membershipId],
  );
  await notifyCoachChange(tx, tx.workspaceId, actor.membershipId);
}

export async function snoozeCoach(tx: CoachTransaction, actor: HumanActor, hours: 0 | 1 | 4 | 24 | 48) {
  await lockAuthorization(tx);
  await currentMember(tx, actor);
  const snoozedUntil = hours === 0 ? null : new Date(Date.now() + hours * 3_600_000).toISOString();
  await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_bud_state')}(membership_id, onboarding, snoozed_until)
    VALUES ($1, 'ineligible', $2::timestamptz)
    ON CONFLICT (membership_id) DO UPDATE SET snoozed_until=EXCLUDED.snoozed_until`,
    [actor.membershipId, snoozedUntil],
  );
  await notifyCoachChange(tx, tx.workspaceId, actor.membershipId);
}

type MemoryTransaction = Omit<CoachTransaction, 'commonVersion'>;
const optionalMemory = (tx: MemoryTransaction, actor: HumanActor) =>
  readPersonalMemory(tx, actor).catch((error: unknown) => {
    if (error instanceof PersonalMemoryUnavailable) return undefined;
    throw error;
  });

async function rememberPreference(tx: MemoryTransaction, actor: HumanActor, topic: CoachTopic, value: string) {
  const memory = await optionalMemory(tx, actor);
  if (!memory) return;
  const next = upsertMemoryPreferenceLine(memory.content, topic, value);
  if (next === memory.content.trim()) return;
  await replacePersonalMemory(tx, actor, next, memory.revision).catch((error: unknown) => {
    if (error instanceof PersonalMemoryUnavailable) return;
    throw error;
  });
}

export const proactivityMemory = {
  async read(tx: MemoryTransaction, actor: HumanActor): Promise<ProactivityMode | null> {
    const memory = await optionalMemory(tx, actor);
    const saved = extractRememberedPreferences(memory?.content ?? '').find(item => item.topic === 'autonomy');
    return saved ? proactivityFromAnswer(saved.value) : null;
  },
  async save(tx: MemoryTransaction, actor: HumanActor, mode: ProactivityMode) {
    await rememberPreference(tx, actor, 'autonomy', proactivityAnswers[mode]);
    await notifyCoachChange(tx, tx.workspaceId, actor.membershipId);
  },
};

export async function answerCoachQuestion(
  tx: CoachTransaction,
  actor: HumanActor,
  input: {
    fingerprint: string;
    suggestionId: string;
    topic: CoachTopic;
    value: string;
    pauseSidebar?: boolean | undefined;
    timeZone?: string | undefined;
  },
) {
  await lockAuthorization(tx);
  await currentMember(tx, actor);
  const proactivity = input.topic === 'autonomy' ? proactivityFromAnswer(input.value) : null;
  if (proactivity) await saveProactivity(tx, actor.membershipId, { mode: proactivity, timeZone: input.timeZone });
  await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_bud_nudges')}(membership_id, fingerprint, suggestion_id, status)
    VALUES ($1, $2, $3, 'answered')
    ON CONFLICT (membership_id, fingerprint) DO UPDATE SET status='answered', suggestion_id=EXCLUDED.suggestion_id`,
    [actor.membershipId, input.fingerprint, input.suggestionId],
  );
  await rememberPreference(tx, actor, input.topic, input.value);
  if (input.pauseSidebar !== false) {
    await applySidebarCooldown(tx, actor.membershipId);
  }
  await recordRecommendationChange(tx, {
    id: randomUUID(),
    kind: 'memory',
    sourceId: actor.membershipId,
    membershipIds: [actor.membershipId],
    invalidate: false,
  });
  await notifyCoachChange(tx, tx.workspaceId, actor.membershipId);
}

export async function setCoachStarterCollapsed(tx: CoachTransaction, actor: HumanActor, collapsed: boolean) {
  await lockAuthorization(tx);
  await currentMember(tx, actor);
  if (collapsed) {
    await tx.client.query(
      `INSERT INTO ${qualified(tx.schema, 'tf_bud_nudges')}(membership_id, fingerprint, suggestion_id, status)
      VALUES ($1, $2, 'coach-starter-collapsed', 'dismissed')
      ON CONFLICT (membership_id, fingerprint) DO UPDATE SET status='dismissed'`,
      [actor.membershipId, starterCollapsedFingerprint],
    );
  } else {
    await tx.client.query(
      `DELETE FROM ${qualified(tx.schema, 'tf_bud_nudges')} WHERE membership_id=$1 AND fingerprint=$2`,
      [actor.membershipId, starterCollapsedFingerprint],
    );
  }
  await notifyCoachChange(tx, tx.workspaceId, actor.membershipId);
}
