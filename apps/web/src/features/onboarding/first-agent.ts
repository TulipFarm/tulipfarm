import { onboardingFirstAgentSchema, type OnboardingFirstAgent } from '@tulipfarm/workspaces/onboarding-contracts';
import { agentApi } from '@/features/agents/api';
import { apiOrigin } from '@/lib/auth';

const pendingAgentKey = 'tulipfarm:pending-first-agent:';

export function rememberPendingFirstAgent(workspaceId: string, agent: OnboardingFirstAgent) {
  try {
    sessionStorage.setItem(`${pendingAgentKey}${workspaceId}`, JSON.stringify(agent));
  } catch {}
}

export function takePendingFirstAgent(workspaceId: string): OnboardingFirstAgent | null {
  try {
    const key = `${pendingAgentKey}${workspaceId}`;
    const raw = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    if (!raw) return null;
    const parsed = onboardingFirstAgentSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function waitForAccepted(
  api: ReturnType<typeof agentApi>,
  commandId: string,
  initialStatus: 'preparing' | 'accepted' | 'conflict' | 'failed',
): Promise<boolean> {
  if (initialStatus === 'accepted') return true;
  if (initialStatus === 'conflict' || initialStatus === 'failed') return false;
  for (let attempt = 0; attempt < 25; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 400));
    const status = await api.command(commandId, AbortSignal.timeout(15_000));
    if (status.status === 'accepted') return true;
    if (status.status === 'conflict' || status.status === 'failed') return false;
  }
  return false;
}

async function seedOnboardingMemory(workspaceId: string) {
  try {
    await fetch(`${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/bud/onboarding`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(15_000),
    });
  } catch {}
}

async function createAndActivateFirstAgent(
  workspaceId: string,
  agent: OnboardingFirstAgent,
): Promise<{ agentId: string } | null> {
  try {
    const api = agentApi(workspaceId);
    const context = await api.context(AbortSignal.timeout(15_000));
    const agentId = crypto.randomUUID();
    const saved = await api.save(agentId, {
      requestId: crypto.randomUUID(),
      expectedSoulRevision: context.currentSoulRevision,
      expectedSavedRevision: null,
      owningTeamId: null,
      definition: {
        name: agent.name.trim(),
        instructions: agent.instructions.trim(),
        tools: [],
      },
    });
    const accepted = await waitForAccepted(api, saved.commandId, saved.status);
    if (!accepted) return null;
    const [detail, policy] = await Promise.all([
      api.detail(agentId, AbortSignal.timeout(15_000)),
      api.policy(agentId, AbortSignal.timeout(15_000)),
    ]);
    await api.configure(agentId, {
      version: policy.version,
      enabled: true,
      teamIds: policy.enrollment,
      limits: policy.limits,
      taskLimits: policy.taskLimits,
    });
    await api.activate(agentId, {
      requestId: crypto.randomUUID(),
      revision: detail.definitionRevision,
      scope: [],
    });
    return { agentId };
  } catch {
    return null;
  }
}

export async function provisionFirstAgent(
  workspaceId: string,
  agent: OnboardingFirstAgent,
): Promise<{ agentId: string } | null> {
  const [, created] = await Promise.all([
    seedOnboardingMemory(workspaceId),
    createAndActivateFirstAgent(workspaceId, agent),
  ]);
  return created;
}
