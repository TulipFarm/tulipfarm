export const agentEditTabValues = ['instructions', 'access', 'execution', 'triggers', 'evals', 'settings'] as const;
export type AgentEditTab = (typeof agentEditTabValues)[number];

export const agentTabValues = [
  'overview',
  'instructions',
  'access',
  'execution',
  'slack',
  'schedules',
  'triggers',
  'evals',
  'lessons',
  'settings',
] as const;
export type AgentTab = (typeof agentTabValues)[number];

export function normalizeEditTab(tab: AgentTab | undefined): { tab: AgentEditTab; sub?: 'evals' | 'lessons' } {
  if (tab === 'slack' || tab === 'schedules' || tab === 'triggers') return { tab: 'triggers' };
  if (tab === 'lessons') return { tab: 'evals', sub: 'lessons' };
  if (tab === 'evals') return { tab: 'evals', sub: 'evals' };
  if (tab === 'access' || tab === 'execution' || tab === 'settings' || tab === 'instructions') return { tab };
  return { tab: 'instructions' };
}
