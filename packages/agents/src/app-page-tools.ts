import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  appDefinitionLimits,
  checkAppDefinition,
  type AppDefinitionIssue,
  type AppFailure,
  type AppId,
  type MembershipId,
} from '@tulipfarm/apps';
import {
  appRole,
  discardDraftChanges,
  missingAppReferences,
  publishAppVersion,
  readApp,
  readDraft,
  readDraftDefinition,
  writeDraftDefinition,
  type AppRecord,
  type AppTransaction,
} from '@tulipfarm/apps/store';
import { chatApp, leasedApps, type AppChat } from './app-tools.ts';
import { withHuman } from './saved-policy.ts';
import type { AgentStorage, AgentTransaction } from './store.ts';

const pageId = z.string().min(1).max(48);
const optionalAppId = z
  .uuid()
  .max(36)
  .optional()
  .describe('App ID when editing from a regular workspace chat. Leave out in an app edit chat.');

export const appPageToolCallSchemas = [
  z.strictObject({
    tool: z.literal('apps.page.read'),
    appId: optionalAppId,
    page: pageId.optional().describe('ID of one page to read. Leave it out to read every page.'),
  }),
  z.strictObject({
    tool: z.literal('apps.page.replace'),
    appId: optionalAppId,
    page: z
      .looseObject({
        id: pageId.describe('Page ID. A page with this ID is replaced; a new ID adds a page at the end.'),
      })
      .describe(
        'The whole page: id, slug, title, optional row { tableId }, sources, actions, and surface (createSurface then updateComponents messages for catalog tulipfarm/apps@1).',
      ),
    expectedRevision: z
      .number()
      .int()
      .min(0)
      .describe('The revision apps.page.read or the last apps.page.replace returned.'),
  }),
  z.strictObject({ tool: z.literal('apps.page.check'), appId: optionalAppId }),
] as const;
const appPageToolCallSchema = z.discriminatedUnion('tool', appPageToolCallSchemas);
export type AppPageToolCall = z.infer<typeof appPageToolCallSchema>;
export type AppPageToolName = AppPageToolCall['tool'];

export const appPageToolDescriptions: Record<AppPageToolName, string> = {
  'apps.page.read':
    "Read the pages of a private app (this chat's app, or the given appId), with the revision. Changes nothing.",
  'apps.page.replace': `Replace one page of a private app (this chat's app, or the given appId), or add it when its ID is new. Pass the revision you last read; stale-draft means the app changed, so read it again first. When the app has no issues, it publishes live automatically. Returns the new revision, published flag, and any remaining issues by JSON path. An app holds at most ${appDefinitionLimits.pages} pages. Keep your reply after publishing to 1-2 short sentences; never tell the user to open an app editor.`,
  'apps.page.check':
    "Check the pages of a private app (this chat's app, or the given appId), including that every table, field, file, workflow and agent they name still exists. Returns each issue with its JSON path, such as /pages/0/actions/1/pageId. Changes nothing.",
};

type Failure = { readonly error: AppFailure['code']; readonly message: string; readonly retryable: boolean };
const failure = ({ code, message, retryable }: AppFailure): Failure => ({ error: code, message, retryable });

type DraftPage = { readonly id: string } & Record<string, unknown>;
const draftPagesSchema = z.object({ pages: z.array(z.looseObject({ id: z.string() })) });

const draftPages = (definition: unknown): DraftPage[] => draftPagesSchema.safeParse(definition).data?.pages ?? [];

