import type { ReactNode } from 'react';
import type { AgentFanoutAgent, AgentFanoutStatus } from '@tulipfarm/sprout/agent-fanout';
import type { SubagentResult, SubagentStatus } from '@tulipfarm/conversations/events';
import type { ModelCatalogFamily } from '@tulipfarm/config/model-catalog';
import { modelBrand } from '../models/model-brand.ts';
import type { LiveSubagents } from './conversation-stream';

export type DelegationTool = { id: string; tool: string; status: string; subagents?: SubagentResult | undefined };
export type SubagentEntry = {
  key: string;
  name: string;
  role: string;
  family?: string | undefined;
  agentId?: string | undefined;
  status: SubagentStatus;
  step?: string | undefined;
  credits: number;
  elapsedMs: number;
  report?: string | undefined;
};
export type DelegationView = { entries: SubagentEntry[]; totalCredits: number; live: boolean; receivedAt?: number };

export function delegationView(tool: DelegationTool, live?: LiveSubagents): DelegationView | null {
  if (tool.tool !== 'agents.delegate') return null;
  if (tool.subagents) return { entries: tool.subagents.agents, totalCredits: tool.subagents.totalCredits, live: false };
  if (!live || tool.status !== 'running') return null;
  return {
    entries: live.agents,
    totalCredits: live.agents.reduce((sum, agent) => sum + agent.credits, 0),
    live: true,
    receivedAt: live.receivedAt,
  };
}

const fanoutStatus: Record<SubagentStatus, AgentFanoutStatus> = {
  queued: 'queued',
  running: 'running',
  done: 'done',
  failed: 'failed',
  'timed-out': 'stopped',
  stopped: 'stopped',
};
export const subagentStatusLabel: Record<SubagentStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  'timed-out': 'Timed out',
  stopped: 'Stopped',
};
const active = new Set<SubagentStatus>(['queued', 'running']);

export function isActiveSubagent(entry: SubagentEntry) {
  return active.has(entry.status);
}

export type FanoutMarks = {
  families: readonly Pick<ModelCatalogFamily, 'id' | 'displayName' | 'vendor'>[];
  avatar: (agentId: string, name: string) => ReactNode;
};

function modelMark(familyId: string | undefined, marks: FanoutMarks | undefined) {
  const family = familyId ? marks?.families.find(item => item.id === familyId) : undefined;
  if (!family) return {};
  const brand = modelBrand(family.vendor);
  return { model: family.displayName, ...(brand ? { brand } : {}) };
}

export function fanoutRoot(view: DelegationView, now: number, marks?: FanoutMarks): AgentFanoutAgent {
  const advance = view.live && view.receivedAt !== undefined ? Math.max(0, now - view.receivedAt) : 0;
  const agents = view.entries.map((entry): AgentFanoutAgent => ({
    id: entry.key,
    name: entry.name,
    ...(entry.agentId && marks ? { icon: marks.avatar(entry.agentId, entry.name) } : modelMark(entry.family, marks)),
    task: entry.step ? `${entry.role}: ${entry.step}` : entry.role,
    status: fanoutStatus[entry.status],
    elapsed: entry.elapsedMs + (entry.status === 'running' ? advance : 0),
    reason:
      entry.status === 'timed-out' || entry.status === 'failed' || entry.status === 'stopped'
        ? subagentStatusLabel[entry.status]
        : undefined,
  }));
  const running = view.entries.some(isActiveSubagent);
  return {
    id: 'chat',
    name: 'Chat',
    ...modelMark(view.entries.find(entry => entry.family)?.family, marks),
    task: `${running ? 'Running' : 'Ran'} ${agents.length} sub-agent${agents.length === 1 ? '' : 's'}`,
    status: running ? 'running' : 'done',
    agents,
  };
}

const creditFormat = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });
export function formatCredits(credits: number) {
  return `${creditFormat.format(credits)} credit${credits === 1 ? '' : 's'}`;
}
