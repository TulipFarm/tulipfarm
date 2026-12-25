import { z } from 'zod';
import type { QueryKey } from '@tanstack/react-query';
import { creditSummarySchema } from '@tulipfarm/workspace-storage/credits-contracts';
import type { EarlyRead } from '@/lib/query/early-reads';
import type { PersistedRead } from '@/lib/query/persisted-reads';
import { creditKeys } from '@/lib/credit-keys';
import { chatGptConnectionsSchema } from '@/features/models/chatgpt-plan-api';
import { tokenConnectionsSchema } from '@/features/models/token-plan-api';
import { projectApi, projectListSchema } from '@/features/projects/api';
import { projectKeys } from '@/features/projects/queries';
import { integrationDirectoryPersistedReads, integrationDirectoryReads } from '@/features/integrations/directory-reads';
import { ownRecentSections, recentItemsSchema, recentKey } from '@/features/navigation/recent-queries';
import { persistedDetailReads } from '@/features/navigation/persisted-details';
import { persistedPanelReads } from '@/features/navigation/persisted-panels';
import { persistedListReads } from '@/features/navigation/persisted-lists';
import { secretsApi } from '@/features/secrets/api';
import { capabilitiesSchema as secretsCapabilitiesSchema } from '@/features/secrets/contracts';
import { secretsKeys } from '@/features/secrets/queries';
import { chatHistorySchema, chatListSchema, conversationApi } from './conversation-api';
import { conversationKeys } from './queries';

const chatId = z.uuid();
const projectId = z.uuid();
const settingsPages = new Set(['settings', 'members', 'teams', 'grants']);

export function workspacePageReads(
  workspaceId: string,
  slug: string,
  pathname: string,
  search: Record<string, unknown>,
): EarlyRead[] {
  const [first, page, id, ...rest] = pathname.replace(/\/+$/, '').split('/').slice(1);
  if (first !== slug) return [];
  if (page !== undefined && settingsPages.has(page))
    return [{ key: secretsKeys.capabilities, load: secretsApi(workspaceId).capabilities }];
  const conversations = conversationApi(workspaceId, () => {});
  const projects = { key: projectKeys.list(), load: projectApi(workspaceId).list };
  if (page === undefined || page === 'projects') return id === undefined ? [projects] : [];
  if (page === 'integrations') return id === undefined ? integrationDirectoryReads(workspaceId) : [];
  if (page !== 'chat' || rest.length) return [];
  if (id === undefined) {
    const project = projectId.safeParse(search.project);
    const scope = project.success ? project.data : null;
    return [
      projects,
      {
        key: conversationKeys.list(false, '', 1, scope),
        load: signal => conversations.list(signal, false, '', 1, scope),
      },
    ];
  }
  if (!chatId.safeParse(id).success) return [];
  return [projects, { key: conversationKeys.history(id, 1), load: signal => conversations.history(id, signal, 1) }];
}

const listKey = z.tuple([
  z.literal('conversations'),
  z.literal('list'),
  z.strictObject({
    archived: z.literal(false),
    search: z.literal(''),
    pages: z.literal(1),
    projectId: projectId.nullable(),
    agentId: z.null(),
    scope: z.literal('scoped'),
  }),
]);
const historyKey = z.tuple([
  z.literal('conversations'),
  z.literal('detail'),
  chatId,
  z.literal('history'),
  z.strictObject({ pages: z.literal(1) }),
]);
const projectsKey = z.tuple([z.literal('projects'), z.literal('list')]);
const pinnedKey = z.tuple([z.literal('conversations'), z.literal('list'), z.literal('pinned')]);
const creditsKey = JSON.stringify(creditKeys.balance());
const recentKeys = new Set(ownRecentSections.map(section => JSON.stringify(recentKey(section))));
const chatGptKey = z.tuple([z.literal('models'), z.literal('chatgpt-connection')]);
const tokenPlanKey = z.tuple([z.literal('models'), z.enum(['claude-connection', 'copilot-connection'])]);
const secretsCapabilitiesKey = z.tuple([z.literal('secrets'), z.literal('capabilities')]);
const matches = (schema: z.ZodType) => (key: QueryKey) => schema.safeParse(key).success;

export const persistedPageReads: PersistedRead[] = [
  { name: 'chat-list', limit: 4, match: matches(listKey), schema: chatListSchema },
  {
    name: 'chat-history',
    limit: 12,
    match: matches(historyKey),
    schema: chatHistorySchema.refine(history => history.messages.length > 0),
  },
  { name: 'projects', limit: 1, match: matches(projectsKey), schema: projectListSchema },
  { name: 'pinned-chats', limit: 1, match: matches(pinnedKey), schema: chatListSchema.shape.chats },
  {
    name: 'sidebar-recents',
    limit: ownRecentSections.length,
    match: key => recentKeys.has(JSON.stringify(key)),
    schema: recentItemsSchema,
  },
  { name: 'credits', limit: 1, match: key => JSON.stringify(key) === creditsKey, schema: creditSummarySchema },
  { name: 'chatgpt-connection', limit: 1, match: matches(chatGptKey), schema: chatGptConnectionsSchema.nullable() },
  { name: 'token-plan-connection', limit: 2, match: matches(tokenPlanKey), schema: tokenConnectionsSchema.nullable() },
  {
    name: 'secrets-capabilities',
    limit: 1,
    match: matches(secretsCapabilitiesKey),
    schema: secretsCapabilitiesSchema,
  },
  ...integrationDirectoryPersistedReads,
  ...persistedListReads,
  ...persistedDetailReads,
  ...persistedPanelReads,
];
