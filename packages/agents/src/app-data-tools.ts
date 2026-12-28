import { escapeIdentifier } from 'pg';
import { z } from 'zod';
import { AccessDenied, currentMember } from '@tulipfarm/access';
import { derivedAppId, type AppFailure, type AppId, type MembershipId } from '@tulipfarm/apps';
import { appRole, readApp } from '@tulipfarm/apps/store';
import {
  approveDataView,
  createDataView,
  listDataViews,
  mayShareDataView,
  revokeDataView,
  shareDataView,
  type DataViewEntry,
} from '@tulipfarm/tables/data-view-store';
import { dataViewDraftSchema } from '@tulipfarm/tables/data-views';
import { TableValidationError, type TableField } from '@tulipfarm/tables/definition';
import type { AppChat } from './app-tools.ts';
import { chatApproval, chatConfirmedDataView } from './chat-action-review.ts';
import { withHuman } from './saved-policy.ts';
import type { AgentStorage, AgentTransaction } from './store.ts';

const waitingViews = 50;
const optionalAppId = z
  .uuid()
  .max(36)
  .optional()
  .describe("The public app's ID, from apps.list. Leave out in an app edit chat.");
const viewId = z.uuid().max(36).describe('Data view ID, from apps.data.create or apps.data.list.');
const draft = dataViewDraftSchema.shape;

export const appDataToolCallSchemas = [
  z.strictObject({ tool: z.literal('apps.data.list'), appId: optionalAppId }),
  z.strictObject({
    tool: z.literal('apps.data.create'),
    appId: optionalAppId,
    tableId: draft.tableId.describe('Table ID, from tables.list or schema.inspect.'),
    fieldIds: draft.fieldIds.describe(
      'IDs of the only fields the app may see or change, each listed once. Include just what the app needs.',
    ),
    predicate: draft.predicate.describe(
      'Rules every row must match; an empty all covers every row. Filter with a fixed value, such as Status equal to Published, whenever visitors must not see other rows. The value of a single-select field is its option ID, compared only with eq or ne. A parameter is a value the app sends with each call; on a field missing from fieldIds it may only use eq.',
    ),
    actions: draft.actions.describe(
      'What the app may do with matching rows, each listed once. read also covers listing. update and delete need read.',
    ),
  }),
  z.strictObject({ tool: z.literal('apps.data.share'), appId: optionalAppId, viewId }),
  z.strictObject({ tool: z.literal('apps.data.approve'), appId: optionalAppId, viewId }),
  z.strictObject({ tool: z.literal('apps.data.revoke'), appId: optionalAppId, viewId }),
] as const;
const appDataToolCallSchema = z.discriminatedUnion('tool', appDataToolCallSchemas);
export type AppDataToolCall = z.infer<typeof appDataToolCallSchema>;
export type AppDataToolName = AppDataToolCall['tool'];

export const appDataToolDescriptions: Record<AppDataToolName, string> = {
  'apps.data.list':
    "List a public app's data views: the table, fields, row rules and actions each one covers, and whether the app has access yet. Needs edit access to the app, or a workspace admin. In a workspace chat, an admin can leave out appId to list every shared view that waits for approval. Changes nothing.",
  'apps.data.create':
    'Create a data view, which describes the table rows a public app may use. It gives the app no access until it is shared. A view cannot be edited; create another one and stop sharing the old one. The person needs edit access to the app, Manage schema on the table and each row action in the view.',
  'apps.data.share':
    "Share a data view with its public app, so the app's visitors can reach those rows. In Auto permission mode a workspace admin's share is approved at once. Otherwise an admin must approve it before the app gets access. waiting-approval means nothing was shared: ask the person, and call this again only after they say yes. Needs the same access as apps.data.create.",
  'apps.data.approve':
    'Approve a shared data view, which gives the public app access to those rows. Only a workspace admin can approve. waiting-approval means nothing was approved: ask the person, and call this again only after they say yes.',
  'apps.data.revoke':
    "Stop sharing a data view, which ends the public app's access to those rows at once. Call it only when the person asks. Needs edit access to the app, or a workspace admin.",
};

type Failure = { readonly error: AppFailure['code']; readonly message: string; readonly retryable: false };
const refuse = (error: AppFailure['code'], message: string): Failure => ({ error, message, retryable: false });
class Refused extends Error {
  readonly failure: Failure;
  constructor(failure: Failure) {
    super(failure.message);
    this.failure = failure;
  }
}
const fail = (error: AppFailure['code'], message: string): never => {
  throw new Refused(refuse(error, message));
};

