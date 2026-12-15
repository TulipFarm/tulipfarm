import type { Workspace } from '@tulipfarm/workspaces/contracts';
import type { SessionIdentity } from './query/scope';

const sessionKey = 'tulipfarm:last-session';

const clearPersistedReads = (userId: string) =>
  import('./query/persisted-reads').then(module => module.persistedReads.clear(userId));

export function lastSession(): SessionIdentity | null {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(sessionKey) ?? 'null');
    return typeof value === 'object' &&
      value !== null &&
      'userId' in value &&
      'sessionId' in value &&
      typeof value.userId === 'string' &&
      typeof value.sessionId === 'string' &&
      value.userId &&
      value.sessionId
      ? { userId: value.userId, sessionId: value.sessionId }
      : null;
  } catch {
    return null;
  }
}

export function rememberSession(identity: SessionIdentity) {
  const previous = lastSession();
  if (previous?.userId === identity.userId && previous.sessionId === identity.sessionId) return;
  if (previous && previous.userId !== identity.userId) void clearPersistedReads(previous.userId);
  try {
    window.localStorage.setItem(sessionKey, JSON.stringify(identity));
  } catch {}
}

export function forgetSession() {
  const previous = lastSession();
  try {
    window.localStorage.removeItem(sessionKey);
  } catch {}
  return previous ? clearPersistedReads(previous.userId) : Promise.resolve();
}

function storageKey(userId: string) {
  return `tulipfarm:last-workspace:${userId}`;
}

export function rememberWorkspace(userId: string, workspaceId: string) {
  try {
    window.localStorage.setItem(storageKey(userId), workspaceId);
  } catch {}
}

export function forgetWorkspace(userId: string) {
  try {
    window.localStorage.removeItem(storageKey(userId));
  } catch {}
}

function workspaceIdsKey(userId: string) {
  return `tulipfarm:workspace-ids:${userId}`;
}

function readWorkspaceIds(userId: string): Record<string, string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(workspaceIdsKey(userId)) ?? '{}');
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(entry => typeof entry[1] === 'string'))
      : {};
  } catch {
    return {};
  }
}

function writeWorkspaceIds(userId: string, ids: Record<string, string>) {
  try {
    if (Object.keys(ids).length) window.localStorage.setItem(workspaceIdsKey(userId), JSON.stringify(ids));
    else window.localStorage.removeItem(workspaceIdsKey(userId));
  } catch {}
}

export function workspaceIdHint(userId: string, slug: string): string | null {
  return readWorkspaceIds(userId)[slug] ?? null;
}

export function rememberWorkspaceId(userId: string, slug: string, workspaceId: string) {
  const ids = readWorkspaceIds(userId);
  if (ids[slug] === workspaceId) return;
  delete ids[slug];
  const kept = Object.entries(ids).slice(-19);
  writeWorkspaceIds(userId, { ...Object.fromEntries(kept), [slug]: workspaceId });
}

export function forgetWorkspaceId(userId: string, slug: string) {
  const ids = readWorkspaceIds(userId);
  if (!(slug in ids)) return;
  delete ids[slug];
  writeWorkspaceIds(userId, ids);
}

export function lastWorkspace(userId: string, workspaces: Workspace[]): Workspace | null {
  let lastWorkspaceId: string | null = null;
  try {
    lastWorkspaceId = window.localStorage.getItem(storageKey(userId));
  } catch {}
  const workspace = workspaces.find(item => item.id === lastWorkspaceId) ?? workspaces[0] ?? null;
  if (lastWorkspaceId && !workspaces.some(item => item.id === lastWorkspaceId)) forgetWorkspace(userId);
  return workspace;
}

export function workspaceDestination(userId: string, workspaces: Workspace[]) {
  const workspace = lastWorkspace(userId, workspaces);
  return workspace ? `/${workspace.slug}` : '/create-workspace';
}
