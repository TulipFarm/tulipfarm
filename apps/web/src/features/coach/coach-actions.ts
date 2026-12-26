import type { UseNavigateResult } from '@tanstack/react-router';
import type { CoachAction, CoachCard, CoachTopic } from '@tulipfarm/recommendations/coach-contracts';
import { agentTabValues, type AgentTab } from '@/features/agents/tab-values';
import { sourcePickerIntegration } from '@/features/chat/recommendation-keys';
import { startGitHub } from '@/features/integrations/connect';
import { startSlackInstall } from '@/features/integrations/slack';
import { googleApi } from '@/lib/google-workspace';

const validAgentTabs = new Set<string>(agentTabValues);

async function beginGoogleOAuth(workspaceId: string, app: 'gmail' | 'calendar' | 'drive') {
  const url = new URL((await googleApi.begin(workspaceId, app)).authorizationUrl);
  if (url.origin !== 'https://accounts.google.com' || url.pathname !== '/o/oauth2/v2/auth') {
    throw new Error('unexpected-google-consent');
  }
  window.location.assign(url.href);
}

export async function runCoachAction(input: {
  workspaceId: string;
  workspaceSlug: string;
  card: CoachCard;
  action: CoachAction;
  navigate: UseNavigateResult<string>;
  onAnswer: (fingerprint: string, suggestionId: string, topic: CoachTopic, value: string) => Promise<unknown>;
  onCloseMobile: () => void;
}): Promise<void> {
  const { workspaceId, workspaceSlug, card, action, navigate, onAnswer, onCloseMobile } = input;
  onCloseMobile();

  switch (action.kind) {
    case 'connect': {
      try {
        if (action.provider === 'google') {
          await beginGoogleOAuth(workspaceId, action.googleApp ?? 'gmail');
          return;
        }
        if (action.provider === 'slack') {
          await startSlackInstall(workspaceId);
          return;
        }
        if (action.provider === 'github') {
          await startGitHub(workspaceId);
          return;
        }
      } catch {
        await navigate({
          to: '/$workspaceSlug/integrations',
          params: { workspaceSlug },
        });
      }
      return;
    }

    case 'open': {
      if (action.destination === 'agents' && action.entityId) {
        const tab = action.tab && validAgentTabs.has(action.tab) ? (action.tab as AgentTab) : undefined;
        await navigate({
          to: '/$workspaceSlug/agents/$agentId',
          params: { workspaceSlug, agentId: action.entityId },
          search: tab ? { tab } : {},
        });
        return;
      }
      if (action.destination === 'workflows' && action.entityId) {
        await navigate({
          to: '/$workspaceSlug/workflows/$workflowId',
          params: { workspaceSlug, workflowId: action.entityId },
        });
        return;
      }
      if (action.destination === 'tables' && action.entityId) {
        await navigate({
          to: '/$workspaceSlug/tables/$tableId',
          params: { workspaceSlug, tableId: action.entityId },
        });
        return;
      }
      if (action.sourcePicker) {
        await navigate({
          to: '/$workspaceSlug/integrations/$integrationId',
          params: { workspaceSlug, integrationId: sourcePickerIntegration[action.sourcePicker] },
          search: { tab: 'knowledge' },
        });
        return;
      }
      if (action.destination === 'integrations' && action.tab === 'gmail') {
        await navigate({
          to: '/$workspaceSlug/integrations/$integrationId',
          params: { workspaceSlug, integrationId: 'gmail' },
          search: { tab: 'accounts' },
        });
        return;
      }
      if (action.destination === 'account') {
        await navigate({ to: '/p/settings' });
        return;
      }
      const routeMap = {
        integrations: '/$workspaceSlug/integrations',
        files: '/$workspaceSlug/files',
        knowledge: '/$workspaceSlug/knowledge',
        members: '/$workspaceSlug/members',
        agents: '/$workspaceSlug/agents',
        workflows: '/$workspaceSlug/workflows',
        tables: '/$workspaceSlug/tables',
        usage: '/$workspaceSlug/settings/usage',
      } as const;
      await navigate({
        to: routeMap[action.destination],
        params: { workspaceSlug },
      });
      return;
    }

    case 'bind-slack': {
      await navigate({
        to: '/$workspaceSlug/agents/$agentId',
        params: { workspaceSlug, agentId: action.agentId },
        search: { tab: 'triggers' },
      });
      return;
    }

    case 'prompt': {
      await navigate({
        to: '/$workspaceSlug',
        params: { workspaceSlug },
        search: { prompt: action.prompt, ...(action.mode ? { mode: action.mode } : {}) },
      });
      return;
    }

    case 'answer': {
      const saved = await onAnswer(card.fingerprint, card.id, action.topic, action.value);
      if (saved && action.followUpPrompt) {
        await navigate({
          to: '/$workspaceSlug',
          params: { workspaceSlug },
          search: { prompt: action.followUpPrompt },
        });
      }
      return;
    }
  }
}
