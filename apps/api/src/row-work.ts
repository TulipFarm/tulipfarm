import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AccessDenied, lockAndResolveHuman } from '@tulipfarm/access';
import { TaskTableError } from '@tulipfarm/tables/tasks-table';
import {
  AssignmentLimitsError,
  checkpointInputSchema,
  checkpointSchema,
  prerequisiteInputSchema,
  prerequisitesSchema,
  assignmentEvidenceSchema,
  attestationInputSchema,
  reconciliationInputSchema,
  requirementInputSchema,
  assignmentLimitsInputSchema,
  assignmentLimitsSchema,
  commentInputSchema,
  createRowWork,
  inboxPushInputSchema,
  inboxPushSchema,
  inboxSlackInputSchema,
  inboxSlackSchema,
  mentionableSchema,
  reminderInputSchema,
  remindersSchema,
  rowAttachmentsInputSchema,
  rowAttachmentsSchema,
  rowInboxItemSchema,
  chatReminderSchema,
  rowThreadSchema,
  taskActivitySchema,
  taskDetailSchema,
  taskGrantMemberInputSchema,
  taskKeysSchema,
  TaskReminderError,
  taskSharingInputSchema,
  taskSharingSchema,
  tasksTableSchema,
  taskWatchSchema,
  webPushSubscriptionInputSchema,
  webPushUnsubscribeInputSchema,
} from '@tulipfarm/agents/row-work';
import { webPushPublicKeyFromEnvironment } from '@tulipfarm/agents/inbox-push';
import type { Messages } from '@tulipfarm/messages';
import { messageItemSchema } from '@tulipfarm/messages/contracts';
import { workflowInboxItemSchema, type WorkflowInboxItem } from '@tulipfarm/workflows/contracts';
import { createRowAttachments, rowAttachmentSchema } from '@tulipfarm/agents/row-attachments';
import { createTaskClarifications, TaskClarificationError } from '@tulipfarm/agents/task-clarifications';
import { AttachmentError, attachmentLimit } from '@tulipfarm/conversations/attachments';
import {
  taskClarificationAnswerInputSchema,
  taskClarificationViewSchema,
} from '@tulipfarm/agents/task-clarification-contracts';
import { commonCompatibility, StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import { authConfig, type registerAuth } from './auth.ts';
import { authenticateRoutes } from './authenticated-routes.ts';
import { requestBoundaryError, sourceCheckUnavailable } from './security.ts';
import { routeValidation } from './route-validation.ts';

export function registerRowWork(
  app: FastifyInstance,
  dependencies: {
    auth: Pick<ReturnType<typeof registerAuth>['auth'], 'api'>;
    runtime: Parameters<typeof createRowWork>[0] & Parameters<typeof createTaskClarifications>[0]['runtime'];
    messages?: Pick<Messages, 'inbox'> | undefined;
    rowAttachments?: ReturnType<typeof createRowAttachments> | undefined;
    workflows?:
      | {
          inboxItems: (workspaceId: string, userId: string) => Promise<WorkflowInboxItem[]>;
          dismissInboxItem: (workspaceId: string, userId: string, runId: string) => Promise<boolean>;
        }
      | undefined;
  },
) {
  const workspaceInboxSchema = z.object({
    nextWake: z.string().optional(),
    items: z.array(z.union([rowInboxItemSchema, chatReminderSchema, workflowInboxItemSchema, messageItemSchema])),
    open: z.number(),
  });
  const files = dependencies.rowAttachments;
  const rowFiles = () => {
    if (!files) throw new StorageUnavailableError('disabled');
    return files;
  };
  const service = createRowWork(dependencies.runtime, commonCompatibility, {
    direct: true,
    ...(files ? { removeObjects: files.removeObjects } : {}),
  });
  const clarifications = createTaskClarifications({ runtime: dependencies.runtime });
  const workspace = z.object({ workspaceId: z.uuid() });
  const row = workspace.extend({ tableId: z.uuid(), rowId: z.uuid() });
  const clarificationParam = row.extend({ clarificationId: z.uuid() });
  const comment = row.extend({ itemId: z.uuid() });
  const inboxItem = workspace.extend({ itemId: z.uuid() });
  const inboxQuery = z.object({ replies: z.literal('1').optional(), messages: z.literal('1').optional() });
  const snoozeInput = z.strictObject({ until: z.iso.datetime() });
  const messageItems = async (workspaceId: string, currentUser: string) =>
    dependencies.messages
      ? dependencies.runtime.transaction(
          workspaceId,
          commonCompatibility,
          async tx => dependencies.messages?.inbox(tx, await lockAndResolveHuman(tx, currentUser)) ?? [],
        )
      : [];
  const urgency = (item: object) => Number('urgent' in item && item.urgent === true);
  async function visibleInbox(workspaceId: string, currentUser: string, withMessages: boolean) {
    const [rowInbox, workflowItems, messages, snoozes] = await Promise.all([
      service.inbox(workspaceId, currentUser),
      dependencies.workflows ? dependencies.workflows.inboxItems(workspaceId, currentUser) : Promise.resolve([]),
      withMessages ? messageItems(workspaceId, currentUser) : Promise.resolve([]),
      service.snoozes(workspaceId, currentUser),
    ]);
    const hidden = new Set(snoozes.map(row => row.item_id));
    const items = [...rowInbox.items, ...workflowItems, ...messages]
      .filter(item => !hidden.has(item.id))
      .sort((a, b) => urgency(b) - urgency(a) || Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const nextWake = [snoozes[0]?.wake_at.toISOString(), rowInbox.nextReminder].sort()[0];
    return { items: items.slice(0, 100), open: items.length, nextWake };
  }
  const taskKey = workspace.extend({ key: z.string().regex(/^tul-\d{1,10}$/i) });
  const reminder = row.extend({ reminderId: z.uuid() });
  const tableParam = workspace.extend({ tableId: z.uuid() });
  const attachmentParam = row.extend({ attachmentId: z.uuid() });
  const uploadQuery = z.object({ name: z.string().min(1).max(255), mediaType: z.string().max(127).optional() });
  const validation = routeValidation({
    missing: 'Missing row work validator',
    invalid: () => new Error('invalid-request'),
  });
  const errors = Object.fromEntries(
    [400, 401, 404, 409, 503].map(status => [status, validation.json(z.object({ error: z.string() }))]),
  );

  app.register(async routes => {
    validation.install(routes, true);
    routes.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) =>
      done(null, body),
    );
    const user = authenticateRoutes(routes, dependencies.auth, { origin: authConfig().webOrigin });
    routes.setErrorHandler((error, _request, reply) => {
      if (requestBoundaryError(error, reply)) return;
      if (sourceCheckUnavailable(error, reply, 'row-work-unavailable')) return;
      if (error instanceof AccessDenied) return reply.code(404).send({ error: 'not-found' });
      if (error instanceof AssignmentLimitsError) return reply.code(400).send({ error: error.code });
      if (error instanceof TaskTableError) return reply.code(error.status).send({ error: error.code });
      if (error instanceof TaskReminderError) return reply.code(error.status).send({ error: error.code });
      if (error instanceof TaskClarificationError) {
        const status = error.code === 'not-found' ? 404 : error.code === 'already-answered' ? 409 : 400;
        return reply.code(status).send({ error: error.code });
      }
      if (error instanceof AttachmentError)
        return reply
          .code(error.code === 'attachment-busy' ? 503 : error.code === 'attachment-size' ? 413 : 409)
          .send({ error: error.code });
      if (error instanceof StorageUnavailableError) return reply.code(503).send({ error: 'workspace-unavailable' });
      if (error instanceof z.ZodError || (typeof error === 'object' && error !== null && 'validation' in error))
        return reply.code(400).send({ error: 'invalid-request' });
      return reply.code(503).send({ error: 'row-work-unavailable' });
    });
    const thread = { 200: validation.json(rowThreadSchema), ...errors };
    const base = '/workspaces/:workspaceId/tables/:tableId/rows/:rowId';
    const prerequisites = `${base}/assignment-prerequisites`;
    const prerequisiteResponse = { 200: validation.json(prerequisitesSchema), ...errors };
    routes.get(
      prerequisites,
      {
        schema: {
          operationId: 'rowAssignmentPrerequisites',
          params: validation.json(row),
          response: prerequisiteResponse,
        },
      },
      request => {
        const p = row.parse(request.params);
        return service.prerequisites(p.workspaceId, user(request), p.tableId, p.rowId);
      },
    );
    routes.post(
      prerequisites,
      {
        schema: {
          operationId: 'rowChangeAssignmentPrerequisite',
          params: validation.json(row),
          body: validation.json(prerequisiteInputSchema),
          response: prerequisiteResponse,
        },
      },
      request => {
        const p = row.parse(request.params);
        return service.changePrerequisite(p.workspaceId, user(request), p.tableId, p.rowId, request.body);
      },
    );
    const checkpoint = `${base}/assignment-checkpoint`;
    const checkpointResponse = { 200: validation.json(checkpointSchema), ...errors };
    routes.get(
      checkpoint,
      {
        schema: { operationId: 'rowAssignmentCheckpoint', params: validation.json(row), response: checkpointResponse },
      },
      request => {
        const p = row.parse(request.params);
        return service.checkpoint(p.workspaceId, user(request), p.tableId, p.rowId);
      },
    );
    routes.put(
      checkpoint,
      {
        schema: {
          operationId: 'rowSetAssignmentCheckpoint',
          params: validation.json(row),
          body: validation.json(checkpointInputSchema),
          response: checkpointResponse,
        },
      },
      request => {
        const p = row.parse(request.params);
        return service.setCheckpoint(p.workspaceId, user(request), p.tableId, p.rowId, request.body);
      },
    );
    const evidence = `${base}/assignment-evidence`;
    const response = { 200: validation.json(assignmentEvidenceSchema), ...errors };
    const requirement = row.extend({ requirementId: z.uuid() });
    routes.get(
      evidence,
      { schema: { operationId: 'rowAssignmentEvidence', params: validation.json(row), response } },
      request => {
        const p = row.parse(request.params);
        return service.assignmentEvidence(p.workspaceId, user(request), p.tableId, p.rowId);
      },
    );
    routes.post(
      `${evidence}/requirements`,
      {
        schema: {
          operationId: 'rowAddRequirement',
          params: validation.json(row),
          body: validation.json(requirementInputSchema),
          response,
        },
      },
      request => {
        const p = row.parse(request.params);
        return service.addRequirement(p.workspaceId, user(request), p.tableId, p.rowId, request.body);
      },
    );
    routes.post(
      `${evidence}/requirements/:requirementId/withdraw`,
      { schema: { operationId: 'rowWithdrawRequirement', params: validation.json(requirement), response } },
      request => {
        const p = requirement.parse(request.params);
        return service.withdrawRequirement(p.workspaceId, user(request), p.tableId, p.rowId, p.requirementId);
      },
    );
    routes.post(
      `${evidence}/requirements/:requirementId/attest`,
      {
        schema: {
          operationId: 'rowAttestRequirement',
          params: validation.json(requirement),
          body: validation.json(attestationInputSchema),
          response,
        },
      },
      request => {
        const p = requirement.parse(request.params);
        return service.attestRequirement(
          p.workspaceId,
          user(request),
          p.tableId,
          p.rowId,
          p.requirementId,
          request.body,
        );
      },
    );
    routes.post(
      `${evidence}/reconciliations`,
      {
        schema: {
          operationId: 'rowReconcileOperation',
          params: validation.json(row),
          body: validation.json(reconciliationInputSchema),
          response,
        },
      },
      request => {
        const p = row.parse(request.params);
        return service.reconcileOperation(p.workspaceId, user(request), p.tableId, p.rowId, request.body);
      },
    );

    routes.get(
      `${base}/thread`,
      { logLevel: 'silent', schema: { operationId: 'rowThread', params: validation.json(row), response: thread } },
      request => {
        const p = row.parse(request.params);
        return service.thread(p.workspaceId, user(request), p.tableId, p.rowId);
      },
    );
    routes.get(
      `${base}/mentionable`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'rowMentionable',
          params: validation.json(row),
          response: { 200: validation.json(mentionableSchema), ...errors },
        },
      },
      request => {
        const p = row.parse(request.params);
        return service.mentionable(p.workspaceId, user(request), p.tableId, p.rowId);
      },
    );
    routes.post(
      `${base}/thread/comments`,
      {
        schema: {
          operationId: 'rowThreadComment',
          params: validation.json(row),
          body: validation.json(commentInputSchema),
          response: thread,
        },
      },
      request => {
        const p = row.parse(request.params);
        return service.comment(p.workspaceId, user(request), p.tableId, p.rowId, request.body);
      },
    );
    routes.patch(
      `${base}/thread/comments/:itemId`,
      {
        schema: {
          operationId: 'rowThreadCommentEdit',
          params: validation.json(comment),
          body: validation.json(commentInputSchema),
          response: thread,
        },
      },
      request => {
        const p = comment.parse(request.params);
        return service.editComment(p.workspaceId, user(request), p.tableId, p.rowId, p.itemId, request.body);
      },
    );
    routes.delete(
      `${base}/thread/comments/:itemId`,
      { schema: { operationId: 'rowThreadCommentDelete', params: validation.json(comment), response: thread } },
      request => {
        const p = comment.parse(request.params);
        return service.deleteComment(p.workspaceId, user(request), p.tableId, p.rowId, p.itemId);
      },
    );
    routes.post(
      '/workspaces/:workspaceId/tables/:tableId/attachments',
      {
        logLevel: 'silent',
        bodyLimit: attachmentLimit,
        schema: {
          operationId: 'rowAttachmentUpload',
          params: validation.json(tableParam),
          querystring: validation.json(uploadQuery),
          response: { 200: validation.json(rowAttachmentSchema), 413: errors[400], ...errors },
        },
      },
      request => {
        const p = tableParam.parse(request.params);
        const q = uploadQuery.parse(request.query);
        if (!Buffer.isBuffer(request.body)) throw new AttachmentError('attachment-size');
        return rowFiles().upload(p.workspaceId, user(request), p.tableId, {
          filename: q.name,
          mediaType: q.mediaType,
          content: request.body,
        });
      },
    );
    routes.put(
      `${base}/attachments`,
      {
        schema: {
          operationId: 'rowAttachmentsSet',
          params: validation.json(row),
          body: validation.json(rowAttachmentsInputSchema),
          response: { 200: validation.json(rowAttachmentsSchema), ...errors },
        },
      },
      request => {
        const p = row.parse(request.params);
        return service.setAttachments(p.workspaceId, user(request), p.tableId, p.rowId, request.body);
      },
    );
    routes.get(
      `${base}/attachments/:attachmentId/content`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'rowAttachmentDownload',
          params: validation.json(attachmentParam),
          response: { 200: { type: 'string', format: 'binary' }, ...errors },
        },
      },
      async (request, reply) => {
        const p = attachmentParam.parse(request.params);
        const result = await rowFiles().download(p.workspaceId, user(request), p.tableId, p.rowId, p.attachmentId);
        const filename = encodeURIComponent(result.filename).replaceAll("'", '%27');
        return reply
          .header('X-Content-Type-Options', 'nosniff')
          .header('Cache-Control', 'private, max-age=3600')
          .header('Content-Disposition', `attachment; filename="attachment"; filename*=UTF-8''${filename}`)
          .type('application/octet-stream')
          .send(Buffer.from(result.bytes));
      },
    );
    routes.post(
      `${base}/run-now`,
      { schema: { operationId: 'rowRunNow', params: validation.json(row), response: thread } },
      request => {
        const p = row.parse(request.params);
        return service.runNow(p.workspaceId, user(request), p.tableId, p.rowId);
      },
    );
    routes.post(
      `${base}/done`,
      { schema: { operationId: 'rowMarkDone', params: validation.json(row), response: thread } },
      request => {
        const p = row.parse(request.params);
        return service.completeTask(p.workspaceId, user(request), p.tableId, p.rowId);
      },
    );
    routes.delete(
      `${base}/done`,
      { schema: { operationId: 'rowReopen', params: validation.json(row), response: thread } },
      request => {
        const p = row.parse(request.params);
        return service.reopenTask(p.workspaceId, user(request), p.tableId, p.rowId);
      },
    );
    routes.delete(
      `${base}/wake`,
      { schema: { operationId: 'rowClearWake', params: validation.json(row), response: thread } },
      request => {
        const p = row.parse(request.params);
        return service.clearWake(p.workspaceId, user(request), p.tableId, p.rowId);
      },
    );
    const sharingResponse = { 200: validation.json(taskSharingSchema), ...errors };
    routes.get(
      `${base}/sharing`,
      {
        logLevel: 'silent',
        schema: { operationId: 'taskSharingGet', params: validation.json(row), response: sharingResponse },
      },
      request => {
        const p = row.parse(request.params);
        return service.sharing(p.workspaceId, user(request), p.tableId, p.rowId);
      },
    );
    routes.put(
      `${base}/sharing`,
      {
        schema: {
          operationId: 'taskSharingSet',
          params: validation.json(row),
          body: validation.json(taskSharingInputSchema),
          response: sharingResponse,
        },
      },
      request => {
        const p = row.parse(request.params);
        return service.setSharing(p.workspaceId, user(request), p.tableId, p.rowId, request.body);
      },
    );
    routes.post(
      `${base}/sharing/grant`,
      {
        schema: {
          operationId: 'taskSharingGrant',
          params: validation.json(row),
          body: validation.json(taskGrantMemberInputSchema),
          response: sharingResponse,
        },
      },
      request => {
        const p = row.parse(request.params);
        return service.grantAccess(p.workspaceId, user(request), p.tableId, p.rowId, request.body);
      },
    );
    const watchResponse = { 200: validation.json(taskWatchSchema), ...errors };
    routes.put(
      `${base}/watch`,
      { schema: { operationId: 'taskWatch', params: validation.json(row), response: watchResponse } },
      request => {
        const p = row.parse(request.params);
        return service.setWatching(p.workspaceId, user(request), p.tableId, p.rowId, true);
      },
    );
    routes.delete(
      `${base}/watch`,
      { schema: { operationId: 'taskUnwatch', params: validation.json(row), response: watchResponse } },
      request => {
        const p = row.parse(request.params);
        return service.setWatching(p.workspaceId, user(request), p.tableId, p.rowId, false);
      },
    );
    routes.get(
      '/workspaces/:workspaceId/tasks-table',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'workspaceTasksTable',
          params: validation.json(workspace),
          response: { 200: validation.json(tasksTableSchema), ...errors },
        },
      },
      request => {
        const p = workspace.parse(request.params);
        return service.tasksTable(p.workspaceId, user(request));
      },
    );
    routes.get(
      '/workspaces/:workspaceId/tasks/activity',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'workspaceTaskActivity',
          params: validation.json(workspace),
          response: { 200: validation.json(taskActivitySchema), ...errors },
        },
      },
      request => {
        const p = workspace.parse(request.params);
        return service.taskActivity(p.workspaceId, user(request));
      },
    );
    const reminders = { 200: validation.json(remindersSchema), ...errors };
    routes.get(
      `${base}/reminders`,
      { schema: { operationId: 'taskReminders', params: validation.json(row), response: reminders } },
      async request => {
        const p = row.parse(request.params);
        return service.reminders(p.workspaceId, user(request), p.tableId, p.rowId);
      },
    );
    routes.post(
      `${base}/reminders`,
      {
        schema: {
          operationId: 'taskReminderCreate',
          params: validation.json(row),
          body: validation.json(reminderInputSchema),
          response: reminders,
        },
      },
      async request => {
        const p = row.parse(request.params);
        return service.createReminder(p.workspaceId, user(request), p.tableId, p.rowId, request.body);
      },
    );
    routes.delete(
      `${base}/reminders/:reminderId`,
      { schema: { operationId: 'taskReminderCancel', params: validation.json(reminder), response: reminders } },
      async request => {
        const p = reminder.parse(request.params);
        return service.cancelReminder(p.workspaceId, user(request), p.tableId, p.rowId, p.reminderId);
      },
    );
    routes.get(
      `${base}/clarifications`,
      {
        logLevel: 'silent',
        schema: {
          operationId: 'taskClarificationsList',
          params: validation.json(row),
          response: {
            200: validation.json(
              z.object({
                items: z.array(taskClarificationViewSchema),
              }),
            ),
            ...errors,
          },
        },
      },
      async request => {
        const p = row.parse(request.params);
        const actor = await dependencies.runtime.transaction(p.workspaceId, commonCompatibility, tx =>
          lockAndResolveHuman(tx, user(request)),
        );
        const items = await clarifications.listOpen(p.workspaceId, actor, p.tableId, p.rowId);
        return { items };
      },
    );
    routes.post(
      `${base}/clarifications/:clarificationId/answer`,
      {
        schema: {
          operationId: 'taskClarificationAnswer',
          params: validation.json(clarificationParam),
          body: validation.json(taskClarificationAnswerInputSchema),
          response: { 200: validation.json(z.object({ item: taskClarificationViewSchema })), ...errors },
        },
      },
      async request => {
        const p = clarificationParam.parse(request.params);
        const body = taskClarificationAnswerInputSchema.parse(request.body);
        const actor = await dependencies.runtime.transaction(p.workspaceId, commonCompatibility, tx =>
          lockAndResolveHuman(tx, user(request)),
        );
        const item = await clarifications.answer(
          p.workspaceId,
          actor,
          p.clarificationId,
          { answers: body.answers },
          'web',
          { tableId: p.tableId, rowId: p.rowId },
        );
        return { item };
      },
    );
    routes.get(
      '/workspaces/:workspaceId/tasks/keys',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'workspaceTaskKeys',
          params: validation.json(workspace),
          response: { 200: validation.json(taskKeysSchema), ...errors },
        },
      },
      async request => {
        const p = workspace.parse(request.params);
        return service.taskKeys(p.workspaceId, user(request));
      },
    );
    routes.get(
      '/workspaces/:workspaceId/tasks/:key',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'workspaceTaskByKey',
          params: validation.json(taskKey),
          response: { 200: validation.json(taskDetailSchema), ...errors },
        },
      },
      async request => {
        const p = taskKey.parse(request.params);
        return service.taskByKey(p.workspaceId, user(request), p.key);
      },
    );
    routes.get(
      '/workspaces/:workspaceId/inbox',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'workspaceInbox',
          params: validation.json(workspace),
          querystring: validation.json(inboxQuery),
          response: { 200: validation.json(workspaceInboxSchema), ...errors },
        },
      },
      async request => {
        const p = workspace.parse(request.params);
        return visibleInbox(p.workspaceId, user(request), 'messages' in inboxQuery.parse(request.query));
      },
    );
    routes.post(
      '/workspaces/:workspaceId/inbox/:itemId/snooze',
      {
        schema: {
          operationId: 'workspaceInboxSnooze',
          params: validation.json(inboxItem),
          body: validation.json(snoozeInput),
          response: {
            200: validation.json(z.object({ ok: z.literal(true) })),
            ...errors,
            400: errors[400],
            503: errors[503],
          },
        },
      },
      async (request, reply) => {
        const p = inboxItem.parse(request.params);
        const currentUser = user(request);
        const inbox = await visibleInbox(p.workspaceId, currentUser, true);
        if (!inbox.items.some(item => item.id === p.itemId)) throw new AccessDenied();
        const result = await service.snooze(
          p.workspaceId,
          currentUser,
          p.itemId,
          snoozeInput.parse(request.body).until,
        );
        if (result === 'invalid-time') return reply.code(400).send({ error: 'invalid-snooze-time' });
        if (result === 'unavailable') return reply.code(503).send({ error: 'workspace-unavailable' });
        return { ok: true as const };
      },
    );
    routes.post(
      '/workspaces/:workspaceId/inbox/:itemId/done',
      {
        schema: {
          operationId: 'workspaceInboxDone',
          params: validation.json(inboxItem),
          response: { 200: validation.json(z.object({ ok: z.literal(true) })), ...errors },
        },
      },
      async request => {
        const p = inboxItem.parse(request.params);
        const currentUser = user(request);
        try {
          await service.markDone(p.workspaceId, currentUser, p.itemId);
        } catch (error) {
          if (!(error instanceof AccessDenied) || !dependencies.workflows) throw error;
          const dismissed = await dependencies.workflows.dismissInboxItem(p.workspaceId, currentUser, p.itemId);
          if (!dismissed) throw error;
        }
        return { ok: true as const };
      },
    );
    const slack = { 200: validation.json(inboxSlackSchema), ...errors };
    routes.get(
      '/workspaces/:workspaceId/inbox/slack',
      { schema: { operationId: 'inboxSlack', params: validation.json(workspace), response: slack } },
      request => {
        const p = workspace.parse(request.params);
        return service.slackPreferences(p.workspaceId, user(request));
      },
    );
    routes.put(
      '/workspaces/:workspaceId/inbox/slack',
      {
        schema: {
          operationId: 'inboxSlackUpdate',
          params: validation.json(workspace),
          body: validation.json(inboxSlackInputSchema),
          response: slack,
        },
      },
      request => {
        const p = workspace.parse(request.params);
        return service.setSlackPreferences(p.workspaceId, user(request), request.body);
      },
    );
    const pushResponseSchema = inboxPushSchema.extend({
      configured: z.boolean(),
      vapidPublicKey: z.string().nullable(),
    });
    const push = { 200: validation.json(pushResponseSchema), ...errors };
    const withPushConfig = async (load: Promise<z.infer<typeof inboxPushSchema>>) => {
      const vapidPublicKey = webPushPublicKeyFromEnvironment();
      return { ...(await load), configured: vapidPublicKey !== null, vapidPublicKey };
    };
    routes.get(
      '/workspaces/:workspaceId/inbox/push',
      { schema: { operationId: 'inboxPush', params: validation.json(workspace), response: push } },
      request => {
        const p = workspace.parse(request.params);
        return withPushConfig(service.pushPreferences(p.workspaceId, user(request)));
      },
    );
    routes.put(
      '/workspaces/:workspaceId/inbox/push',
      {
        schema: {
          operationId: 'inboxPushUpdate',
          params: validation.json(workspace),
          body: validation.json(inboxPushInputSchema),
          response: push,
        },
      },
      request => {
        const p = workspace.parse(request.params);
        return withPushConfig(service.setPushPreferences(p.workspaceId, user(request), request.body));
      },
    );
    routes.post(
      '/workspaces/:workspaceId/inbox/push/subscriptions',
      {
        schema: {
          operationId: 'inboxPushSubscribe',
          params: validation.json(workspace),
          body: validation.json(webPushSubscriptionInputSchema),
          response: push,
        },
      },
      request => {
        const p = workspace.parse(request.params);
        return withPushConfig(service.upsertPushSubscription(p.workspaceId, user(request), request.body));
      },
    );
    routes.delete(
      '/workspaces/:workspaceId/inbox/push/subscriptions',
      {
        schema: {
          operationId: 'inboxPushUnsubscribe',
          params: validation.json(workspace),
          body: validation.json(webPushUnsubscribeInputSchema),
          response: push,
        },
      },
      request => {
        const p = workspace.parse(request.params);
        return withPushConfig(service.deletePushSubscription(p.workspaceId, user(request), request.body));
      },
    );
    const limits = { 200: validation.json(assignmentLimitsSchema), ...errors };
    routes.get(
      '/workspaces/:workspaceId/assignment-limits',
      { schema: { operationId: 'assignmentLimits', params: validation.json(workspace), response: limits } },
      request => {
        const p = workspace.parse(request.params);
        return service.limits(p.workspaceId, user(request));
      },
    );
    routes.put(
      '/workspaces/:workspaceId/assignment-limits',
      {
        schema: {
          operationId: 'assignmentLimitsUpdate',
          params: validation.json(workspace),
          body: validation.json(assignmentLimitsInputSchema),
          response: limits,
        },
      },
      request => {
        const p = workspace.parse(request.params);
        return service.setLimits(p.workspaceId, user(request), request.body);
      },
    );
  });
}
