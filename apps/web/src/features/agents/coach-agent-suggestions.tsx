import { useMemo } from 'react';
import { BrandIcon, type Brand } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import type { CoachBrand, CoachCard, CoachState } from '@tulipfarm/recommendations/coach-contracts';
import { useAutoReview } from '@/features/settings/use-auto-review';
import { useCoach } from '@/features/coach/coach-api';
import type { BuilderTrigger } from './builder-triggers';

type AgentSuggestionRole =
  | 'release-notes'
  | 'support-triage'
  | 'launch-copy'
  | 'daily-brief'
  | 'bug-triage'
  | 'content-research'
  | 'weekly-digest'
  | 'custom';

export type AgentSuggestion = {
  id: string;
  role: AgentSuggestionRole;
  name: string;
  description: string;
  instructions: string;
  avatarSeed: string;
  brands: Brand[];
  triggerLabel: string;
  triggers: BuilderTrigger[];
};

const maxSuggestions = 4;

const browserTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};

const weekdaySchedule = (id: string, hour: number, minute = 0): BuilderTrigger => ({
  id,
  trigger: {
    kind: 'cron',
    expression: `${minute} ${hour} * * 1-5`,
    timezone: browserTimeZone(),
  },
});

const weeklyFridaySchedule = (id: string): BuilderTrigger => ({
  id,
  trigger: {
    kind: 'cron',
    expression: '0 16 * * 5',
    timezone: browserTimeZone(),
  },
});

const mapBrands = (brands?: readonly CoachBrand[]): Brand[] => (brands ?? []).slice(0, 2);

const briefingHourFromCoach = (state: CoachState | null): { hour: number; label: string } => {
  const pref = state?.remembered?.find(item => item.topic === 'briefing-time')?.value.toLowerCase() ?? '';
  if (pref.includes('8:00')) return { hour: 8, label: 'Weekdays · 8:00 AM' };
  if (pref.includes('12:00') || pref.includes('midday')) return { hour: 12, label: 'Weekdays · 12:00 PM' };
  return { hour: 9, label: 'Weekdays · 9:00 AM' };
};

const createBlueprints = (
  state: CoachState | null,
  auto: boolean,
): Record<Exclude<AgentSuggestionRole, 'custom'>, AgentSuggestion> => {
  const briefing = briefingHourFromCoach(state);
  return {
    'release-notes': {
      id: 'suggestion-release-notes',
      role: 'release-notes',
      name: 'Release Notes Agent',
      description: 'Summarizes merged PRs, highlights user-facing changes, and flags release blockers.',
      instructions: `Review recently merged pull requests and closed issues in our repositories. Group changes into Highlights, Fixes, and Breaking Changes, flag any unresolved release blockers, and draft concise release notes${auto ? '' : ' for review before sharing'}.`,
      avatarSeed: 'suggestion-release-notes',
      brands: ['github'],
      triggerLabel: 'Fridays · 4:00 PM',
      triggers: [weeklyFridaySchedule('suggestion-release-notes-cron')],
    },
    'bug-triage': {
      id: 'suggestion-bug-triage',
      role: 'bug-triage',
      name: 'Bug & PR Triage',
      description: 'Classifies incoming bugs, tracks stalled PRs, and summarizes release blockers.',
      instructions:
        'Review open issues and pull requests across our active repositories. Categorize new issues by severity, flag PRs waiting on review for more than 24 hours, and summarize release blockers concisely for the engineering team.',
      avatarSeed: 'suggestion-bug-triage',
      brands: ['github'],
      triggerLabel: briefing.label,
      triggers: [weekdaySchedule('suggestion-bug-triage-cron', briefing.hour)],
    },
    'support-triage': {
      id: 'suggestion-support-triage',
      role: 'support-triage',
      name: 'Support & Ticket Triage',
      description: 'Categorizes incoming requests, drafts policy-grounded replies, and escalates urgent cases.',
      instructions: `Triage incoming customer support requests by urgency and product area. Ground replies in our workspace docs, draft a clear response${auto ? '' : ' for human review'}, and escalate billing, security, or outage reports immediately to a person.`,
      avatarSeed: 'suggestion-support-triage',
      brands: ['gmail', 'slack'],
      triggerLabel: 'Direct chat',
      triggers: [],
    },
    'daily-brief': {
      id: 'suggestion-daily-brief',
      role: 'daily-brief',
      name: 'Daily Executive Brief',
      description: 'Delivers a weekday digest of key priorities, open blockers, and meeting prep.',
      instructions: `Prepare a crisp weekday briefing covering upcoming meetings, top priorities, open follow-ups, and blocked decisions. Lead with what needs a decision today${auto ? '' : ' and ask before sending any external messages'}.`,
      avatarSeed: 'suggestion-daily-brief',
      brands: ['gmail', 'google-calendar'],
      triggerLabel: briefing.label,
      triggers: [weekdaySchedule('suggestion-daily-brief-cron', briefing.hour)],
    },
    'launch-copy': {
      id: 'suggestion-launch-copy',
      role: 'launch-copy',
      name: 'Launch Copy Agent',
      description: 'Drafts launch announcements, changelogs, and social posts in your brand voice.',
      instructions: `Help prepare product launch assets grounded in our workspace specs and positioning docs. Draft crisp changelog entries, customer emails, and social copy in our voice${auto ? '' : ', and always ask for human review before publishing'}.`,
      avatarSeed: 'suggestion-launch-copy',
      brands: ['google-drive'],
      triggerLabel: 'Direct chat',
      triggers: [],
    },
    'content-research': {
      id: 'suggestion-content-research',
      role: 'content-research',
      name: 'Research & Content Analyst',
      description: 'Synthesizes workspace docs and market updates into concise briefs and on-brand drafts.',
      instructions: `Research topics using our workspace knowledge and linked docs. Produce structured briefs with clear takeaways and citations, and draft copy in our brand voice${auto ? '' : ' for human review'}.`,
      avatarSeed: 'suggestion-content-research',
      brands: ['google-drive'],
      triggerLabel: 'Direct chat',
      triggers: [],
    },
    'weekly-digest': {
      id: 'suggestion-weekly-digest',
      role: 'weekly-digest',
      name: 'Weekly Team Digest',
      description: 'Compiles shipped work, wins, and next week’s focus every Friday afternoon.',
      instructions:
        'Compile a Friday summary of what shipped this week, key wins, open risks, and priorities for next week. Keep it concise and ready to share with the team.',
      avatarSeed: 'suggestion-weekly-digest',
      brands: ['slack'],
      triggerLabel: 'Fridays · 4:00 PM',
      triggers: [weeklyFridaySchedule('suggestion-weekly-digest-cron')],
    },
  };
};

