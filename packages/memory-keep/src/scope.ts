import type { KeepScope } from './index.ts';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function id(value: string, name: string) {
  if (!uuid.test(value)) throw new TypeError(`${name} must be a UUID`);
  return BigInt(`0x${value.replaceAll('-', '')}`)
    .toString(36)
    .padStart(25, '0');
}

export function keepWorkspaceUser(workspaceId: string) {
  return `ws-${id(workspaceId, 'workspaceId')}`;
}

export function keepMemberScope(workspaceId: string, membershipId: string): KeepScope {
  return { user: `${keepWorkspaceUser(workspaceId)}-m-${id(membershipId, 'membershipId')}` };
}

export function keepWorkspaceKnowledgeScope(workspaceId: string): KeepScope {
  return { user: `${keepWorkspaceUser(workspaceId)}-kb` };
}

export function keepConversationScope(workspaceId: string, conversationId: string): KeepScope {
  return { user: `${keepWorkspaceUser(workspaceId)}-c-${id(conversationId, 'conversationId')}` };
}

export const keepProfilePath = '/profile.md';

export function keepAgentScope(workspaceId: string, agentId: string): KeepScope {
  return { user: `${keepWorkspaceUser(workspaceId)}-a-${id(agentId, 'agentId')}` };
}

export const keepLessonsPath = '/learned-lessons.md';
export const keepEarlierLessonsPath = '/lessons.md';
