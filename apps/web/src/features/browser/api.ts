import { z } from 'zod';
import {
  browserClipboardSchema,
  browserFrameSchema,
  browserSessionStateSchema,
  type BrowserInput,
  type BrowserSessionState,
} from '@tulipfarm/browser/contracts';
import { apiOrigin } from '@/lib/auth';
import { TableRequestError } from '@/features/tables/request-state';
import { createTableRequester } from '@/features/tables/table-request';

export type { BrowserSessionState };
export { browserClipboardSchema, browserFrameSchema, browserSessionStateSchema };

const messages: Record<string, string> = {
  'browser-not-found': 'This browser has closed. Ask the agent to open it again.',
  'browser-unavailable': 'The browser isn’t reachable right now. Try again in a moment.',
  'conversation-not-found': 'This chat is no longer available to you.',
  'task-not-found': 'This run is no longer available to you.',
};

export type BrowserTarget = { kind: 'chat'; chatId: string } | { kind: 'run'; taskId: string };

export function browserErrorMessage(error: unknown) {
  return error instanceof TableRequestError ? error.message : 'Couldn’t reach the browser. Check your connection.';
}

const stateResponse = z.object({ browser: browserSessionStateSchema.nullable() });

export function browserApi(workspaceId: string, target: BrowserTarget) {
  const owner =
    target.kind === 'chat'
      ? `conversations/${encodeURIComponent(target.chatId)}`
      : `agent-tasks/${encodeURIComponent(target.taskId)}`;
  const base = `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/${owner}/browser`;
  const request = createTableRequester({
    fallbackCode: 'browser-unavailable',
    messages,
    fallbackMessage: messages['browser-unavailable']!,
  });
  return {
    liveUrl: `${base}/live`,
    state: async (signal: AbortSignal) => stateResponse.parse(await request(base, signal)).browser,
    input: async (inputs: BrowserInput[]) => {
      await request(`${base}/input`, AbortSignal.timeout(10_000), 'POST', inputs);
    },
  };
}