const systemRoleById: Partial<Record<string, Exclude<AgentSuggestionRole, 'custom'>>> = {
  'system-engineering-release': 'release-notes',
  'system-support-escalation': 'support-triage',
  'system-marketing-launch': 'launch-copy',
  'system-daily-ops': 'daily-brief',
};

const choiceRoleById: Partial<Record<string, Exclude<AgentSuggestionRole, 'custom'>>> = {
  'build-eng-triage': 'bug-triage',
  'build-mkt-agent': 'content-research',
  'build-support-agent': 'support-triage',
};

const cardSuggestion = (
  card: CoachCard,
  blueprints: Record<Exclude<AgentSuggestionRole, 'custom'>, AgentSuggestion>,
  auto: boolean,
): AgentSuggestion | null => {
  if (card.category === 'system') {
    const mappedRole = systemRoleById[card.id];
    if (mappedRole) {
      const base = blueprints[mappedRole];
      return {
        ...base,
        id: card.id,
        ...(card.id === 'system-daily-ops' ? { name: 'Chief of Staff' } : {}),
        ...(card.brands.length > 0 && mappedRole === 'launch-copy' ? { brands: mapBrands(card.brands) } : {}),
      };
    }
    const agentStep = card.bundle?.steps.find(step => step.kind === 'agent');
    if (!agentStep) return null;
    return {
      id: card.id,
      role: 'custom',
      name: agentStep.label,
      description: card.description,
      instructions: `${card.description}\n\nAlways cite workspace sources${auto ? ' and ask when key context is missing' : ', ask when key context is missing, and wait for human approval before taking external actions'}.`,
      avatarSeed: `suggestion-${card.id}`,
      brands: mapBrands(card.brands),
      triggerLabel: 'Direct chat',
      triggers: [],
    };
  }
  if (card.category === 'graduation') {
    const cleanTitle = card.title.replace(/^Create an agent for:\s*/i, '').trim();
    const graduateAction = card.choices?.find(choice => choice.id === 'graduate-agent')?.action;
    const promptText = graduateAction?.kind === 'prompt' ? graduateAction.prompt : card.description;
    return {
      id: card.id,
      role: 'custom',
      name: cleanTitle.slice(0, 60) || 'Recurring Task Agent',
      description: card.description,
      instructions: `${promptText}\n\nFollow our workspace standards${auto ? ' and keep answers concise' : ', keep answers concise, and ask before making external changes'}.`,
      avatarSeed: `suggestion-${card.fingerprint.slice(0, 12)}`,
      brands: mapBrands(card.brands),
      triggerLabel: 'Direct chat',
      triggers: [],
    };
  }
  if (card.id === 'build-gap-agent') {
    const cleanName = card.title.replace(/^Create a\s+/i, '').trim();
    const instructions =
      card.action?.kind === 'prompt'
        ? card.action.prompt
        : `${card.description}\n\nCite workspace sources${auto ? '' : ' and ask for approval before taking external actions'}.`;
    return {
      id: card.id,
      role: 'custom',
      name: cleanName,
      description: card.description,
      instructions,
      avatarSeed: `suggestion-${card.id}`,
      brands: mapBrands(card.brands),
      triggerLabel: 'Direct chat',
      triggers: [],
    };
  }
  return null;
};

