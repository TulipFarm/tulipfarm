import { createGoogleWorkspaceService } from '@tulipfarm/google-workspace';
import { createPreparedReplies, type ReplyProcessor } from '@tulipfarm/google-workspace/replies';
import type { ReplyWork } from '@tulipfarm/google-workspace/replies-contracts';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import { preparedReplyProcessor } from './prepared-replies-model.ts';

export function createPreparedReplyActivities(
  runtime: WorkspaceRuntime,
  options: { service?: ReturnType<typeof createPreparedReplies>; processor?: ReplyProcessor } = {},
) {
  const service =
    options.service ??
    createPreparedReplies({
      runtime,
      integrations: createGoogleWorkspaceService({ runtime, keyring: integrationCredentialKeyring() }),
    });
  const processor = options.processor ?? preparedReplyProcessor(runtime);
  return {
    async prepareGmailReplies(work: ReplyWork): Promise<void> {
      await service.find(work);
      await service.prepare(work, processor);
    },
  };
}
