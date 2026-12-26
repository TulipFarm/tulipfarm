import { z } from 'zod';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson } from '@/lib/http';

export const inboxPushKinds = [
  { kind: 'assigned', label: 'Assigned to you', description: 'Someone assigns you a task.' },
  {
    kind: 'waiting',
    label: 'Waiting for you',
    description:
      'An agent needs an answer or approval, a workflow needs approval, a code session requests input, or your assistant needs your attention.',
  },
  { kind: 'finished', label: 'Agent finished', description: 'An agent finishes a task you’re following.' },
  {
    kind: 'failed',
    label: 'Failures & paused workflows',
    description: 'A workflow fails, pauses after consecutive failures, or an agent task fails.',
  },
  { kind: 'mention', label: 'Mentioned you', description: 'Someone mentions you in a task.' },
  {
    kind: 'reminder',
    label: 'Reminders',
    description: 'You get a notification from chat or a task reminder comes due.',
  },
] as const;

export type InboxPushKind = (typeof inboxPushKinds)[number]['kind'];

export const inboxKindsSchema = z.object({
  assigned: z.boolean(),
  waiting: z.boolean(),
  finished: z.boolean(),
  failed: z.boolean().default(true),
  mention: z.boolean(),
  reminder: z.boolean(),
});

export const inboxPushPreferencesSchema = z.object({
  configured: z.boolean(),
  vapidPublicKey: z.string().nullable(),
  subscribed: z.boolean(),
  subscriptionCount: z.number().int().nonnegative(),
  endpoints: z.array(z.string()).default([]),
  recentDeliveries: z
    .array(
      z.object({
        kind: inboxKindsSchema.keyof(),
        updatedAt: z.string(),
        accepted: z.number().int(),
        sending: z.number().int(),
        retry: z.number().int(),
        failed: z.number().int(),
        skipped: z.number().int(),
      }),
    )
    .optional(),
  kinds: inboxKindsSchema,
});
export type InboxPushPreferences = z.infer<typeof inboxPushPreferencesSchema>;

export type BrowserPushPermission = 'default' | 'granted' | 'denied' | 'unsupported';

export function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  );
}

export function browserNotificationPermission(): BrowserPushPermission {
  if (!isWebPushSupported()) return 'unsupported';
  return Notification.permission;
}

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const output = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
  return output;
}

function arrayBufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const pushBaseUrl = (workspaceId: string) => `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox/push`;

export async function readInboxPushPreferences(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<InboxPushPreferences> {
  const response = await jsonResponse(pushBaseUrl(workspaceId), {
    method: 'GET',
    signal: signal ?? AbortSignal.timeout(30_000),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('inbox-push-load-failed');
  return inboxPushPreferencesSchema.parse(await readJson(response));
}

export async function updateInboxPushPreferences(
  workspaceId: string,
  kinds: InboxPushPreferences['kinds'],
): Promise<InboxPushPreferences> {
  const response = await jsonResponse(pushBaseUrl(workspaceId), {
    method: 'PUT',
    signal: AbortSignal.timeout(30_000),
    cache: 'no-store',
    body: { kinds },
  });
  if (!response.ok) throw new Error('inbox-push-save-failed');
  return inboxPushPreferencesSchema.parse(await readJson(response));
}

async function getServiceWorkerRegistration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration('/');
  if (existing) return existing;
  return navigator.serviceWorker.register('/sw.js');
}

export async function currentBrowserEndpoint(): Promise<string | null> {
  if (!isWebPushSupported()) return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    if (!registration) return null;
    const subscription = await registration.pushManager.getSubscription();
    return subscription ? subscription.endpoint : null;
  } catch {
    return null;
  }
}

export function isCurrentBrowserSubscribed(preferences: InboxPushPreferences, endpoint: string | null): boolean {
  return endpoint !== null && preferences.endpoints.includes(endpoint);
}

export async function enableBrowserPush(
  workspaceId: string,
  vapidPublicKey: string,
): Promise<{ permission: BrowserPushPermission; preferences?: InboxPushPreferences }> {
  if (!isWebPushSupported()) return { permission: 'unsupported' };
  const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permission !== 'granted') return { permission };

  const registration = await getServiceWorkerRegistration();
  await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(vapidPublicKey),
    });
  }
  const p256dh = subscription.getKey('p256dh');
  const auth = subscription.getKey('auth');
  if (!p256dh || !auth) throw new Error('browser-push-keys-missing');

  const response = await jsonResponse(`${pushBaseUrl(workspaceId)}/subscriptions`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    cache: 'no-store',
    body: {
      endpoint: subscription.endpoint,
      p256dh: arrayBufferToBase64Url(p256dh),
      auth: arrayBufferToBase64Url(auth),
      userAgent: navigator.userAgent.slice(0, 500),
    },
  });
  if (!response.ok) throw new Error('inbox-push-subscribe-failed');
  return { permission: 'granted', preferences: inboxPushPreferencesSchema.parse(await readJson(response)) };
}

export async function disableBrowserPush(workspaceId: string): Promise<InboxPushPreferences | null> {
  if (!isWebPushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration('/');
  const subscription = registration ? await registration.pushManager.getSubscription() : null;
  if (!subscription) return null;
  const response = await jsonResponse(`${pushBaseUrl(workspaceId)}/subscriptions`, {
    method: 'DELETE',
    signal: AbortSignal.timeout(30_000),
    cache: 'no-store',
    body: { endpoint: subscription.endpoint },
  });
  if (!response.ok) throw new Error('inbox-push-unsubscribe-failed');
  return inboxPushPreferencesSchema.parse(await readJson(response));
}