const derivedUuid = (...parts: string[]) => {
  const hex = createHash('sha256').update(parts.join('\n')).digest('hex');
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const withPage = (pages: readonly DraftPage[], page: DraftPage) =>
  pages.some(({ id }) => id === page.id) ? pages.map(item => (item.id === page.id ? page : item)) : [...pages, page];

export function createAppPages(runtime: AgentStorage) {
  async function withApp<T>(
    chat: AppChat,
    requestedAppId: string | undefined,
    action: (tx: AppTransaction, appId: AppId, app: AppRecord) => Promise<T>,
  ): Promise<T | Failure> {
    return withHuman(runtime, chat.workspaceId, chat.actor, 'read', async (raw: AgentTransaction) => {
      const tx = { client: raw.client, schema: raw.schema };
      const bound = await chatApp(tx, chat.conversationId);
      if (bound && requestedAppId && requestedAppId !== bound)
        return failure({ code: 'forbidden', message: 'This chat cannot edit app pages', retryable: false });
      const appId = bound ?? (requestedAppId as AppId | undefined) ?? null;
      const app = appId && (await readApp(tx, appId));
      if (
        !app ||
        app.kind !== 'private' ||
        app.archivedAt !== null ||
        (await appRole(tx, app.id, chat.actor.membershipId as MembershipId)) !== 'edit'
      )
        return failure({ code: 'forbidden', message: 'This chat cannot edit app pages', retryable: false });
      return action(tx, app.id, app);
    });
  }

  async function issues(tx: AppTransaction, definition: unknown): Promise<AppDefinitionIssue[]> {
    const checked = checkAppDefinition(definition ?? { pages: [] });
    return checked.ok ? missingAppReferences(tx, checked.definition) : checked.issues;
  }

  const read = (chat: AppChat, requestedAppId: string | undefined, page: string | undefined) =>
    withApp(chat, requestedAppId, async (tx, appId) => {
      const draft = (await readDraftDefinition(tx, appId))!;
      const pages = draftPages(draft.definition);
      if (page === undefined) return { revision: draft.revision, pages };
      const found = pages.find(({ id }) => id === page);
      return found
        ? { revision: draft.revision, page: found }
        : failure({ code: 'not-found', message: `No page has ID ${page}`, retryable: false });
    });

  const replace = (chat: AppChat, requestedAppId: string | undefined, page: DraftPage, expectedRevision: number) =>
    withApp(chat, requestedAppId, async (tx, appId, app) => {
      const definition = { pages: withPage(draftPages((await readDraftDefinition(tx, appId))!.definition), page) };
      const written = await writeDraftDefinition(tx, {
        appId,
        conversationId: chat.conversationId,
        membershipId: chat.actor.membershipId as MembershipId,
        expectedRevision,
        definition,
      });
      if (!written.ok) return failure(written.failure);
      const foundIssues = await issues(tx, definition);
      let published = false;
      if (foundIssues.length === 0) {
        const result = await publishAppVersion(tx, {
          appId,
          requestId: derivedUuid('chat-page-publish', chat.conversationId, String(written.revision)),
          requestedBy: chat.actor.membershipId as MembershipId,
          revision: written.revision,
          generation: app.releaseGeneration,
        });
        published = result.ok;
      }
      return {
        appId,
        slug: app.slug,
        title: app.title,
        revision: written.revision,
        published,
        issues: foundIssues,
      };
    });

  const check = (chat: AppChat, requestedAppId: string | undefined) =>
    withApp(chat, requestedAppId, async (tx, appId) => {
      const draft = (await readDraftDefinition(tx, appId))!;
      const found = await issues(tx, draft.definition);
      return { revision: draft.revision, ok: found.length === 0, issues: found };
    });

  return {
    async admitted(chat: AppChat) {
      return !('error' in (await withApp(chat, undefined, async () => ({ admitted: true }))));
    },

    invoke(chat: AppChat, call: AppPageToolCall): Promise<unknown> {
      switch (call.tool) {
        case 'apps.page.read':
          return read(chat, call.appId, call.page);
        case 'apps.page.replace':
          return replace(chat, call.appId, call.page, call.expectedRevision);
        case 'apps.page.check':
          return check(chat, call.appId);
      }
    },

    async finishTurn(chat: AppChat) {
      await withHuman(runtime, chat.workspaceId, chat.actor, 'read', async raw => {
        const tx = { client: raw.client, schema: raw.schema };
        for (const appId of await leasedApps(tx, chat.conversationId)) {
          const app = await readApp(tx, appId);
          if (!app || app.kind !== 'private') continue;
          const lease = (await readDraft(tx, appId))?.lease;
          if (lease?.conversationId === chat.conversationId) await discardDraftChanges(tx, appId, lease.id);
        }
      });
    },
  };
}
export type AppPages = ReturnType<typeof createAppPages>;
