export const onboardingGoals = [
  { id: 'customers', label: 'Win more customers' },
  { id: 'customer-messages', label: 'Answer customer messages' },
  { id: 'admin', label: 'Handle admin and paperwork' },
  { id: 'household', label: 'Run the household' },
  { id: 'other', label: 'Something else' },
] as const;
export type OnboardingGoalId = (typeof onboardingGoals)[number]['id'];
export const onboardingGoalIds = onboardingGoals.map(goal => goal.id) as [OnboardingGoalId, ...OnboardingGoalId[]];

export const onboardingPersonas = ['solo', 'small-business', 'agency', 'nonprofit', 'family', 'other'] as const;
export type OnboardingPersona = (typeof onboardingPersonas)[number];

export const onboardingWorkAreas = [
  { id: 'engineering', label: 'Engineering' },
  { id: 'design', label: 'Design' },
  { id: 'marketing', label: 'Marketing' },
  { id: 'customer-support', label: 'Customer Support' },
  { id: 'product', label: 'Product' },
  { id: 'ops-finance', label: 'Ops & Finance' },
  { id: 'recruiting-people', label: 'Recruiting & People' },
  { id: 'sales', label: 'Sales' },
  { id: 'productivity', label: 'Productivity' },
] as const;
export type OnboardingWorkAreaId = (typeof onboardingWorkAreas)[number]['id'];
export const onboardingWorkAreaIds = onboardingWorkAreas.map(area => area.id) as [
  OnboardingWorkAreaId,
  ...OnboardingWorkAreaId[],
];

export const onboardingTools = [
  { id: 'google', label: 'Google Workspace' },
  { id: 'microsoft', label: 'Microsoft 365' },
  { id: 'notion', label: 'Notion' },
  { id: 'slack', label: 'Slack' },
  { id: 'github', label: 'GitHub' },
  { id: 'linear', label: 'Linear' },
  { id: 'jira', label: 'Jira' },
  { id: 'confluence', label: 'Confluence' },
  { id: 'figma', label: 'Figma' },
  { id: 'hubspot', label: 'HubSpot' },
  { id: 'stripe', label: 'Stripe' },
  { id: 'calendly', label: 'Calendly' },
  { id: 'trello', label: 'Trello' },
  { id: 'clickup', label: 'ClickUp' },
  { id: 'asana', label: 'Asana' },
  { id: 'airtable', label: 'Airtable' },
  { id: 'zendesk', label: 'Zendesk' },
  { id: 'dropbox', label: 'Dropbox' },
  { id: 'gmail', label: 'Gmail' },
  { id: 'google-calendar', label: 'Google Calendar' },
  { id: 'google-drive', label: 'Google Drive' },
  { id: 'google-sheets', label: 'Google Sheets' },
  { id: 'gitlab', label: 'GitLab' },
  { id: 'shopify', label: 'Shopify' },
  { id: 'discord', label: 'Discord' },
] as const;
export type OnboardingToolId = (typeof onboardingTools)[number]['id'];

