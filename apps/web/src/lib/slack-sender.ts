import { z } from 'zod';
import { apiOrigin } from './auth';
import { requestJson, requestSignal } from './http';
import { IntegrationRequestError } from './integrations';

export const slackChatSenderSchema = z.object({
  sender: z.enum(['user', 'app']),
  version: z.number().int().nonnegative(),
  appAvailable: z.boolean(),
});
export type SlackChatSender = z.infer<typeof slackChatSenderSchema>;

async function request(workspaceId: string, chatId: string, signal?: AbortSignal, body?: unknown) {
  return slackChatSenderSchema.parse(
    await requestJson(`${apiOrigin}/v1/workspaces/${workspaceId}/slack/chats/${chatId}/sender`, {
      method: body ? 'PUT' : 'GET',
      signal: requestSignal(signal),
      cache: 'no-store',
      body,
      onError: response => new IntegrationRequestError(response.status),
    }),
  );
}

export const slackSenderApi = {
  read: (workspaceId: string, chatId: string, signal?: AbortSignal) => request(workspaceId, chatId, signal),
  select: (workspaceId: string, chatId: string, sender: SlackChatSender['sender'], expectedVersion: number) =>
    request(workspaceId, chatId, undefined, { sender, expectedVersion }),
};
