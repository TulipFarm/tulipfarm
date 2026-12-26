import type { HumanActor } from '@tulipfarm/access';
import { readAssistantName } from '@tulipfarm/conversations/assistant-name';
import { isBudAgent } from '@tulipfarm/tables/tasks-table';
import type { AgentTransaction } from './store.ts';

export async function withAssistantName<Agent extends { id: string; name: string | null }>(
  tx: AgentTransaction,
  viewer: Pick<HumanActor, 'membershipId'>,
  agents: readonly Agent[],
): Promise<Agent[]> {
  if (!agents.some(agent => isBudAgent(agent.id))) return [...agents];
  const name = await readAssistantName(tx, viewer);
  return agents.map(agent => (isBudAgent(agent.id) ? { ...agent, name } : agent));
}