export const onboardingAgentTemplates = [
  {
    id: 'chief-of-staff',
    name: 'Chief of Staff',
    description: 'Scans Slack, email, and calendar and delivers a readout on what needs your attention.',
    instructions:
      'Review my recent messages, upcoming meetings, and open priorities. Summarize what needs my attention today, flag blockers, and draft quick next steps for my approval.',
    workAreas: ['productivity', 'product', 'ops-finance'],
    tools: ['slack', 'google', 'gmail', 'google-calendar', 'notion'],
  },
  {
    id: 'daily-briefing-writer',
    name: 'Daily Briefing Writer',
    description: 'Delivers a tight daily brief of only the updates and priorities that matter to you.',
    instructions:
      'Every morning, compile a concise briefing covering my top priorities, key team updates, and upcoming meetings. Keep it scannable with clear action items.',
    workAreas: ['productivity', 'product', 'marketing'],
    tools: ['google', 'gmail', 'google-calendar', 'slack', 'notion'],
  },
  {
    id: 'executive-assistant',
    name: 'Executive Assistant',
    description: 'Prepares meeting briefs, tracks follow-ups, and keeps your calendar organized.',
    instructions:
      'Before each meeting, prepare a short brief with attendee context, recent emails, and open action items. After meetings, help organize follow-ups and reminders.',
    workAreas: ['productivity', 'sales', 'ops-finance'],
    tools: ['google', 'google-calendar', 'gmail', 'calendly', 'microsoft'],
  },
  {
    id: 'inbox-manager',
    name: 'Inbox Manager',
    description: 'Triages email, surfaces urgent threads, and drafts replies for your approval.',
    instructions:
      'Triage incoming emails by urgency, highlight messages that need a response today, and draft clear, concise replies for my review before sending.',
    workAreas: ['productivity', 'customer-support', 'sales'],
    tools: ['gmail', 'google', 'microsoft', 'slack'],
  },
  {
    id: 'bug-pr-triage',
    name: 'Bug & PR Triage',
    description: 'Summarizes open issues and pull requests, flags regressions, and posts updates.',
    instructions:
      'Triage incoming bug reports and pull requests, summarize context from linked issues and commits, identify missing details, and draft status updates for the team.',
    workAreas: ['engineering', 'product'],
    tools: ['github', 'gitlab', 'linear', 'jira', 'slack'],
  },
  {
    id: 'weekly-standup',
    name: 'Weekly Standup',
    description: 'Collects progress across tickets and docs into a clean weekly team update.',
    instructions:
      'Gather shipped work, in-progress items, and blockers from our project tools and summarize them into a crisp weekly standup update.',
    workAreas: ['engineering', 'product', 'design'],
    tools: ['slack', 'github', 'linear', 'jira', 'notion', 'asana', 'clickup'],
  },
  {
    id: 'invoice-chaser',
    name: 'Invoice Chaser',
    description: 'Tracks unpaid invoices and drafts polite payment follow-ups for approval.',
    instructions:
      'Track open and overdue invoices, summarize what is due this week, and draft polite payment reminder emails for my approval before sending.',
    workAreas: ['ops-finance', 'sales'],
    tools: ['stripe', 'gmail', 'google-sheets', 'google', 'airtable'],
  },
  {
    id: 'sales-forecast',
    name: 'Sales Forecast',
    description: 'Reviews active pipeline deals, highlights stalled accounts, and drafts follow-ups.',
    instructions:
      'Review our active deals, highlight accounts that have gone quiet, summarize expected closes for the week, and draft tailored follow-up messages.',
    workAreas: ['sales', 'marketing'],
    tools: ['hubspot', 'gmail', 'google-sheets', 'slack', 'calendly'],
  },
  {
    id: 'support-responder',
    name: 'Support Responder',
    description: 'Drafts accurate customer replies grounded in your docs and escalates edge cases.',
    instructions:
      'Review incoming customer questions, draft clear and helpful replies grounded in our company documentation, and flag complex or urgent issues for human review.',
    workAreas: ['customer-support'],
    tools: ['zendesk', 'gmail', 'slack', 'notion', 'confluence'],
  },
  {
    id: 'design-feedback-curator',
    name: 'Design Feedback Curator',
    description: 'Organizes design review notes, tracks open decisions, and updates specs.',
    instructions:
      'Collect design review feedback, group recurring themes, track open design questions, and summarize agreed changes for engineering and product.',
    workAreas: ['design', 'product'],
    tools: ['figma', 'notion', 'slack', 'linear', 'jira'],
  },
  {
    id: 'campaign-coordinator',
    name: 'Campaign Coordinator',
    description: 'Tracks launch deliverables, drafts campaign copy, and summarizes performance.',
    instructions:
      'Help coordinate marketing launches by tracking open deliverables, drafting channel copy variants, and summarizing campaign updates for the team.',
    workAreas: ['marketing'],
    tools: ['notion', 'slack', 'google-drive', 'hubspot', 'trello', 'asana'],
  },
  {
    id: 'recruiting-coordinator',
    name: 'Recruiting Coordinator',
    description: 'Summarizes candidate pipelines, prepares interview briefs, and tracks follow-ups.',
    instructions:
      'Track active candidates by stage, prepare concise interview prep notes for interviewers, and draft timely candidate follow-up messages for approval.',
    workAreas: ['recruiting-people'],
    tools: ['google-calendar', 'gmail', 'calendly', 'slack', 'notion', 'airtable'],
  },
] as const satisfies readonly {
  id: string;
  name: string;
  description: string;
  instructions: string;
  workAreas: readonly OnboardingWorkAreaId[];
  tools: readonly OnboardingToolId[];
}[];
export type OnboardingAgentTemplate = (typeof onboardingAgentTemplates)[number];
export type OnboardingAgentTemplateId = OnboardingAgentTemplate['id'];

