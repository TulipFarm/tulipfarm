export type SidebarGroupBy = 'project' | 'flat';
export type SidebarOrderBy = 'manual' | 'updated';
export type SidebarArchiveFilter = 'hide-archived' | 'all' | 'archived-only';
export type SidebarItemKind = 'chat' | 'agent-chat' | 'agent-run' | 'workflow-run';
export type MockScenario = 'ready' | 'loading' | 'empty' | 'long';

export interface SidebarItemFilters {
  chats: boolean;
  agentChats: boolean;
  agentRuns: boolean;
  workflowRuns: boolean;
}

export interface MockProject {
  id: string;
  name: string;
  isDefault?: boolean;
}

export interface MockAgent {
  id: string;
  name: string;
  role: string;
  description: string;
}

export interface MockChat {
  id: string;
  title: string;
  kind?: SidebarItemKind;
  projectId: string | null;
  agentId: string | null;
  updatedLabel: string;
  updatedMinutesAgo: number;
  manualOrder: number;
  status?: 'running' | 'answer';
  pinned: boolean;
  archived: boolean;
  isNewDraft?: boolean;
}

export const initialProjects: MockProject[] = [
  { id: 'proj-q4', name: 'Q4 launch' },
  { id: 'proj-default', name: 'Personal', isDefault: true },
  { id: 'proj-onboarding', name: 'Customer onboarding' },
];

export const initialAgents: MockAgent[] = [
  {
    id: 'agent-research',
    name: 'Research assistant',
    role: 'Market & competitor analysis',
    description:
      'Tracks competitor launches, pricing tiers, and industry reports, synthesizing structured briefs with cited sources.',
  },
  {
    id: 'agent-reviewer',
    name: 'PR reviewer',
    role: 'Code review & security checks',
    description: 'Reviews pull requests for regressions, auth edge cases, and performance issues before merge.',
  },
  {
    id: 'agent-support',
    name: 'Customer success',
    role: 'Account health & escalations',
    description:
      'Monitors account onboarding milestones, triages escalations, and drafts follow-ups grounded in workspace tables.',
  },
];

