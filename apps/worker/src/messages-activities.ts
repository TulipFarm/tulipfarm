import { createGoogleWorkspaceService } from '@tulipfarm/google-workspace';
import { slackMessageSettings } from '@tulipfarm/agents/slack-environment';
import { slackMessages } from '@tulipfarm/slack/messages';
import { calendarBusy, gmailMessages } from '@tulipfarm/google-workspace/messages';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import { createMessages, type MessageModel, type Messages } from '@tulipfarm/messages';
import type { MessageWork } from '@tulipfarm/messages/contracts';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import { messageModel } from './messages-model.ts';

function connectedApps(runtime: WorkspaceRuntime) {
  const integrations = createGoogleWorkspaceService({ runtime, keyring: integrationCredentialKeyring() });
  return [
    gmailMessages({ integrations }),
    slackMessages({ runtime, settings: slackMessageSettings(), busy: calendarBusy({ runtime, integrations }) }),
  ];
}

export function createMessageActivities(
  runtime: WorkspaceRuntime,
  options: { service?: Messages; model?: MessageModel } = {},
) {
  const service = options.service ?? createMessages({ runtime, apps: connectedApps(runtime) });
  const model = options.model ?? messageModel(runtime);
  return {
    async checkMessages(work: MessageWork): Promise<void> {
      await service.find(work);
      await service.prepare(work, model);
    },
    prepareGmailReplies: async (): Promise<void> => undefined,
  };
}
