import { useSyncExternalStore } from 'react';

const returnKey = 'tulipfarm:mcp-sign-in-return';
const connectedKey = 'tulipfarm:mcp-connected';

export function startMcpSignIn(authorizationUrl: string) {
  const url = new URL(authorizationUrl);
  if (url.protocol !== 'https:') throw new Error('MCP sign-in must use HTTPS');
  sessionStorage.setItem(returnKey, `${window.location.pathname}${window.location.search}${window.location.hash}`);
  window.location.assign(url.href);
}

export function takeMcpSignInReturn() {
  const path = sessionStorage.getItem(returnKey);
  sessionStorage.removeItem(returnKey);
  return path?.startsWith('/') && !path.startsWith('//') && !path.startsWith('/mcp/callback') ? path : null;
}

export function markMcpConnected(integrationId: string) {
  sessionStorage.setItem(connectedKey, integrationId);
}

export function takeMcpConnected() {
  const id = sessionStorage.getItem(connectedKey);
  sessionStorage.removeItem(connectedKey);
  return id;
}

const pastes = new Map<string, string>();
const pasteListeners = new Set<() => void>();
const notifyPastes = () => pasteListeners.forEach(listener => listener());

export function startMcpPasteSignIn(integrationId: string, authorizationUrl: string) {
  if (new URL(authorizationUrl).protocol !== 'https:') throw new Error('MCP sign-in must use HTTPS');
  pastes.set(integrationId, authorizationUrl);
  notifyPastes();
}

export function endMcpPasteSignIn(integrationId: string) {
  if (pastes.delete(integrationId)) notifyPastes();
}

export function useMcpPasteSignIn(integrationId: string | undefined) {
  return useSyncExternalStore(
    listener => {
      pasteListeners.add(listener);
      return () => pasteListeners.delete(listener);
    },
    () => (integrationId ? (pastes.get(integrationId) ?? null) : null),
  );
}
