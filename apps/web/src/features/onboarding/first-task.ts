import {
  onboardingTools,
  type OnboardingToolId,
  type OnboardingWorkAreaId,
} from '@tulipfarm/workspaces/onboarding-catalog';

export type FirstTask = { id: string; title: string; prompt: string };

declare module '@tanstack/react-router' {
  interface HistoryState {
    firstTaskPrompt?: string;
  }
}

type Example = FirstTask & { areas: OnboardingWorkAreaId[]; tools: OnboardingToolId[]; toolTitle?: string };

const examples: Example[] = [
  {
    id: 'reply',
    areas: ['customer-support'],
    tools: ['zendesk', 'gmail', 'shopify', 'google', 'microsoft'],
    toolTitle: 'Draft a reply in {tool}',
    title: 'Draft a reply to a customer',
    prompt:
      'Draft a friendly reply to this customer: “My order was due yesterday. Can you check on it?” Apologize for the delay and offer to follow up today. Don’t send anything.',
  },
  {
    id: 'notes',
    areas: ['productivity'],
    tools: ['trello', 'asana', 'clickup', 'notion', 'google-calendar', 'microsoft'],
    toolTitle: 'Plan tasks for {tool}',
    title: 'Turn meeting notes into tasks',
    prompt:
      'Turn these meeting notes into a checklist in this chat. Include owners and deadlines. Maya will send the launch brief by Tuesday. Sam will review it on Wednesday. We still need someone to schedule the demo.',
  },
  {
    id: 'bug',
    areas: ['engineering'],
    tools: ['github', 'gitlab', 'linear', 'jira'],
    title: 'Draft a bug report',
    toolTitle: 'Draft a {tool} issue',
    prompt:
      'Write a bug report with steps, expected behavior and actual behavior. On mobile, filtering orders by date and opening page two clears the filter. Desktop works correctly.',
  },
  {
    id: 'design',
    areas: ['design'],
    tools: ['figma'],
    title: 'Review a checkout flow',
    toolTitle: 'Draft {tool} review notes',
    prompt:
      'Write three actionable design review comments for a checkout where shipping costs appear after payment details, errors only show at the top, and the last button says Continue.',
  },
  {
    id: 'launch',
    areas: ['marketing'],
    tools: ['slack', 'discord', 'gmail', 'shopify'],
    title: 'Write a launch announcement',
    toolTitle: 'Draft a launch post for {tool}',
    prompt:
      'Draft a short announcement for our new weekly sales digest. It arrives every Monday, highlights top products and flags falling sales. Invite readers to try it.',
  },
  {
    id: 'brief',
    areas: ['product', 'design'],
    tools: ['notion', 'confluence', 'google-drive', 'dropbox'],
    title: 'Write a product brief',
    toolTitle: 'Draft a brief for {tool}',
    prompt:
      'Draft a one-page product brief for saved search filters. Support teams rebuild the same searches every morning. Include goals, a small first release and success metrics.',
  },
  {
    id: 'payments',
    areas: ['ops-finance'],
    tools: ['stripe', 'airtable', 'google-sheets'],
    title: 'Review overdue invoices',
    toolTitle: 'Summarize {tool} invoices',
    prompt:
      'Make a collection plan from these sample invoices: North $850 overdue by 14 days, West $320 due tomorrow, East $600 paid. Sort by urgency and suggest a next step for each.',
  },
  {
    id: 'interview',
    areas: ['recruiting-people'],
    tools: ['calendly', 'google-calendar', 'google', 'microsoft'],
    title: 'Plan a candidate interview',
    toolTitle: 'Draft a {tool} interview invite',
    prompt:
      'Draft a candidate invitation with a 30-minute agenda for a customer support interview. Include time for a ticket exercise and candidate questions.',
  },
  {
    id: 'follow-up',
    areas: ['sales'],
    tools: ['hubspot', 'gmail', 'calendly'],
    title: 'Draft a sales follow-up',
    toolTitle: 'Draft a {tool} follow-up',
    prompt:
      'Write a short follow-up after a demo. Jo wants pricing for 12 seats, needs approval from finance and asked for a call next Thursday. Do not invent prices.',
  },
  {
    id: 'update',
    areas: [
      'engineering',
      'product',
      'productivity',
      'ops-finance',
      'marketing',
      'sales',
      'customer-support',
      'recruiting-people',
    ],
    tools: ['slack', 'discord', 'google', 'microsoft'],
    title: 'Write a team update',
    toolTitle: 'Write a {tool} team update',
    prompt:
      'Turn these notes into a team update with progress, blockers and next steps: testing is done, legal review is pending and Mia will confirm the launch date on Friday.',
  },
];

function formatTask(example: Example, tool?: (typeof onboardingTools)[number]): FirstTask {
  if (!tool || !example.toolTitle) return example;
  return {
    id: `${example.id}.${tool.id}`,
    title: example.toolTitle.replace('{tool}', tool.label),
    prompt: `Prepare a draft for ${tool.label} in this chat only. Use just the sample details below, without accessing any apps or sending anything. ${example.prompt}`,
  };
}

export function suggestTasks(areas: OnboardingWorkAreaId[], tools: OnboardingToolId[]) {
  return examples
    .map(example => {
      const toolId = tools.find(id => example.tools.includes(id));
      const tool = onboardingTools.find(item => item.id === toolId);
      const areaMatch = example.areas.some(area => areas.includes(area));
      const score = (areaMatch ? 3 : 0) + (tool ? 2 : 0) + (areaMatch && example.areas.length === 1 ? 1 : 0);
      const fallback = example.id === 'notes' || example.id === 'update';
      return { task: formatTask(example, tool), score: score || (fallback ? 1 : 0) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(item => item.task);
}

export function firstTaskFromHash(hash: string) {
  const id = new URLSearchParams(hash.replace(/^#/, '')).get('task');
  const [exampleId, toolId] = (id ?? '').split('.');
  const example = examples.find(item => item.id === exampleId);
  if (!example) return undefined;
  const tool = onboardingTools.find(item => item.id === toolId && example.tools.includes(item.id));
  const task = formatTask(example, tool);
  return task.id === id ? task : undefined;
}
