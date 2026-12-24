import type { z } from 'zod';
import {
  codingSettingsCommandSchema,
  codingSettingsReceiptSchema,
  codingSettingsSchema,
} from '@tulipfarm/agents/coding-settings-contracts';
import { apiOrigin } from '@/lib/auth';
import { createTableRequester } from '@/features/tables/table-request';

export type CodingSettings = z.infer<typeof codingSettingsSchema>;
export type CodingSettingsCommand = z.infer<typeof codingSettingsCommandSchema>;

const messages: Record<string, string> = {
  'coding-settings-revision-conflict':
    'Another admin changed coding settings. Reload the latest settings, review your choice, then save again.',
  'model-family-unavailable': 'The chosen model can no longer be used for coding. Choose another model.',
  'coding-settings-unavailable': 'This workspace is still being updated. Try again in a few minutes.',
  'idempotency-conflict': 'This save conflicts with an earlier save. Reload the latest settings before saving again.',
  'agent-not-found': 'Only workspace admins can change coding settings, or your workspace access changed.',
  'sign-in-required': 'Your session expired. Sign in again to continue.',
  'invalid-request': 'The server rejected this choice. Review it and try again.',
};

export function codingSettingsApi(workspaceId: string) {
  const url = `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/model-policy/coding`;
  const send = createTableRequester({
    fallbackCode: 'coding-settings-failed',
    messages,
    fallbackMessage: status =>
      status === 503
        ? 'Coding settings are unavailable right now. Retry in a moment.'
        : 'Coding settings could not be saved. Your choice is retained.',
  });
  const request = (signal: AbortSignal, input?: CodingSettingsCommand) =>
    send(url, signal, input ? 'PUT' : 'GET', input);
  return {
    read: async (signal: AbortSignal) => codingSettingsSchema.parse(await request(signal)),
    save: async (input: CodingSettingsCommand, signal: AbortSignal) => {
      const receipt = codingSettingsReceiptSchema.parse(
        await request(signal, codingSettingsCommandSchema.parse(input)),
      );
      if (receipt.requestId !== input.requestId || receipt.revision !== input.expectedRevision + 1)
        throw new Error('Unconfirmed coding settings receipt');
      return receipt;
    },
  };
}
