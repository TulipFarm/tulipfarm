import type { z } from 'zod';
import {
  coachSettingsCommandSchema,
  coachSettingsReceiptSchema,
  coachSettingsSchema,
} from '@tulipfarm/agents/coach-settings-contracts';
import { apiOrigin } from '@/lib/auth';
import { createTableRequester } from '@/features/tables/table-request';

export type CoachSettings = z.infer<typeof coachSettingsSchema>;
export type CoachSettingsCommand = z.infer<typeof coachSettingsCommandSchema>;

const messages: Record<string, string> = {
  'coach-settings-revision-conflict':
    'Another admin changed Coach settings. Reload the latest settings, review your choice, then save again.',
  'model-family-unavailable': 'The chosen model can no longer be used for Coach. Choose another model.',
  'coach-settings-unavailable': 'This workspace is still being updated. Try again in a few minutes.',
  'idempotency-conflict': 'This save conflicts with an earlier save. Reload the latest settings before saving again.',
  'agent-not-found': 'Only workspace admins can change Coach settings, or your workspace access changed.',
  'sign-in-required': 'Your session expired. Sign in again to continue.',
  'invalid-request': 'The server rejected this choice. Review it and try again.',
};

export function coachSettingsApi(workspaceId: string) {
  const url = `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/model-policy/coach`;
  const send = createTableRequester({
    fallbackCode: 'coach-settings-failed',
    messages,
    fallbackMessage: status =>
      status === 503
        ? 'Coach settings are unavailable right now. Retry in a moment.'
        : 'Coach settings could not be saved. Your choice is retained.',
  });
  const request = (signal: AbortSignal, input?: CoachSettingsCommand) =>
    send(url, signal, input ? 'PUT' : 'GET', input);
  return {
    read: async (signal: AbortSignal) => coachSettingsSchema.parse(await request(signal)),
    save: async (input: CoachSettingsCommand, signal: AbortSignal) => {
      const receipt = coachSettingsReceiptSchema.parse(await request(signal, coachSettingsCommandSchema.parse(input)));
      if (receipt.requestId !== input.requestId || receipt.revision !== input.expectedRevision + 1)
        throw new Error('Unconfirmed Coach settings receipt');
      return receipt;
    },
  };
}