const tableAccess =
  "The person needs Manage schema on this table and each row action the view allows, and the app can't be archived. The Workspace members table can't be shared.";

function dataAccess(view: DataViewEntry) {
  const fields = new Map<string, TableField>(view.table?.fields.map(field => [field.id, field]));
  const label = (id: string) => fields.get(id)?.label ?? id;
  const shown = (id: string, value: string | boolean) => {
    const field = fields.get(id);
    return field && 'options' in field ? (field.options.find(option => option.id === value)?.label ?? value) : value;
  };
  return {
    id: view.id,
    table: view.table?.label ?? null,
    fields: view.fieldIds.map(id => ({ id, label: label(id) })),
    rows: view.predicate.all.map(test => ({
      field: label(test.fieldId),
      op: test.op,
      ...('operand' in test
        ? test.operand.kind === 'value'
          ? { value: shown(test.fieldId, test.operand.value) }
          : { parameter: test.operand.name }
        : {}),
    })),
    actions: view.actions,
    access: view.approvedBy ? 'approved' : view.sharedBy ? 'waiting-for-admin' : 'not-shared',
    blockers: view.blockers,
  };
}

export function createAppDataTools(
  runtime: AgentStorage,
  boundApp: (tx: AgentTransaction, conversationId: string) => Promise<AppId | null>,
) {
  type Transaction = AgentTransaction & { commonVersion: number };
  type Need = 'edit' | 'admin' | 'either';

  async function target(tx: Transaction, chat: AppChat, requested: string | undefined, need: Need) {
    const bound = await boundApp(tx, chat.conversationId);
    if (bound && requested && requested !== bound)
      return fail('forbidden', 'This chat works on one app. Use a workspace chat for another app.');
    const appId = bound ?? (requested as AppId | undefined);
    if (!appId) return fail('not-found', 'Pass the appId of the public app, from apps.list.');
    const app = await readApp(tx, appId);
    const role = app && (await appRole(tx, appId, chat.actor.membershipId as MembershipId));
    const admin = (await currentMember(tx, chat.actor)).role === 'admin';
    if (!app || app.archivedAt !== null || (!role && !admin)) return fail('forbidden', 'This app is not available.');
    if (need === 'admin' && !admin)
      return fail('forbidden', 'Only a workspace admin can approve a data view. Ask one to approve it.');
    if (need !== 'admin' && role !== 'edit' && !(need === 'either' && admin))
      return fail('forbidden', 'The person needs edit access to this app.');
    if (app.kind !== 'public')
      return fail('forbidden', "Only public apps use data views. A private app reads tables with its viewer's access.");
    return { appId, title: app.title };
  }

  const tables = (tx: Transaction, chat: AppChat) => ({ ...tx, workspaceId: chat.workspaceId });

  async function entry(tx: Transaction, chat: AppChat, appId: AppId, id: string) {
    const [found] = await listDataViews(tables(tx, chat), appId, id);
    return found ?? fail('not-found', 'This app has no data view with that ID.');
  }

  const within = <T>(chat: AppChat, mode: 'read' | 'write', action: (tx: Transaction) => Promise<T>) =>
    withHuman(runtime, chat.workspaceId, chat.actor, mode, action);

  async function list(chat: AppChat, requested: string | undefined) {
    return within(chat, 'read', async tx => {
      if (requested || (await boundApp(tx, chat.conversationId))) {
        const { appId, title } = await target(tx, chat, requested, 'either');
        return {
          app: { id: appId, title },
          views: (await listDataViews(tables(tx, chat), appId)).map(dataAccess),
        };
      }
      if ((await currentMember(tx, chat.actor)).role !== 'admin')
        return fail('forbidden', 'Pass the appId of an app this person can edit, from apps.list.');
      const name = (relation: string) => `${escapeIdentifier(tx.schema)}.${escapeIdentifier(relation)}`;
      const { rows } = await tx.client.query<{ id: string; appId: AppId; title: string }>(
        `SELECT v.id, a.id AS "appId", a.title FROM ${name('tf_app_data_view_grants')} g
         JOIN ${name('tf_app_data_views')} v ON v.id=g.view_id JOIN ${name('tf_apps')} a ON a.id=v.app_id
         WHERE g.approved_by IS NULL AND a.archived_at IS NULL ORDER BY g.shared_at, v.id LIMIT $1`,
        [waitingViews + 1],
      );
      const views = [];
      for (const row of rows.slice(0, waitingViews))
        views.push({
          app: { id: row.appId, title: row.title },
          ...dataAccess(await entry(tx, chat, row.appId, row.id)),
        });
      return { waitingForAdmin: true, views, ...(rows.length > waitingViews ? { truncated: true } : {}) };
    });
  }

  async function create(chat: AppChat, call: Extract<AppDataToolCall, { tool: 'apps.data.create' }>, callId: string) {
    return within(chat, 'read', async tx => {
      const { appId } = await target(tx, chat, call.appId, 'edit');
      const { tableId, fieldIds, predicate, actions } = call;
      const id = derivedAppId('app-data-view', chat.actor.membershipId as MembershipId, callId);
      const view = await createDataView(
        tables(tx, chat),
        chat.actor,
        { appId, tableId, fieldIds, predicate, actions },
        id,
      );
      return dataAccess(await entry(tx, chat, appId, view.id));
    });
  }

  async function grant(
    chat: AppChat,
    call: Extract<AppDataToolCall, { tool: 'apps.data.share' | 'apps.data.approve' }>,
    turnId: string,
  ) {
    const sharing = call.tool === 'apps.data.share';
    const need = sharing ? 'edit' : 'admin';
    const before = await within(chat, 'read', async tx => {
      const { appId, title } = await target(tx, chat, call.appId, need);
      const view = await entry(tx, chat, appId, call.viewId);
      if (sharing && !(await mayShareDataView(tables(tx, chat), chat.actor, view)))
        return fail('forbidden', tableAccess);
      if (view.blockers.includes('view-unresolvable') || !view.table)
        return fail('definition-invalid', 'The table changed and this view no longer fits it. Create a new data view.');
      if (!sharing && !view.sharedBy) return fail('approval-required', 'Share this data view before approving it.');
      return { title, view, table: view.table.label };
    });
    if (sharing ? before.view.sharedBy : before.view.approvedBy) return dataAccess(before.view);
    const origin = { conversationId: chat.conversationId, turnId };
    const approved =
      (await chatApproval(runtime, chat.workspaceId, chat.actor, origin, 'high')) !== null ||
      (await within(chat, 'read', tx =>
        chatConfirmedDataView(tx, chat.actor, origin, { tool: call.tool, viewId: call.viewId, table: before.table }),
      ));
    if (!approved)
      return {
        status: 'waiting-approval',
        app: before.title,
        view: dataAccess(before.view),
        message: `Nothing was ${sharing ? 'shared' : 'approved'}. Ask the person to confirm in this reply: name the app, the "${before.table}" table, the fields, which rows and what the app may do with them. After they say yes, call ${call.tool} again with this viewId.`,
      };
    return within(chat, 'read', async tx => {
      const { appId } = await target(tx, chat, call.appId, need);
      const input = { appId, viewId: call.viewId };
      if (sharing) await shareDataView(tables(tx, chat), chat.actor, input);
      else await approveDataView(tables(tx, chat), chat.actor, input);
      return dataAccess(await entry(tx, chat, appId, call.viewId));
    });
  }

  async function revoke(chat: AppChat, requested: string | undefined, id: string) {
    return within(chat, 'write', async tx => {
      const { appId } = await target(tx, chat, requested, 'either');
      await entry(tx, chat, appId, id);
      await revokeDataView(tables(tx, chat), chat.actor, { appId, viewId: id });
      return dataAccess(await entry(tx, chat, appId, id));
    });
  }

  return {
    async invoke(chat: AppChat, call: AppDataToolCall, request: { turnId: string; callId: string }): Promise<unknown> {
      try {
        switch (call.tool) {
          case 'apps.data.list':
            return await list(chat, call.appId);
          case 'apps.data.create':
            return await create(chat, call, request.callId);
          case 'apps.data.share':
          case 'apps.data.approve':
            return await grant(chat, call, request.turnId);
          case 'apps.data.revoke':
            return await revoke(chat, call.appId, call.viewId);
        }
      } catch (error) {
        if (error instanceof Refused) return error.failure;
        if (error instanceof TableValidationError)
          return {
            ...refuse('definition-invalid', error.message),
            ...(error.fieldId ? { fieldId: error.fieldId } : {}),
          };
        if (error instanceof AccessDenied) return refuse('forbidden', tableAccess);
        throw error;
      }
    },
  };
}
