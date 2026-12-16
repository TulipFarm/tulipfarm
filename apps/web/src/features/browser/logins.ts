import { useMemo } from 'react';
import { z } from 'zod';
import { browserSessionStateSchema, browserSiteOf } from '@tulipfarm/browser/contracts';
import { grantSchema, type SecretGrant } from '@/features/secrets/contracts';
import { apiOrigin } from '@/lib/auth';
import { useFeatureChanges, useFeatureRead } from '@/lib/query';
import { TableRequestError } from '@/features/tables/request-state';
import { createTableRequester } from '@/features/tables/table-request';

const browserLoginSummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  site: z.string(),
  ownerMembershipId: z.uuid(),
  status: z.enum(['active', 'needs-sign-in', 'suspended']),
  grants: z.array(grantSchema),
  canManage: z.boolean(),
  canUse: z.boolean(),
  createdAt: z.string(),
  savedAt: z.string(),
  lastUsedAt: z.string().nullable(),
});
export type BrowserLoginSummary = z.infer<typeof browserLoginSummarySchema>;

const messages: Record<string, string> = {
  'invalid-request': 'Check the name and site. To save a login, sign in to the site in this browser first.',
  'browser-login-not-found': 'This login was deleted or is no longer shared with you.',
  'browser-login-unavailable':
    'This login can’t be used or saved here. Its owner may have left the workspace, or it’s someone else’s login.',
  'browser-login-project-chat': 'Saved logins work only in your own chats outside projects.',
  'browser-login-too-large': 'This site keeps too much data to save as a login.',
  'browser-logins-unavailable': 'Logins aren’t available right now. Try again later.',
  'browser-not-found': 'This browser has closed. Ask the agent to open it again.',
  'browser-unavailable': 'The browser isn’t reachable right now. Try again in a moment.',
};

export function browserLoginErrorMessage(error: unknown) {
  return error instanceof TableRequestError
    ? error.message
    : 'Couldn’t confirm whether this worked. Check your connection.';
}

const listSchema = z.object({ enabled: z.boolean(), logins: z.array(browserLoginSummarySchema) });
const profileSummarySchema = z.object({
  sites: z.array(z.string()),
  savedAt: z.string().nullable(),
});
const profileSchema = profileSummarySchema.extend({ enabled: z.boolean() });
export type BrowserProfileState = z.infer<typeof profileSchema>;
const stateSchema = z.object({ browser: browserSessionStateSchema });

export function browserLoginsApi(workspaceId: string) {
  const workspace = `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}`;
  const base = `${workspace}/browser-logins`;
  const profileBase = `${workspace}/browser-profile`;
  const chat = (chatId: string) => `${workspace}/conversations/${encodeURIComponent(chatId)}/browser/logins`;
  const request = createTableRequester({
    fallbackCode: 'browser-logins-unavailable',
    messages,
    fallbackMessage: messages['browser-logins-unavailable']!,
  });
  const login = (id: string) => `${base}/${encodeURIComponent(id)}`;
  const timeout = () => AbortSignal.timeout(15_000);
  return {
    list: async (signal: AbortSignal, site?: string) =>
      listSchema.parse(await request(site ? `${base}?site=${encodeURIComponent(site)}` : base, signal)),
    rename: async (id: string, name: string) =>
      browserLoginSummarySchema.parse(await request(login(id), timeout(), 'PATCH', { name })),
    share: async (id: string, grants: SecretGrant[]) =>
      browserLoginSummarySchema.parse(await request(`${login(id)}/grants`, timeout(), 'PUT', { grants })),
    remove: async (id: string) => {
      await request(login(id), timeout(), 'DELETE');
    },
    save: async (chatId: string, input: { name: string; site: string }) =>
      browserLoginSummarySchema.parse(await request(chat(chatId), AbortSignal.timeout(30_000), 'POST', input)),
    load: async (chatId: string, id: string) =>
      stateSchema.parse(
        await request(`${chat(chatId)}/${encodeURIComponent(id)}/load`, AbortSignal.timeout(30_000), 'POST'),
      ).browser,
    profile: async (signal: AbortSignal) => profileSchema.parse(await request(profileBase, signal)),
    clearProfile: async () => {
      await request(profileBase, timeout(), 'DELETE');
    },
    removeProfileSite: async (site: string) =>
      profileSummarySchema.parse(
        await request(`${profileBase}/sites/${encodeURIComponent(site)}`, timeout(), 'DELETE'),
      ),
    shareProfileSite: async (input: { name: string; site: string; grants?: SecretGrant[] }) =>
      browserLoginSummarySchema.parse(await request(`${profileBase}/share`, timeout(), 'POST', input)),
  };
}

export const browserLoginKeys = {
  all: ['browser-logins'] as const,
  list: (site?: string) => ['browser-logins', 'list', site ?? ''] as const,
  profile: ['browser-logins', 'profile'] as const,
};

export function useBrowserLoginsApi(workspaceId: string) {
  return useMemo(() => browserLoginsApi(workspaceId), [workspaceId]);
}

export function useBrowserLogins(workspaceId: string, site?: string, enabled = true) {
  const api = useBrowserLoginsApi(workspaceId);
  return useFeatureRead({ key: browserLoginKeys.list(site), load: signal => api.list(signal, site), enabled });
}

export function useBrowserProfile(workspaceId: string, enabled = true) {
  const api = useBrowserLoginsApi(workspaceId);
  return useFeatureRead({ key: browserLoginKeys.profile, load: signal => api.profile(signal), enabled });
}

export function useBrowserLoginChanges() {
  const { change } = useFeatureChanges();
  return useMemo(() => ({ changed: () => change({ keys: [browserLoginKeys.all] }) }), [change]);
}

export const siteOfPage = (url: string) => browserSiteOf(url) ?? '';