const rankedFallbacks = (
  state: CoachState | null,
  blueprints: Record<Exclude<AgentSuggestionRole, 'custom'>, AgentSuggestion>,
): AgentSuggestion[] => {
  const direction = state?.context?.direction ?? null;
  const connected = state?.context?.connected;
  const focus = state?.remembered?.find(item => item.topic === 'focus')?.value.toLowerCase() ?? '';
  const seenBrands = new Set<string>();
  if (connected?.github) seenBrands.add('github');
  if (connected?.gmail) seenBrands.add('gmail');
  if (connected?.slack) seenBrands.add('slack');
  for (const card of state?.cards ?? []) {
    for (const brand of card.brands ?? []) seenBrands.add(brand);
  }
  for (const step of state?.starter ?? []) {
    for (const brand of step.card.brands ?? []) seenBrands.add(brand);
  }

  const scored: { item: AgentSuggestion; score: number }[] = [
    {
      score: (direction === 'engineering' || focus.includes('engineering') || seenBrands.has('github') ? 3 : 0) + 2,
      item: blueprints['bug-triage'],
    },
    {
      score:
        (direction === 'operations' ||
        focus.includes('leadership') ||
        focus.includes('founder') ||
        seenBrands.has('gmail')
          ? 3
          : 0) + 2,
      item: blueprints['daily-brief'],
    },
    {
      score: (direction === 'support' || focus.includes('support') || seenBrands.has('slack') ? 3 : 0) + 1,
      item: blueprints['support-triage'],
    },
    {
      score: (direction === 'marketing' || focus.includes('marketing') ? 3 : 0) + 1,
      item: blueprints['content-research'],
    },
    {
      score: 1,
      item: blueprints['weekly-digest'],
    },
  ];

  return scored.sort((a, b) => b.score - a.score).map(entry => entry.item);
};

export function coachAgentSuggestions(state: CoachState | null, auto = false): AgentSuggestion[] {
  const blueprints = createBlueprints(state, auto);
  const results: AgentSuggestion[] = [];
  const seenKeys = new Set<string>();
  const push = (suggestion: AgentSuggestion | null) => {
    if (!suggestion || results.length >= maxSuggestions) return;
    const key = suggestion.role === 'custom' ? suggestion.name.trim().toLowerCase() : suggestion.role;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    results.push(suggestion);
  };

  for (const card of state?.cards ?? []) {
    push(cardSuggestion(card, blueprints, auto));
  }

  for (const step of state?.starter ?? []) {
    for (const choice of step.card.choices ?? []) {
      const role = choiceRoleById[choice.id];
      if (role) push(blueprints[role]);
    }
  }

  for (const fallback of rankedFallbacks(state, blueprints)) {
    push(fallback);
  }

  return results.slice(0, maxSuggestions);
}

export function CoachAgentSuggestions({
  workspaceId,
  appliedId,
  disabled,
  onSelect,
}: {
  workspaceId: string;
  appliedId: string | null;
  disabled?: boolean | undefined;
  onSelect: (suggestion: AgentSuggestion) => void;
}) {
  const coach = useCoach(workspaceId);
  const { auto } = useAutoReview(workspaceId);
  const suggestions = useMemo(() => coachAgentSuggestions(coach.state, auto), [coach.state, auto]);

  if (suggestions.length === 0) return null;

  return (
    <section aria-label="Suggested agents" className="grid gap-3 pt-2">
      <div className="flex items-baseline justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Suggested agents</h2>
          <p className="text-xs text-muted-foreground">
            Based on your workspace recommendations — pick one to prefill this form.
          </p>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {suggestions.map(item => {
          const applied = appliedId === item.id;
          return (
            <div
              key={item.id}
              className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4"
            >
              <div className="grid gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <MonsterAvatar agentId={item.avatarSeed} size={36} />
                  {item.brands.length > 0 && (
                    <div className="flex items-center gap-1.5">
                      {item.brands.map(brand => (
                        <span
                          key={brand}
                          className="grid size-6 place-items-center rounded-md border border-border bg-background/60"
                        >
                          <BrandIcon brand={brand} size="inline" />
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="grid gap-1">
                  <p className="text-sm font-semibold text-foreground">{item.name}</p>
                  <p className="line-clamp-2 text-xs text-muted-foreground">{item.description}</p>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-border pt-2.5">
                <span className="truncate text-xs text-muted-foreground">{item.triggerLabel}</span>
                <Button
                  type="button"
                  variant={applied ? 'secondary' : 'outline'}
                  size="sm"
                  disabled={disabled}
                  onClick={() => onSelect(item)}
                >
                  {applied ? 'Applied' : 'Use'}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
