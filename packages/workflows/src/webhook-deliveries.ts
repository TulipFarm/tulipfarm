import type { Definition, Trigger } from './contracts.ts';
import { webhookExample } from './webhook-example.ts';

type WebhookTrigger = Extract<Trigger, { kind: 'webhook' }>;
export type WebhookHeaders = Record<string, string | string[] | undefined>;

export const bodyAt = (body: unknown, path: string[]) =>
  path.reduce<unknown>(
    (item, part) =>
      item !== null && typeof item === 'object' && Object.hasOwn(item, part) ? Reflect.get(item, part) : undefined,
    body,
  );
export const sentHeader = (headers: WebhookHeaders, name: string) => {
  const sent = headers[name];
  return Array.isArray(sent) ? sent.join(', ') : sent;
};

export function deliveryRequestId(trigger: Trigger | null, body: unknown, headers: WebhookHeaders) {
  const dedupe = trigger?.kind === 'webhook' ? trigger.payload?.dedupe : undefined;
  const value = !dedupe
    ? bodyAt(body, ['requestId'])
    : dedupe.source === 'header'
      ? sentHeader(headers, dedupe.name)
      : dedupe.source === 'body'
        ? bodyAt(body, dedupe.path)
        : undefined;
  const text = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
  return text || null;
}

export function webhookSample(
  trigger: WebhookTrigger,
  requestId: string,
  steps: Definition['steps'] = [],
): { body: unknown; headers: WebhookHeaders } {
  const payload = trigger.payload;
  const { fields, headers } = webhookExample(payload, steps, requestId);
  const body = { test: true, ...fields };
  if (!payload) return { body: { requestId, input: body }, headers };
  const dedupe = payload.dedupe;
  if (dedupe.source === 'body') return { body, headers };
  return {
    body: { ...body, requestId },
    headers: dedupe.source === 'header' ? { ...headers, [dedupe.name]: requestId } : headers,
  };
}