export const initialChats: MockChat[] = [
  {
    id: 'chat-new-q4',
    title: 'New chat',
    projectId: 'proj-q4',
    agentId: null,
    updatedLabel: 'now',
    updatedMinutesAgo: 0,
    manualOrder: 0,
    pinned: false,
    archived: false,
    isNewDraft: true,
  },
  {
    id: 'chat-q4-1',
    title: 'Launch checklist & press kit review',
    projectId: 'proj-q4',
    agentId: null,
    updatedLabel: '2h',
    updatedMinutesAgo: 120,
    manualOrder: 1,
    pinned: true,
    archived: false,
  },
  {
    id: 'chat-q4-2',
    title: 'Pricing page copy variations',
    projectId: 'proj-q4',
    agentId: 'agent-research',
    updatedLabel: 'now',
    updatedMinutesAgo: 1,
    manualOrder: 2,
    status: 'running',
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-def-1',
    title: 'Create automation task',
    projectId: 'proj-default',
    agentId: null,
    updatedLabel: '15m',
    updatedMinutesAgo: 15,
    manualOrder: 3,
    status: 'answer',
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-def-2',
    title: "Store team members' food preferences",
    projectId: 'proj-default',
    agentId: null,
    updatedLabel: '3d',
    updatedMinutesAgo: 4320,
    manualOrder: 4,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-def-3',
    title: 'Customize sidebar layout',
    projectId: 'proj-default',
    agentId: null,
    updatedLabel: '11d',
    updatedMinutesAgo: 15840,
    manualOrder: 5,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-def-4',
    title: 'Pomodoro Timer Plugin Creation',
    projectId: 'proj-default',
    agentId: null,
    updatedLabel: '11d',
    updatedMinutesAgo: 15900,
    manualOrder: 6,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-def-5',
    title: 'Pomodoro timer implementation plan',
    projectId: 'proj-default',
    agentId: null,
    updatedLabel: '11d',
    updatedMinutesAgo: 15960,
    manualOrder: 7,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-def-6',
    title: 'Weekly team digest workflow',
    projectId: 'proj-default',
    agentId: null,
    updatedLabel: '12d',
    updatedMinutesAgo: 17280,
    manualOrder: 8,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-def-7',
    title: 'Invoice follow-up templates',
    projectId: 'proj-default',
    agentId: null,
    updatedLabel: '14d',
    updatedMinutesAgo: 20160,
    manualOrder: 9,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-def-8',
    title: 'Q3 customer feedback synthesis',
    projectId: 'proj-default',
    agentId: null,
    updatedLabel: '18d',
    updatedMinutesAgo: 25920,
    manualOrder: 10,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-def-9',
    title: 'Old sprint retrospective notes',
    projectId: 'proj-default',
    agentId: null,
    updatedLabel: '24d',
    updatedMinutesAgo: 34560,
    manualOrder: 11,
    pinned: false,
    archived: true,
  },
  {
    id: 'chat-onb-1',
    title: 'Welcome email sequence for new teams',
    projectId: 'proj-onboarding',
    agentId: 'agent-support',
    updatedLabel: '4d',
    updatedMinutesAgo: 5760,
    manualOrder: 12,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-onb-2',
    title: 'First-week activation checklist',
    projectId: 'proj-onboarding',
    agentId: null,
    updatedLabel: '6d',
    updatedMinutesAgo: 8640,
    manualOrder: 13,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-agent-1',
    title: 'Compare competitor onboarding flows',
    projectId: 'proj-default',
    agentId: 'agent-research',
    updatedLabel: '40m',
    updatedMinutesAgo: 40,
    manualOrder: 14,
    status: 'answer',
    pinned: true,
    archived: false,
  },
  {
    id: 'chat-agent-2',
    title: 'Summarize enterprise AI adoption benchmarks',
    projectId: 'proj-default',
    agentId: 'agent-research',
    updatedLabel: '2d',
    updatedMinutesAgo: 2880,
    manualOrder: 15,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-agent-3',
    title: 'Review newly opened GitHub PRs',
    projectId: 'proj-default',
    agentId: 'agent-reviewer',
    updatedLabel: 'now',
    updatedMinutesAgo: 2,
    manualOrder: 16,
    status: 'running',
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-agent-4',
    title: 'Audit auth middleware error handling',
    projectId: 'proj-q4',
    agentId: 'agent-reviewer',
    updatedLabel: '5d',
    updatedMinutesAgo: 7200,
    manualOrder: 17,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-agent-5',
    title: 'Draft renewal check-in for Acme Corp',
    projectId: 'proj-onboarding',
    agentId: 'agent-support',
    updatedLabel: '1d',
    updatedMinutesAgo: 1500,
    manualOrder: 18,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-agent-6',
    title: 'Triage priority billing tickets',
    projectId: 'proj-default',
    agentId: 'agent-support',
    updatedLabel: '9d',
    updatedMinutesAgo: 12960,
    manualOrder: 19,
    pinned: false,
    archived: false,
  },
  {
    id: 'chat-agent-7',
    title: 'Archived onboarding escalation',
    projectId: null,
    agentId: 'agent-support',
    updatedLabel: '21d',
    updatedMinutesAgo: 30240,
    manualOrder: 20,
    pinned: false,
    archived: true,
  },
  {
    id: 'run-agent-1',
    title: 'Nightly competitor pricing scan',
    kind: 'agent-run',
    projectId: 'proj-q4',
    agentId: 'agent-research',
    updatedLabel: '18m',
    updatedMinutesAgo: 18,
    manualOrder: 21,
    status: 'running',
    pinned: false,
    archived: false,
  },
  {
    id: 'run-agent-2',
    title: 'PR #942 security audit run',
    kind: 'agent-run',
    projectId: 'proj-default',
    agentId: 'agent-reviewer',
    updatedLabel: '3h',
    updatedMinutesAgo: 180,
    manualOrder: 22,
    pinned: false,
    archived: false,
  },
  {
    id: 'run-workflow-1',
    title: 'Weekly launch metrics digest',
    kind: 'workflow-run',
    projectId: 'proj-q4',
    agentId: null,
    updatedLabel: '12m',
    updatedMinutesAgo: 12,
    manualOrder: 23,
    status: 'running',
    pinned: false,
    archived: false,
  },
  {
    id: 'run-workflow-2',
    title: 'Sync new signups to onboarding table',
    kind: 'workflow-run',
    projectId: 'proj-onboarding',
    agentId: null,
    updatedLabel: '4h',
    updatedMinutesAgo: 240,
    manualOrder: 24,
    pinned: false,
    archived: false,
  },
];
