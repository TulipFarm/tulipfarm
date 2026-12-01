import { invitationTokenSchema } from '@tulipfarm/workspaces/invitation-token';
import { z } from 'zod';

const storageKey = 'tulipfarm.pending-invitation';
const keepFor = 24 * 60 * 60 * 1000;
const pendingSchema = z.object({ token: invitationTokenSchema, until: z.number() });

export function rememberInvitation(token: string) {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify({ token, until: Date.now() + keepFor }));
  } catch {}
}

export function forgetInvitation() {
  try {
    window.localStorage.removeItem(storageKey);
  } catch {}
}

export function pendingInvitationDestination() {
  try {
    const stored = window.localStorage.getItem(storageKey);
    if (!stored) return null;
    const pending = pendingSchema.safeParse(JSON.parse(stored));
    if (pending.success && pending.data.until > Date.now()) return `/invite?token=${pending.data.token}`;
  } catch {}
  forgetInvitation();
  return null;
}
