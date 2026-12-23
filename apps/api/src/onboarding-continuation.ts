import { createHash } from 'node:crypto';
import type { BudOnboardingSeed } from '@tulipfarm/conversations/bud-contracts';
import {
  onboardingGoals,
  onboardingTools,
  onboardingWorkAreas,
  starterAgents,
} from '@tulipfarm/workspaces/onboarding-catalog';
import type { SavedOnboardingProfile } from '@tulipfarm/workspaces/onboarding';
import type { KnowledgePreviewResponse } from './onboarding-business.ts';

const list = (items: string[]) =>
  items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

function deterministicUuid(seed: string) {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function onboardingWebsiteIds(workspaceId: string, websiteKey: string) {
  const scope = `onboarding-website:${workspaceId}:${websiteKey.toLowerCase()}`;
  return {
    documentId: deterministicUuid(`${scope}:doc`),
    commandId: deterministicUuid(`${scope}:cmd`),
  };
}

export function onboardingWebsiteNote(
  saved: SavedOnboardingProfile,
  crawled?: KnowledgePreviewResponse | null,
): { title: string; text: string } | null {
  const { workspaceName: name, profile } = saved;
  if (!crawled && !profile.website && !profile.site) return null;
  if (crawled) {
    const sections = [
      `# ${crawled.companyName}`,
      `Website: ${crawled.website}`,
      crawled.summary,
      crawled.facts.length
        ? `## Key facts\n\n${crawled.facts.map(fact => `- **${fact.label}:** ${fact.detail}${fact.sourceUrl ? ` ([source](${fact.sourceUrl}))` : ''}`).join('\n')}`
        : '',
      crawled.pages.length
        ? `## Pages read\n\n${crawled.pages.map(page => `- [${page.title}](${page.url})`).join('\n')}`
        : '',
    ].filter(Boolean);
    return {
      title: `${crawled.companyName} — Website overview`.slice(0, 120),
      text: sections.join('\n\n'),
    };
  }
  const sections = [
    `# ${name}`,
    profile.website ? `Website: ${profile.website}` : '',
    profile.about ?? '',
    profile.site && profile.site !== profile.about ? `## Website summary\n\n${profile.site}` : '',
  ].filter(Boolean);
  if (sections.length < 2) return null;
  return {
    title: `${name} — Website overview`.slice(0, 120),
    text: sections.join('\n\n'),
  };
}

export function onboardingSeed({ workspaceName: name, profile, messages }: SavedOnboardingProfile): BudOnboardingSeed {
  const agents = profile.selectedAgents.flatMap(id => starterAgents.filter(agent => agent.id === id));
  const workAreaLabels = profile.workAreas.flatMap(id =>
    onboardingWorkAreas.filter(area => area.id === id).map(area => area.label),
  );
  const toolLabels = profile.tools.map(id => onboardingTools.find(tool => tool.id === id)?.label ?? id);
  const goal =
    profile.goal?.text ?? onboardingGoals.find(goal => goal.id === profile.goal?.id && goal.id !== 'other')?.label;
  const firstUserMessage = messages.find(message => message.role === 'user')?.content.trim() || null;
  const fallbackTask = goal ?? firstUserMessage;
  const memory = [
    `About ${name}: ${profile.about ?? profile.site ?? ''}`.trim(),
    profile.site && profile.site !== profile.about && `From ${name}’s website: ${profile.site}`,
    profile.website && `Website: ${profile.website}`,
    workAreaLabels.length && `- Primary focus: ${list(workAreaLabels)}`,
    toolLabels.length && `- Everyday tools: ${list(toolLabels)}`,
    profile.firstAgent && `- First agent: ${profile.firstAgent.name} — ${profile.firstAgent.instructions}`,
    goal && `What I want agents to help with first: ${goal}`,
    agents.length && `Agents I picked during setup: ${list(agents.map(agent => agent.name))}`,
    profile.agentRequests.length && `Other agents I asked for: ${profile.agentRequests.join('; ')}`,
    ...profile.answers.map(answer => `${answer.question}: ${answer.answer}`),
  ].filter((line): line is string => typeof line === 'string' && !line.endsWith(':'));
  const [first, ...rest] = agents;
  const wanted = first ?? null;
  return {
    messages: messages.map(({ role, content }) => ({ role, content })),
    welcome: profile.firstAgent
      ? `Welcome to ${name}! Your first agent, ${profile.firstAgent.name}, is up and running. Ask me anytime if you want to connect tools or create another agent.`
      : wanted
        ? `Welcome to ${name}! I’m Bud. I’ve picked up where we left off. Let’s build ${list(agents.map(agent => agent.name))}, starting with ${wanted.name}.`
        : profile.agentRequests.length
          ? `Welcome to ${name}! I’m Bud. I’ve picked up where we left off. Let’s build the agent you asked for.`
          : fallbackTask
            ? `Welcome to ${name}! I’m Bud. I’ve picked up where we left off. Let’s set this up for ${name}.`
            : `Welcome to ${name}! I’m Bud. I’ve picked up where we left off. Tell me what you’d like an agent to do first, and I’ll build it with you.`,
    memory:
      memory.length > 1 || profile.about || profile.workAreas.length || profile.tools.length
        ? memory.join('\n').slice(0, 2000)
        : '',
    request: profile.firstAgent
      ? null
      : wanted
        ? `Build the ${wanted.name} agent for ${name}. It ${wanted.description[0]!.toLowerCase()}${wanted.description.slice(1)}${wanted.apps.length ? ` It works with ${list([...wanted.apps])}.` : ''}${rest.length ? ` After that, I also want ${list(rest.map(agent => agent.name))}.` : ''}`
        : profile.agentRequests[0]
          ? `Build an agent for ${name}: ${profile.agentRequests[0]}`
          : fallbackTask
            ? `Continue setting up what I asked for during onboarding for ${name}: ${fallbackTask.slice(0, 400)}. Review our conversation above and walk me through the first step, starting with connecting any needed integrations or creating the starter setup.`
            : null,
  };
}
