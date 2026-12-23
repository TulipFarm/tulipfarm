import {
  onboardingDraftSchema,
  workspaceUrlAvailabilitySchema,
  type OnboardingProfile,
  type SaveOnboardingDetails,
} from '@tulipfarm/workspaces/onboarding-contracts';
import { workspaceSchema, type Workspace } from '@tulipfarm/workspaces/contracts';
import { apiOrigin } from './auth';
import { requestJson, responseError } from './http';
import { getWorkspaceSetup, WorkspaceRequestError } from './workspaces';

export function protectionUnavailable(error: unknown) {
  return (
    error instanceof WorkspaceRequestError && error.status === 503 && error.message === 'abuse-protection-unavailable'
  );
}

export async function retryProtection<T>(
  run: () => Promise<T>,
  active: () => boolean,
  onRetry?: (waiting: boolean) => void,
) {
  try {
    return await run();
  } catch (error) {
    if (!protectionUnavailable(error) || !active()) throw error;
    onRetry?.(true);
    await new Promise(resolve => window.setTimeout(resolve, 5000));
    if (!active()) throw error;
    onRetry?.(false);
    return run();
  }
}

export async function waitForWorkspace(id: string, active: () => boolean) {
  while (active()) {
    const setup = await getWorkspaceSetup(id);
    if (setup.error || setup.stage === 'unavailable') return false;
    if (setup.stage === 'ready') return true;
    await new Promise(resolve => window.setTimeout(resolve, 1500));
  }
  return false;
}

export function newOnboardingToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function request(path: string, body: unknown) {
  return requestJson(`${apiOrigin}/v1/onboarding/${path}`, {
    method: 'POST',
    body,
    tolerateInvalid: false,
    onError: (response, data) =>
      new WorkspaceRequestError(
        response.status,
        responseError(data, 'Could not save your onboarding details. Please try again.'),
      ),
  });
}
export async function saveOnboarding(token: string, details: SaveOnboardingDetails) {
  return onboardingDraftSchema.parse(await request('drafts', { token, details }));
}
export async function workspaceUrlAvailable(slug: string) {
  return workspaceUrlAvailabilitySchema.parse(await request('availability', { slug })).available;
}
export async function resumeOnboarding(token: string) {
  return onboardingDraftSchema.parse(await request('resume', { token }));
}
export async function completeOnboarding(token: string, challengeToken: string) {
  return workspaceSchema.parse(await request('complete', { token, ...(challengeToken ? { challengeToken } : {}) }));
}

export async function saveOnboardingPreferences(token: string, workspaceId: string, profile: OnboardingProfile) {
  await request('preferences', { token, workspaceId, profile });
}

export function firstChatState(prompt?: string | null) {
  return { firstChat: prompt ? { prompt } : {} };
}

declare module '@tanstack/react-router' {
  interface HistoryState {
    firstChat?: { prompt?: string };
    createdWorkspace?: { workspace: Workspace; draft: Awaited<ReturnType<typeof saveOnboarding>>; redirect?: string };
  }
}

const continueKey = 'tulipfarm:continue-onboarding';
export function markOnboardingToContinue(workspaceId: string) {
  try {
    sessionStorage.setItem(continueKey, workspaceId);
  } catch {}
}
export function takeOnboardingToContinue(workspaceId: string) {
  try {
    if (sessionStorage.getItem(continueKey) !== workspaceId) return false;
    sessionStorage.removeItem(continueKey);
    return true;
  } catch {
    return false;
  }
}
