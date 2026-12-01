export const chatSendFailedEvent = 'chat_send_failed';

export type ChatSendFailedProperties = {
  reason: 'rejected' | 'unsent' | 'offline' | 'updating' | 'uncertain';
  status?: number;
  code?: string;
};

export type NotSentState =
  | { kind: 'uncertain'; offline: boolean; updating?: boolean; unsent?: boolean }
  | { kind: 'rejected'; status: number };

const errorCode = /^[a-z][a-z0-9_.-]{0,63}$/;

function errorStatus(error: unknown) {
  const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
}

export function chatSendFailureProperties(state: NotSentState, error?: unknown): ChatSendFailedProperties {
  const reason =
    state.kind === 'rejected'
      ? 'rejected'
      : state.offline
        ? 'offline'
        : state.unsent
          ? 'unsent'
          : state.updating
            ? 'updating'
            : 'uncertain';
  const status = errorStatus(error) ?? (state.kind === 'rejected' ? errorStatus({ status: state.status }) : undefined);
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  return {
    reason,
    ...(status !== undefined && { status }),
    ...(typeof code === 'string' && errorCode.test(code) && { code }),
  };
}