export const starterAgents = [
  {
    id: 'lead-follow-up',
    name: 'Lead follow-up',
    description: 'Drafts a follow-up email for each new lead, ready for you to send.',
    goals: ['customers'],
    apps: ['Gmail', 'Google Sheets'],
  },
  {
    id: 'review-requests',
    name: 'Review requests',
    description: 'Drafts emails asking happy customers for a review.',
    goals: ['customers', 'other'],
    apps: ['Gmail', 'Google Sheets'],
  },
  {
    id: 'customer-list',
    name: 'Customer list',
    description: 'Keeps every customer and your last contact with them in one table.',
    goals: ['customers', 'customer-messages'],
    apps: ['Gmail'],
  },
  {
    id: 'meeting-prep',
    name: 'Meeting prep',
    description: 'Before each meeting, sums up who you’re meeting and your last emails.',
    goals: ['customers', 'admin', 'other'],
    apps: ['Google Calendar', 'Gmail'],
  },
  {
    id: 'email-replies',
    name: 'Email replies',
    description: 'Drafts replies to customer emails for you to check and send.',
    goals: ['customer-messages', 'other'],
    apps: ['Gmail'],
  },
  {
    id: 'common-questions',
    name: 'Common questions',
    description: 'Drafts answers to common questions from your own notes and policies.',
    goals: ['customer-messages'],
    apps: ['Google Drive', 'Google Docs'],
  },
  {
    id: 'daily-summary',
    name: 'Daily summary',
    description: 'Each morning, lists the emails and meetings that need you today.',
    goals: ['customer-messages', 'admin', 'household', 'other'],
    apps: ['Gmail', 'Google Calendar'],
  },
  {
    id: 'invoice-tracker',
    name: 'Invoice tracker',
    description: 'Tracks who owes you what and drafts polite payment reminders.',
    goals: ['admin'],
    apps: ['Gmail', 'Google Sheets'],
  },
  {
    id: 'expense-log',
    name: 'Expense log',
    description: 'Logs receipts from your inbox into a spreadsheet.',
    goals: ['admin', 'household'],
    apps: ['Gmail', 'Google Sheets'],
  },
  {
    id: 'bills-and-renewals',
    name: 'Bills and renewals',
    description: 'Tracks bills and renewal dates and reminds you before they’re due.',
    goals: ['admin', 'household'],
    apps: ['Gmail', 'Google Calendar'],
  },
  {
    id: 'family-calendar',
    name: 'Family calendar',
    description: 'Adds plans to your family calendar and drafts a weekly look-ahead.',
    goals: ['household'],
    apps: ['Google Calendar', 'Gmail'],
  },
  {
    id: 'meal-planner',
    name: 'Meal planner',
    description: 'Plans the week’s meals and turns them into a shopping list.',
    goals: ['household', 'other'],
    apps: [],
  },
] as const satisfies readonly {
  id: string;
  name: string;
  description: string;
  goals: readonly OnboardingGoalId[];
  apps: readonly string[];
}[];
export type StarterAgent = (typeof starterAgents)[number];
export type StarterAgentId = StarterAgent['id'];
export const starterAgentIds = starterAgents.map(agent => agent.id) as [StarterAgentId, ...StarterAgentId[]];
