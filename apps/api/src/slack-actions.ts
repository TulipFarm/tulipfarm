import type { FastifyError, FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AccessDenied, lockAuthorization, resolveHuman } from '@tulipfarm/access';
import {
  openSlackModal,
  slackActionViewSchema,
  slackConfigurationSchema,
  slackDecisionSchema,
  slackFormAnswers,
  slackFormCallbackId,
  slackModalView,
  slackPickedText,
} from '@tulipfarm/slack';
import { log } from '@tulipfarm/observability';
import { createSlackActions, createSlackActionDecision } from '@tulipfarm/agents/slack-actions';
import { slackActionSettings } from '@tulipfarm/agents/slack-environment';
import { createSlackChannelAgents } from '@tulipfarm/agents/slack-channels';
import {
  createSlackDefault,
  slackReplyRetryAction,
  slackRowDraftApprove,
  slackRowDraftDismiss,
  slackRowDraftValueSchema,
} from '@tulipfarm/agents/slack-default';
import { qualified, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { createFollowUps } from '@tulipfarm/agents/follow-ups';
import { slackFollowUpCancelAction, slackFollowUpCancelValueSchema } from '@tulipfarm/agents/follow-up-contracts';
import { createTaskClarifications } from '@tulipfarm/agents/task-clarifications';
import type { TaskClarificationView } from '@tulipfarm/agents/task-clarification-contracts';
import { authConfig, type registerAuth } from './auth.ts';
import { SlackSignatureError, verifySlackRequest } from './slack-request.ts';
import { requestSession } from './request-session.ts';
import { sourceCheckUnavailable } from './security.ts';

async function respondEphemeral(responseUrl: string | undefined, text: string) {
  await respond(responseUrl, { response_type: 'ephemeral', replace_original: false, text });
}

async function respond(responseUrl: string | undefined, body: Record<string, unknown>) {
  if (!responseUrl || new URL(responseUrl).origin !== 'https://hooks.slack.com') return;
  try {
    await fetch(responseUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {}
}

const rowDraftReplies = {
  created: 'Row added.',
  updated: 'Row updated.',
  deleted: 'Row deleted.',
  commented: 'Comment posted.',
  dismissed: 'Draft dismissed. No row was changed.',
  stale: 'The table or row changed after this draft. Nothing was changed. Ask again for a fresh draft.',
  'not-shared':
    'This task is private and that person can’t open it. Its owner must share it with them first. Nothing was changed.',
  decided: 'This row change was already decided. Nothing else was changed.',
} as const;

function registerDestinationsRoute(
  routes: FastifyInstance,
  auth: ReturnType<typeof registerAuth>['auth'],
  handlers: {
    get: (workspaceId: string, userId: string) => unknown;
    put: (
      workspaceId: string,
      userId: string,
      body: unknown,
      reply: { code: (status: number) => { send: (body: unknown) => unknown } },
    ) => unknown;
  },
) {
  for (const method of ['GET', 'PUT'] as const)
    routes.route({
      method,
      url: '/workspaces/:workspaceId/slack/destinations',
      schema: { hide: true },
      handler: async (request, reply) => {
        if (method === 'PUT' && request.headers.origin !== authConfig().webOrigin)
          return reply.code(403).send({ error: 'untrusted-origin' });
        const session = await requestSession(request, auth);
        if (!session) return reply.code(401).send({ error: 'sign-in-required' });
        const parsed = z.object({ workspaceId: z.uuid() }).safeParse(request.params);
        if (!parsed.success) return reply.code(400).send({ error: 'invalid-request' });
        return method === 'GET'
          ? handlers.get(parsed.data.workspaceId, session.user.id)
          : handlers.put(parsed.data.workspaceId, session.user.id, request.body, reply);
      },
    });
}

export function registerSlackActions(
  app: FastifyInstance,
  options: {
    auth: ReturnType<typeof registerAuth>['auth'];
    pool: Pick<ReturnType<typeof registerAuth>['pool'], 'query'>;
    runtime: Parameters<typeof createSlackActions>[0]['runtime'];
    resolveConfirmationCredential: (workspaceId: string) => Promise<string>;
    wakeTaskAction?: (workspaceId: string, actionId: string) => Promise<void>;
  },
) {
  const settings = slackActionSettings();
  if (!settings) {
    app.register(async routes => {
      routes.addHook('onRequest', async (_request, reply) => {
        reply.header('Cache-Control', 'no-store');
      });
      registerDestinationsRoute(routes, options.auth, {
        get: () => ({ destinations: [] }),
        put: (_workspaceId, _userId, _body, reply) => reply.code(503).send({ error: 'slack-action-unavailable' }),
      });
    });
    return;
  }
  const config = slackConfigurationSchema.parse(JSON.parse(process.env.SLACK_CONFIGURATION ?? ''));
  const channels = createSlackChannelAgents({ ...settings, runtime: options.runtime, model: null });
  const followUps = createFollowUps(options.runtime);
  const taskClarifications = createTaskClarifications({ runtime: options.runtime });
  const slackTaskClarificationCallbackId = 'tf_task_clarification_submit';
  const resolveSlackActorAndToken = async (workspaceId: string, slackUserId: string) =>
    options.runtime.transaction(workspaceId, commonCompatibility, async tx => {
      const installation = (
        await tx.client.query(
          `SELECT id, generation, bot_credential FROM ${qualified(tx.schema, 'tf_slack_installations')}
           WHERE app_id = $1 AND state = 'active' AND bot_credential IS NOT NULL LIMIT 1`,
          [config.appId],
        )
      ).rows[0] as { id: string; generation: number; bot_credential: unknown } | undefined;
      if (!installation) return null;
      const member = (
        await tx.client.query(
          `SELECT m.id AS membership_id, m.user_id
           FROM ${qualified(tx.schema, 'tf_slack_identities')} s
           JOIN ${qualified(tx.schema, 'tf_memberships')} m ON m.id = s.membership_id AND m.removed_at IS NULL
           WHERE s.installation_id = $1 AND s.generation = $2 AND s.slack_user_id = $3 AND s.state <> 'revoked'
           LIMIT 1`,
          [installation.id, installation.generation, slackUserId],
        )
      ).rows[0] as { membership_id: string; user_id: string } | undefined;
      if (!member) return null;
      const token = settings.cipher.decrypt(
        { workspaceId, installationId: installation.id, generation: installation.generation, kind: 'bot' },
        installation.bot_credential,
      );
      return {
        token,
        actor: { kind: 'human' as const, membershipId: member.membership_id, userId: member.user_id },
      };
    });
  const buildTaskClarificationModal = (clarification: TaskClarificationView, metadata: string) => {
    const githubOptions = clarification.githubAccounts ?? [];
    const blockedByMissingGitHub = clarification.fields.some(
      field => field.kind === 'github_account' && field.required && githubOptions.length === 0,
    );
    return {
      type: 'modal' as const,
      callback_id: slackTaskClarificationCallbackId,
      private_metadata: metadata,
      title: { type: 'plain_text' as const, text: clarification.title.slice(0, 24) || 'Task details' },
      ...(blockedByMissingGitHub ? {} : { submit: { type: 'plain_text' as const, text: 'Submit' } }),
      close: { type: 'plain_text' as const, text: 'Cancel' },
      blocks: [
        ...(clarification.summary
          ? [
              {
                type: 'section' as const,
                text: { type: 'mrkdwn' as const, text: clarification.summary.slice(0, 2900) },
              },
            ]
          : []),
        ...clarification.fields.map(field => {
          if (field.kind === 'github_account') {
            if (githubOptions.length === 0) {
              return {
                type: 'section' as const,
                text: {
                  type: 'mrkdwn' as const,
                  text: `*${field.label}*\nNo GitHub accounts are available to you yet. Connect a personal GitHub account or ask an admin to share a team GitHub connection in TulipFarm Settings -> Integrations, then reopen this form.`,
                },
              };
            }
            return {
              type: 'input' as const,
              block_id: `field_${field.id}`,
              optional: !field.required,
              label: { type: 'plain_text' as const, text: field.label.slice(0, 2000) },
              element: {
                type: 'static_select' as const,
                action_id: field.id,
                placeholder: { type: 'plain_text' as const, text: 'Choose a GitHub account' },
                options: githubOptions.slice(0, 100).map(opt => ({
                  text: { type: 'plain_text' as const, text: opt.label.slice(0, 75) },
                  value: opt.value,
                })),
              },
            };
          }
          if (field.kind === 'select' && field.options?.length) {
            return {
              type: 'input' as const,
              block_id: `field_${field.id}`,
              optional: !field.required,
              label: { type: 'plain_text' as const, text: field.label.slice(0, 2000) },
              element: {
                type: 'static_select' as const,
                action_id: field.id,
                placeholder: {
                  type: 'plain_text' as const,
                  text: 'Select an option',
                },
                options: field.options.slice(0, 100).map((opt, index) => ({
                  text: { type: 'plain_text' as const, text: opt.label.slice(0, 75) },
                  value: String(index),
                })),
              },
            };
          }
          const placeholder =
            'placeholder' in field && typeof field.placeholder === 'string'
              ? field.placeholder.slice(0, 150)
              : undefined;
          return {
            type: 'input' as const,
            block_id: `field_${field.id}`,
            optional: !field.required,
            label: { type: 'plain_text' as const, text: field.label.slice(0, 2000) },
            element: {
              type: 'plain_text_input' as const,
              action_id: field.id,
              ...(placeholder ? { placeholder: { type: 'plain_text' as const, text: placeholder } } : {}),
            },
          };
        }),
      ],
    };
  };
  const defaults = createSlackDefault({
    ...settings,
    runtime: options.runtime,
    model: null,
    channels,
    reply: () => async () => {
      throw new Error('approval-does-not-infer');
    },
  });
  const serviceOptions = {
    ...settings,
    ...options,
    audienceSources: async (
      tx: Parameters<typeof channels.delivery.sources>[0],
      workspaceId: string,
      actor: Parameters<typeof channels.delivery.sources>[2],
      runId: string,
    ) => {
      const isDefault = (
        await tx.client.query(`SELECT 1 FROM ${qualified(tx.schema, 'tf_slack_default_turns')} WHERE event_id=$1`, [
          runId,
        ])
      ).rowCount;
      if (isDefault) await defaults.actionSources(tx, workspaceId, actor, runId);
      else await channels.delivery.sources(tx, workspaceId, actor, runId, new Set(), true);
    },
  };
  const service = createSlackActions(serviceOptions),
    decide = createSlackActionDecision(serviceOptions);
  app.register(async routes => {
    routes.addHook('onRequest', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
    });
    routes.setErrorHandler<FastifyError>((error, _request, reply) => {
      if (error.statusCode === 413 || error.statusCode === 415)
        return reply.code(error.statusCode).send({ error: 'invalid-request' });
      if (sourceCheckUnavailable(error, reply, 'slack-action-unavailable')) return;
      if (error instanceof AccessDenied) return reply.code(404).send({ error: 'slack-action-unavailable' });
      if (error instanceof SlackSignatureError) return reply.code(401).send({ error: 'slack-signature-invalid' });
      if (error instanceof z.ZodError || error instanceof SyntaxError)
        return reply.code(400).send({ error: 'invalid-request' });
      if (error instanceof Error && ['slack-decision-conflict', 'slack-action-stale'].includes(error.message))
        return reply.code(409).send({ error: 'slack-action-changed' });
      return reply.code(503).send({ error: 'slack-action-unavailable' });
    });
    routes.get('/workspaces/:workspaceId/slack/tasks/:taskId/actions', async (request, reply) => {
      const session = await requestSession(request, options.auth);
      if (!session) return reply.code(401).send({ error: 'sign-in-required' });
      const p = z.object({ workspaceId: z.uuid(), taskId: z.uuid() }).parse(request.params);
      return service.taskActions(p.workspaceId, session.user.id, p.taskId);
    });
    routes.get('/workspaces/:workspaceId/slack/destinations/:destinationId', async (request, reply) => {
      const session = await requestSession(request, options.auth);
      if (!session) return reply.code(401).send({ error: 'sign-in-required' });
      const p = z.object({ workspaceId: z.uuid(), destinationId: z.uuid() }).parse(request.params);
      return service.destination(p.workspaceId, session.user.id, p.destinationId);
    });
    registerDestinationsRoute(routes, options.auth, {
      get: (workspaceId, userId) => service.destinations(workspaceId, userId),
      put: (workspaceId, userId, body) => service.configureDestination(workspaceId, userId, body),
    });
    for (const method of ['GET', 'PUT'] as const)
      routes.route({
        method,
        url: '/workspaces/:workspaceId/slack/chats/:conversationId/sender',
        handler: async (request, reply) => {
          if (method === 'PUT' && request.headers.origin !== authConfig().webOrigin)
            return reply.code(403).send({ error: 'untrusted-origin' });
          const session = await requestSession(request, options.auth);
          if (!session) return reply.code(401).send({ error: 'sign-in-required' });
          const p = z.object({ workspaceId: z.uuid(), conversationId: z.uuid() }).parse(request.params);
          try {
            return method === 'GET'
              ? await service.chatSender(p.workspaceId, session.user.id, p.conversationId)
              : await service.selectChatSender(p.workspaceId, session.user.id, p.conversationId, request.body);
          } catch (error) {
            if (error instanceof Error && error.message === 'slack-sender-conflict')
              return reply.code(409).send({ error: 'slack-sender-changed' });
            if (error instanceof Error && error.message === 'slack-sender-unavailable')
              return reply.code(409).send({ error: 'slack-app-unavailable' });
            throw error;
          }
        },
      });
    for (const method of ['GET', 'PUT'] as const)
      routes.route({
        method,
        url: '/workspaces/:workspaceId/slack/actions/:actionId',
        handler: async (request, reply) => {
          if (method === 'PUT' && request.headers.origin !== authConfig().webOrigin)
            return reply.code(403).send({ error: 'untrusted-origin' });
          const session = await requestSession(request, options.auth);
          if (!session) return reply.code(401).send({ error: 'sign-in-required' });
          const params = z.object({ workspaceId: z.uuid(), actionId: z.uuid() }).parse(request.params);
          const result = slackActionViewSchema.parse(
            method === 'GET'
              ? await service.read(params.workspaceId, session.user.id, params.actionId)
              : await decide(
                  params.workspaceId,
                  session.user.id,
                  params.actionId,
                  slackDecisionSchema.parse(request.body),
                ),
          );
          if (method === 'PUT') await options.wakeTaskAction?.(params.workspaceId, params.actionId);
          return result;
        },
      });
    const clicker = (team: string, user: string) => ({ appId: config.appId, teamId: team, slackUserId: user });
    const workspaceFor = async (team: string) =>
      z
        .object({ workspace_id: z.uuid() })
        .optional()
        .parse(
          (
            await options.pool.query(
              `SELECT workspace_id FROM app.slack_workspace_links WHERE app_id=$1 AND team_id=$2 AND state='active'`,
              [config.appId, team],
            )
          ).rows[0],
        )?.workspace_id;
    const followUp = async (
      team: string,
      user: string,
      reply: { channel: string; messageTs: string },
      text: string,
    ): Promise<string | undefined> => {
      const workspaceId = await workspaceFor(team);
      if (!workspaceId) return 'This Slack workspace is no longer connected to TulipFarm.';
      try {
        const outcome = await defaults.followUp(workspaceId, reply, clicker(team, user), text.slice(0, 4000));
        return outcome === 'busy' ? 'Wait for the current reply to finish, then try again.' : undefined;
      } catch (error) {
        if (!(error instanceof AccessDenied)) throw error;
        return 'Only the person who asked can answer this reply.';
      }
    };
    const pickedSchema = z.looseObject({
      action_id: z.string().max(255),
      block_id: z.string().max(255).optional(),
    });
    const blocksSchema = z
      .array(
        z.looseObject({
          type: z.string().optional(),
          block_id: z.string().optional(),
          label: z.object({ text: z.string().optional() }).optional(),
        }),
      )
      .max(100);
    const stateSchema = z.object({ values: z.record(z.string(), z.record(z.string(), z.looseObject({}))) });
    const interactionSchema = z.discriminatedUnion('type', [
      z.object({
        type: z.literal('block_actions'),
        api_app_id: z.literal(config.appId),
        team: z.object({ id: z.string() }),
        user: z.object({ id: z.string() }),
        trigger_id: z.string().max(255).optional(),
        response_url: z.url().optional(),
        container: z.object({ message_ts: z.string(), channel_id: z.string() }),
        message: z.object({ blocks: blocksSchema.optional() }).optional(),
        state: stateSchema.optional(),
        actions: z.array(pickedSchema).length(1),
      }),
      z.object({
        type: z.literal('view_submission'),
        api_app_id: z.literal(config.appId),
        team: z.object({ id: z.string() }),
        user: z.object({ id: z.string() }),
        view: z.object({
          callback_id: z.union([z.literal(slackFormCallbackId), z.literal(slackTaskClarificationCallbackId)]),
          private_metadata: z.string().max(3000),
          title: z.object({ text: z.string() }),
          blocks: blocksSchema,
          state: stateSchema,
        }),
      }),
    ]);
    const isReplyInteraction = (value: unknown) => {
      const probe = z
        .object({
          type: z.string(),
          actions: z.array(z.object({ action_id: z.string() })).optional(),
          view: z.object({ callback_id: z.string().optional() }).optional(),
        })
        .safeParse(value);
      if (!probe.success) return false;
      if (probe.data.type === 'view_submission')
        return (
          probe.data.view?.callback_id === slackFormCallbackId ||
          probe.data.view?.callback_id === slackTaskClarificationCallbackId
        );
      return probe.data.type === 'block_actions' && Boolean(probe.data.actions?.[0]?.action_id.startsWith('tf_'));
    };
    const replyInteraction = async (value: unknown): Promise<Record<string, unknown> | undefined> => {
      const payload = interactionSchema.parse(value);
      if (payload.type === 'view_submission') {
        if (payload.view.callback_id === slackTaskClarificationCallbackId) {
          const meta = z
            .strictObject({
              workspaceId: z.uuid(),
              clarificationId: z.uuid(),
              tableId: z.uuid(),
              rowId: z.uuid(),
            })
            .parse(JSON.parse(payload.view.private_metadata));
          const resolved = await resolveSlackActorAndToken(meta.workspaceId, payload.user.id);
          if (!resolved) {
            const firstBlock = payload.view.blocks.find(b => b.type === 'input' && b.block_id)?.block_id;
            return firstBlock
              ? {
                  response_action: 'errors',
                  errors: { [firstBlock]: 'Your Slack account is not linked to TulipFarm.' },
                }
              : undefined;
          }
          const currentClarification = await taskClarifications
            .readById(meta.workspaceId, resolved.actor, meta.clarificationId)
            .catch(() => null);
          const selectFieldById = new Map<string, Array<{ value: string; label: string }>>();
          for (const field of currentClarification?.fields ?? []) {
            if (field.kind === 'select' && field.options?.length) {
              selectFieldById.set(field.id, field.options);
            }
          }
          const answers: Record<string, string> = {};
          for (const inputs of Object.values(payload.view.state.values)) {
            for (const [actionId, entry] of Object.entries(inputs)) {
              const raw =
                typeof entry.value === 'string'
                  ? entry.value
                  : entry.selected_option &&
                      typeof entry.selected_option === 'object' &&
                      'value' in entry.selected_option &&
                      typeof entry.selected_option.value === 'string'
                    ? entry.selected_option.value
                    : '';
              const trimmed = raw.trim();
              if (!trimmed) continue;
              const selectOptions = selectFieldById.get(actionId);
              if (selectOptions && /^\d+$/.test(trimmed)) {
                const mapped = selectOptions[Number(trimmed)]?.value;
                if (mapped) answers[actionId] = mapped;
                continue;
              }
              answers[actionId] = trimmed;
            }
          }
          try {
            await taskClarifications.answer(
              meta.workspaceId,
              resolved.actor,
              meta.clarificationId,
              { answers },
              'slack',
              { tableId: meta.tableId, rowId: meta.rowId },
            );
            return undefined;
          } catch (error) {
            const firstBlock = payload.view.blocks.find(b => b.type === 'input' && b.block_id)?.block_id;
            const message = error instanceof Error ? error.message : 'Could not submit answers.';
            return firstBlock ? { response_action: 'errors', errors: { [firstBlock]: message } } : undefined;
          }
        }
        const origin = z
          .strictObject({ channel: z.string(), messageTs: z.string() })
          .parse(JSON.parse(payload.view.private_metadata));
        const answers = slackFormAnswers(payload.view.state.values, payload.view.blocks);
        const text = await followUp(
          payload.team.id,
          payload.user.id,
          origin,
          `Form "${payload.view.title.text}":\n${answers}`,
        );
        const field = payload.view.blocks.find(block => block.type === 'input' && block.block_id)?.block_id;
        return !text || !field ? undefined : { response_action: 'errors', errors: { [field]: text } };
      }
      const action = payload.actions[0];
      if (!action) throw new SyntaxError();
      const reply = { channel: payload.container.channel_id, messageTs: payload.container.message_ts };
      const [kind, modalId] = action.action_id.split(':');
      let text: string | undefined;
      if (kind === 'tf_feedback') {
        log('info', 'activity', 'call_completed', {
          operation: 'slack.reply.feedback',
          outcome: action.value === 'positive' ? 'positive' : 'negative',
        });
      } else if (kind === 'tf_followup' && typeof action.value === 'string')
        text = await followUp(payload.team.id, payload.user.id, reply, action.value);
      else if (kind === 'tf_choice') {
        const picked = slackPickedText(action);
        if (picked) text = await followUp(payload.team.id, payload.user.id, reply, picked);
      } else if (kind === 'tf_submit') {
        const answers = slackFormAnswers(payload.state?.values ?? {}, payload.message?.blocks ?? []);
        text = answers
          ? await followUp(payload.team.id, payload.user.id, reply, `Form answers:\n${answers}`)
          : 'Fill in the form first.';
      } else if (kind === 'tf_task_clarify' && modalId && payload.trigger_id) {
        const workspaceId = await workspaceFor(payload.team.id);
        const resolved = workspaceId ? await resolveSlackActorAndToken(workspaceId, payload.user.id) : null;
        if (workspaceId && resolved) {
          const clarification = await taskClarifications
            .readById(workspaceId, resolved.actor, modalId)
            .catch(() => null);
          if (clarification && clarification.status === 'open') {
            await openSlackModal({
              token: resolved.token,
              triggerId: payload.trigger_id,
              view: buildTaskClarificationModal(
                clarification,
                JSON.stringify({
                  workspaceId,
                  clarificationId: clarification.id,
                  tableId: clarification.tableId,
                  rowId: clarification.rowId,
                }),
              ) as never,
            });
          } else {
            text = 'This clarification form has already been answered or is no longer open.';
          }
        } else {
          text = 'Link your Slack account in TulipFarm first to answer task questions in Slack.';
        }
      } else if (kind === 'tf_modal' && modalId && payload.trigger_id) {
        const workspaceId = await workspaceFor(payload.team.id);
        const found = workspaceId
          ? await defaults
              .replyModal(workspaceId, reply, clicker(payload.team.id, payload.user.id), modalId)
              .catch((error: unknown) => {
                if (error instanceof AccessDenied) return null;
                throw error;
              })
          : undefined;
        if (found)
          await openSlackModal({
            token: found.token,
            triggerId: payload.trigger_id,
            view: slackModalView(found.modal, JSON.stringify(reply)),
          });
        else
          text =
            found === null ? 'Only the person who asked can answer this reply.' : 'This form is no longer available.';
      }
      if (text) await respondEphemeral(payload.response_url, text);
      return {};
    };
    routes.register(async callbacks => {
      callbacks.addContentTypeParser(
        'application/x-www-form-urlencoded',
        { parseAs: 'buffer', bodyLimit: 131072 },
        (_request, body, done) => done(null, body),
      );
      callbacks.post(
        '/slack/actions',
        { bodyLimit: 131072, schema: { operationId: 'receiveSlackActionV1' } },
        async (request, reply) => {
          if (!Buffer.isBuffer(request.body)) return reply.code(400).send({ error: 'invalid-request' });
          verifySlackRequest({
            body: request.body,
            secret: config.signingSecret,
            timestamp:
              typeof request.headers['x-slack-request-timestamp'] === 'string'
                ? request.headers['x-slack-request-timestamp']
                : undefined,
            signature:
              typeof request.headers['x-slack-signature'] === 'string'
                ? request.headers['x-slack-signature']
                : undefined,
          });
          const form = new URLSearchParams(request.body.toString('utf8'));
          if (form.getAll('payload').length !== 1 || [...form.keys()].some(key => key !== 'payload'))
            throw new SyntaxError();
          const raw: unknown = JSON.parse(form.get('payload') ?? '');
          if (isReplyInteraction(raw)) {
            const answer = await replyInteraction(raw);
            return answer === undefined ? reply.code(200).send() : answer;
          }
          const payload = z
            .object({
              type: z.literal('block_actions'),
              api_app_id: z.literal(config.appId),
              team: z.object({ id: z.string() }),
              user: z.object({ id: z.string() }),
              response_url: z.url().optional(),
              actions: z
                .array(
                  z.object({
                    action_id: z.enum([
                      'slack_action_approve',
                      'slack_action_reject',
                      slackReplyRetryAction,
                      slackRowDraftApprove,
                      slackRowDraftDismiss,
                      slackFollowUpCancelAction,
                    ]),
                    value: z.string().max(512),
                  }),
                )
                .length(1),
            })
            .parse(raw);
          const action = payload.actions[0];
          if (!action) throw new SyntaxError();
          if (action.action_id === slackReplyRetryAction) {
            const value = z.strictObject({ workspaceId: z.uuid(), eventId: z.uuid() }).parse(JSON.parse(action.value));
            let text: string | undefined;
            try {
              const outcome = await defaults.retry(value.workspaceId, value.eventId, {
                appId: config.appId,
                teamId: payload.team.id,
                slackUserId: payload.user.id,
              });
              if (outcome === 'retrying') await respond(payload.response_url, { delete_original: true });
              else text = 'This request was already retried.';
            } catch (error) {
              if (!(error instanceof AccessDenied)) throw error;
              text = 'Only the person who asked can retry this request.';
            }
            if (text) await respondEphemeral(payload.response_url, text);
            return {};
          }
          if (action.action_id === slackFollowUpCancelAction) {
            const value = slackFollowUpCancelValueSchema.parse(JSON.parse(action.value));
            let text: string;
            try {
              const followUp = await followUps.cancelFromSlack(value.workspaceId, value.followUpId, {
                appId: config.appId,
                teamId: payload.team.id,
                slackUserId: payload.user.id,
              });
              text =
                followUp.status === 'cancelled'
                  ? 'Follow-up cancelled. It will not run.'
                  : `This follow-up can no longer be cancelled; it is ${followUp.status}.`;
            } catch (error) {
              if (!(error instanceof AccessDenied)) throw error;
              text = 'Only the person who asked for this follow-up can cancel it.';
            }
            await respondEphemeral(payload.response_url, text);
            return {};
          }
          if (action.action_id === slackRowDraftApprove || action.action_id === slackRowDraftDismiss) {
            const value = slackRowDraftValueSchema.parse(JSON.parse(action.value));
            let text: string;
            try {
              text =
                rowDraftReplies[
                  await defaults.decideRowDraft(value, action.action_id === slackRowDraftApprove ? 'save' : 'dismiss', {
                    appId: config.appId,
                    teamId: payload.team.id,
                    slackUserId: payload.user.id,
                  })
                ];
            } catch (error) {
              if (!(error instanceof AccessDenied)) throw error;
              text =
                'Nothing was changed. Only the person who asked can decide this row change, while they can still see this thread and the table.';
            }
            await respondEphemeral(payload.response_url, text);
            return {};
          }
          const value = z
            .strictObject({ workspaceId: z.uuid(), actionId: z.uuid(), digest: slackDecisionSchema.shape.digest })
            .parse(JSON.parse(action.value));
          const userId = await options.runtime.transaction(value.workspaceId, commonCompatibility, async tx => {
            await lockAuthorization(tx);
            const table = (name: string) => qualified(tx.schema, name);
            const row = z
              .object({ user_id: z.string(), membership_id: z.uuid() })
              .optional()
              .parse(
                (
                  await tx.client.query(
                    `SELECT p.user_id,p.membership_id FROM ${table('tf_slack_actions')} a JOIN ${table('tf_slack_identities')} p ON p.id=a.identity_id AND p.membership_id=a.membership_id JOIN ${table('tf_slack_installations')} i ON i.id=p.installation_id AND i.generation=p.generation WHERE a.id=$1 AND i.app_id=$2 AND i.team_id=$3 AND i.state='active' AND p.state='authorized' AND p.slack_user_id=$4`,
                    [value.actionId, config.appId, payload.team.id, payload.user.id],
                  )
                ).rows[0],
              );
            if (!row || (await resolveHuman(tx, row.user_id)).membershipId !== row.membership_id)
              throw new AccessDenied();
            return row.user_id;
          });
          await decide(value.workspaceId, userId, value.actionId, {
            digest: value.digest,
            decision: action.action_id === 'slack_action_approve' ? 'approve' : 'reject',
          });
          await options.wakeTaskAction?.(value.workspaceId, value.actionId);
          return {};
        },
      );
    });
  });
}
