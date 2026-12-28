import { setTimeout as sleep } from 'node:timers/promises';
import { escapeIdentifier } from 'pg';
import { z } from 'zod';
import type { HumanActor } from '@tulipfarm/access';
import {
  appRecipeSchema,
  appSlugSchema,
  edgeStatus,
  type AppBuildId,
  type AppFailure,
  type AppId,
  type AppKind,
  type AppSlug,
  appSlugFromTitle,
  derivedAppId as derivedId,
  type GitCommit,
  type MembershipId,
} from '@tulipfarm/apps';
import {
  appFilePathSchema,
  appRole,
  createApp,
  discardDraftChanges,
  draftState,
  readApp,
  readBuild,
  readDraft,
  readRelease,
  readSourceBundles,
  readStagedChanges,
  saveDraft,
  saveHarnessBundle,
  stageDraftChange,
  type AppDraft,
  type AppRepositories,
  type AppTransaction,
} from '@tulipfarm/apps/store';
import { listDataViews, type DataViewEntry } from '@tulipfarm/tables/data-view-store';
import { appDataToolCallSchemas, appDataToolDescriptions, createAppDataTools } from './app-data-tools.ts';
import type { AppHarnessKind, AppHarnessTurnResult } from './app-coding-harness.ts';
import { codingAgents } from './coding-run-contracts.ts';
import { activeMembers } from './members.ts';
import { withHuman } from './saved-policy.ts';
import type { AgentStorage, AgentTransaction } from './store.ts';

const readChars = 32_000;
const listedFiles = 500;
const statusFiles = 100;
const optionalAppId = z
  .uuid()
  .max(36)
  .optional()
  .describe('App ID when editing from a regular workspace chat. Leave out in an app edit chat.');

export const workspaceAppToolCallSchemas = [
  z.strictObject({ tool: z.literal('apps.list') }),
  z.strictObject({
    tool: z.literal('apps.create'),
    title: z.string().trim().min(1).max(120).describe('Display name for the new app.'),
    kind: z
      .enum(['public', 'private'])
      .describe('public for a hosted web app with HTML/CSS/JS or Node code; private for an internal workspace app.'),
    slug: appSlugSchema.optional().describe('Optional URL slug (lowercase letters, digits and hyphens).'),
  }),
] as const;
const workspaceAppToolCallSchema = z.discriminatedUnion('tool', workspaceAppToolCallSchemas);
export type WorkspaceAppToolCall = z.infer<typeof workspaceAppToolCallSchema>;
export type WorkspaceAppToolName = WorkspaceAppToolCall['tool'];

export const appToolCallSchemas = [
  z.strictObject({ tool: z.literal('apps.status'), appId: optionalAppId }),
  z.strictObject({
    tool: z.literal('apps.builds'),
    appId: optionalAppId,
    limit: z.number().int().min(1).max(20).optional().describe('Most recent builds to return (1–20, default 10).'),
  }),
  z.strictObject({
    tool: z.literal('apps.files.list'),
    appId: optionalAppId,
    prefix: z.string().max(512).optional().describe('Only paths that start with this text, such as "src/".'),
  }),
  z.strictObject({
    tool: z.literal('apps.files.read'),
    appId: optionalAppId,
    path: appFilePathSchema,
    offset: z.number().int().min(0).default(0).describe('First character to read.'),
    limit: z.number().int().min(1).max(readChars).default(readChars).describe('Most characters to read.'),
  }),
  z.strictObject({
    tool: z.literal('apps.files.write'),
    appId: optionalAppId,
    path: appFilePathSchema,
    content: z.string().describe('The whole new text of the file.'),
  }),
  z.strictObject({ tool: z.literal('apps.files.delete'), appId: optionalAppId, path: appFilePathSchema }),
  // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
  z.strictObject({ tool: z.literal('apps.preview.build'), appId: optionalAppId }),
  z.strictObject({
    tool: z.literal('apps.code.run'),
    appId: optionalAppId,
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(16_000)
      .describe('Clear coding instructions for the app harness to build or update the app.'),
    harness: z
      .enum(codingAgents)
      .optional()
      .describe('Optional preferred harness (claude-code, codex, copilot, or pi); defaults to connected plan or pi.'),
  }),
  ...appDataToolCallSchemas,
] as const;
const appToolCallSchema = z.discriminatedUnion('tool', appToolCallSchemas);
export type AppToolCall = z.infer<typeof appToolCallSchema>;
export type AppToolName = AppToolCall['tool'];

export const appRecipeExamples = [
  ['Serve a folder as it is', { kind: 'copy', root: 'site' }],
  [
    'Run a build, then serve its output folder',
    { kind: 'command', runtime: 'node26', install: 'npm install', command: 'npm run build', output: 'dist' },
  ],
  [
    'Run a Node server that listens on serve.port',
    { kind: 'server', runtime: 'node26', install: 'npm install', serve: { port: 8080, start: 'node server.js' } },
  ],
] as const satisfies readonly (readonly [string, z.input<typeof appRecipeSchema>])[];

function codeView(view: DataViewEntry) {
  const fields = new Map(view.table?.fields.map(field => [field.id, field]));
  const parameters = view.predicate.all.flatMap(test =>
    'operand' in test && test.operand.kind === 'parameter' ? [test.operand.name] : [],
  );
  return {
    id: view.id,
    table: view.table?.label ?? null,
    actions: view.actions,
    fields: view.fieldIds.flatMap(id => {
      const field = fields.get(id);
      return field ? [{ id, label: field.label, kind: field.kind }] : [];
    }),
    parameters: [...new Set(parameters)],
    blockers: view.blockers,
  };
}

const dataGuide =
  "A server app reads and changes workspace table rows only through these views, and only while it answers a visitor's request. For each call, POST JSON to `<API origin>/v1/app-data/views/<view id>/<operation>`, where the API origin is the TULIPFARM_API_URL environment variable of the app's server, with the content-type: application/json header and the TulipFarm-Request header copied from the visitor's request. A call made outside a visitor's request fails. Operations: list takes {parameters, query: {limit}} and returns {records}; read takes {parameters, recordId} and returns {record}; mutate takes {parameters, kind: 'create', recordId: a new UUID, values}, {parameters, kind: 'update', recordId, expectedToken: the record's token, values} or {parameters, kind: 'delete', recordId, expectedToken}, and returns {record}. parameters names a value for each of the view's parameters. Values are keyed by field id as {kind, value}, such as {\"kind\": \"text\", \"value\": \"Hello\"}. A 401 means the visitor's request has closed and a 403 means the view does not allow the call. Create and share views with apps.data.create and apps.data.share; a view with blockers does not answer yet.";

const recipeGuide = `An optional app.json at the app root says how to build it; without one the files are served as they are. It takes one of these shapes and no other keys; install is optional. ${appRecipeExamples
  .map(([use, recipe]) => `${use}: ${JSON.stringify(recipe)}.`)
  .join(' ')}`;

export const workspaceAppToolDescriptions: Record<WorkspaceAppToolName, string> = {
  'apps.list':
    'List TulipFarm apps in this workspace that the user can open or edit, with their IDs, slugs, kinds (public or private), roles and links. Changes nothing.',
  'apps.create':
    'Create a new TulipFarm app (kind "public" for a hosted public web app or "private" for a signed-in internal workspace app). Read skills.read(app-authoring) first. After creating the app, call apps.code.run with its appId to build the app in the coding harness.',
};

export const appToolDescriptions: Record<AppToolName, string> = {
  'apps.status': `Read the state of an app (this chat's app, or the given appId): its draft (empty, editing, building, built, failed or saved), draft revision, live release and edge status, the newest build of the draft, its files with sizes including changes not yet saved, and the data views the app may use. Changes nothing. ${dataGuide}`,
  'apps.builds':
    "List recent builds of an app (this chat's app, or the given appId) with each build ID, commit, status, failure detail and timestamp. Changes nothing.",
  'apps.files.list':
    "List the files of an app (this chat's app, or the given appId), with their sizes: the saved draft plus changes not yet saved. Pass prefix to list one folder. Changes nothing.",
  'apps.files.read':
    "Read one text file of an app (this chat's app, or the given appId), including changes not yet saved. A binary file reports only its size. Long files return nextOffset; pass it as offset to continue. Changes nothing.",
  // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
  'apps.files.write': `Create or replace one text file in an app (this chat's app, or the given appId). Prefer apps.code.run for building or multi-file changes; use apps.files.write only for small single-file edits, then call apps.preview.build. Only one chat edits an app at a time; draft-busy means another chat holds it. ${recipeGuide}`,
  'apps.files.delete':
    // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
    "Delete one file from an app (this chat's app, or the given appId). Call apps.preview.build to rebuild the draft. draft-busy means another chat is editing the app.",
  // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
  'apps.preview.build':
    "Save and build an app (this chat's app, or the given appId). Waits up to two minutes and returns the build status, published flag, and liveUrl.",
  'apps.code.run':
    'Run the coding harness (connected Claude Code / Codex / Copilot plan, or built-in Pi fallback) in an isolated sandbox to build or edit a public or private app, verify typecheck/build, save the draft, and build the app. Read skills.read(app-authoring) first and pass a clear brief. Prefer this over manual apps.files.write loops whenever creating or meaningfully changing an app.',
  ...appDataToolDescriptions,
};

export type AppChat = {
  readonly workspaceId: string;
  readonly actor: HumanActor;
  readonly conversationId: string;
  readonly signal?: AbortSignal | undefined;
};

export type AppTurnOutcome = 'completed' | 'cancelled' | 'failed';

export type AppEditingOptions = {
  readonly repositories: AppRepositories;
  readonly requestBuild: (input: {
    readonly workspaceId: string;
    readonly appId: AppId;
    readonly commit: GitCommit;
    readonly requestedBy: MembershipId;
  }) => Promise<AppBuildId>;
  readonly publishBuilt?: (input: {
    readonly workspaceId: string;
    readonly appId: AppId;
    readonly buildId: AppBuildId;
    readonly requestedBy: MembershipId;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<{ readonly published: boolean; readonly liveUrl: string | null; readonly error?: string | undefined }>;
  readonly runHarness?: (input: {
    readonly workspaceId: string;
    readonly appId: AppId;
    readonly appTitle: string;
    readonly appKind: AppKind;
    readonly actor: HumanActor;
    readonly conversationId: string;
    readonly prompt: string;
    readonly preferredHarness?: AppHarnessKind | undefined;
    readonly initialBundle?: Uint8Array | undefined;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<AppHarnessTurnResult>;
  readonly buildWaitMs?: number;
  readonly buildPollMs?: number;
};

type Failure = { readonly error: AppFailure['code']; readonly message: string; readonly retryable: boolean };
const failure = ({ code, message, retryable }: AppFailure): Failure => ({ error: code, message, retryable });

const appTx = (tx: AgentTransaction): AppTransaction => ({ client: tx.client, schema: tx.schema });
const table = (tx: AppTransaction, name: string) => `${escapeIdentifier(tx.schema)}.${escapeIdentifier(name)}`;
const membership = (actor: HumanActor) => actor.membershipId as MembershipId;
const chatLease = (draft: AppDraft, chat: AppChat) =>
  draft.lease?.conversationId === chat.conversationId ? draft.lease : null;
const decoder = new TextDecoder('utf-8', { fatal: true });

function text(bytes: Uint8Array) {
  if (bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

export function createAppEditing(runtime: AgentStorage, options: AppEditingOptions) {
  const { repositories } = options;
  const data = createAppDataTools(runtime, (tx, conversationId) => chatApp(appTx(tx), conversationId));
  const buildWaitMs = options.buildWaitMs ?? 120_000;
  const buildPollMs = options.buildPollMs ?? 2_000;

  async function editedApp(tx: AppTransaction, chat: AppChat, requestedAppId?: string): Promise<AppId | null> {
    const bound = await chatApp(tx, chat.conversationId);
    if (bound && requestedAppId && requestedAppId !== bound) return null;
    const appId = bound ?? (requestedAppId as AppId | undefined) ?? null;
    if (!appId) return null;
    const app = await readApp(tx, appId);
    if (!app || app.archivedAt !== null) return null;
    return (await appRole(tx, appId, membership(chat.actor))) === 'edit' ? appId : null;
  }

  async function withApp<T>(
    chat: AppChat,
    requestedAppId: string | undefined,
    action: (tx: AppTransaction, appId: AppId, raw: AgentTransaction & { commonVersion: number }) => Promise<T>,
  ): Promise<T | Failure> {
    return withHuman(runtime, chat.workspaceId, chat.actor, 'read', async raw => {
      const tx = appTx(raw);
      const appId = await editedApp(tx, chat, requestedAppId);
      if (!appId) return failure({ code: 'forbidden', message: 'This chat cannot edit an app', retryable: false });
      return action(tx, appId, raw);
    });
  }

  const transactions =
    (chat: AppChat) =>
    <T>(action: (tx: AppTransaction) => Promise<T>) =>
      withHuman(runtime, chat.workspaceId, chat.actor, 'read', raw => action(appTx(raw)));

  async function workingTree(chat: AppChat, tx: AppTransaction, appId: AppId, draft: AppDraft) {
    const repository = await repositories.open(
      chat.workspaceId,
      appId,
      draft.headCommit,
      await readSourceBundles(tx, appId),
    );
    const sizes = await repositories.tree(repository, draft.headCommit);
    const staged = new Map<string, Uint8Array | null>();
    const lease = chatLease(draft, chat);
    if (lease)
      for (const change of await readStagedChanges(tx, appId, lease.id)) staged.set(change.path, change.content);
    for (const [path, content] of staged) {
      if (content === null) sizes.delete(path);
      else sizes.set(path, content.byteLength);
    }
    return { repository, sizes, staged };
  }

  async function holderName(raw: AgentTransaction, draft: AppDraft | null) {
    const holder = draft?.lease?.membershipId;
    if (!holder) return null;
    const [member] = await activeMembers(raw, [holder]);
    return member?.name ?? null;
  }

  async function stage(chat: AppChat, requestedAppId: string | undefined, path: string, content: Uint8Array | null) {
    return withApp(chat, requestedAppId, async (tx, appId, raw) => {
      const draft = await readDraft(tx, appId);
      const { sizes } = await workingTree(chat, tx, appId, { ...draft!, lease: null });
      const staged = await stageDraftChange(
        tx,
        { appId, conversationId: chat.conversationId, membershipId: membership(chat.actor), path, content },
        sizes,
      );
      if (staged.ok) return { revision: staged.revision };
      if (staged.failure.code !== 'draft-busy') return failure(staged.failure);
      const name = await holderName(raw, draft);
      return failure({
        ...staged.failure,
        message: name ? `${name} is editing this app in another chat` : staged.failure.message,
      });
    });
  }

  async function coAuthor(chat: AppChat) {
    const [member] = await withHuman(runtime, chat.workspaceId, chat.actor, 'read', raw =>
      activeMembers(raw, [chat.actor.membershipId]),
    );
    return {
      name: member?.name ?? 'Workspace member',
      email: member?.email ?? `${chat.actor.membershipId}@members.tulipfarm.invalid`,
    };
  }

  async function save(chat: AppChat, appId: AppId, draft: AppDraft, endLease: boolean) {
    const lease = chatLease(draft, chat);
    if (!lease) return { ok: true as const, commit: draft.headCommit };
    return saveDraft(transactions(chat), repositories, {
      workspaceId: chat.workspaceId,
      appId,
      leaseId: lease.id,
      expectedRevision: draft.revision,
      coAuthor: await coAuthor(chat),
      endLease,
    });
  }

  async function status(chat: AppChat, requestedAppId: string | undefined) {
    return withApp(chat, requestedAppId, async (tx, appId, raw) => {
      const app = (await readApp(tx, appId))!;
      const draft = (await readDraft(tx, appId))!;
      const [newest] = (
        await tx.client.query(
          `SELECT id FROM ${table(tx, 'tf_app_builds')} WHERE app_id = $1 AND commit = $2
           ORDER BY created_at DESC LIMIT 1`,
          [appId, draft.headCommit],
        )
      ).rows as { id: AppBuildId }[];
      const build = newest ? await readBuild(tx, newest.id) : null;
      const live = app.liveReleaseId ? await readRelease(tx, app.liveReleaseId) : null;
      const { sizes } = await workingTree(chat, tx, appId, draft);
      const files = [...sizes]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([path, bytes]) => ({ path, bytes }));
      return {
        id: app.id,
        slug: app.slug,
        title: app.title,
        draft: draftState(draft, build, live),
        revision: draft.revision,
        live: live ? { release: live.number, edge: edgeStatus(app.stops) } : null,
        build: build ? { id: build.id, ...build.status } : null,
        files: files.slice(0, statusFiles),
        ...(files.length > statusFiles ? { filesTruncated: true, totalFiles: files.length } : {}),
        data: (await listDataViews({ ...raw, workspaceId: chat.workspaceId }, appId)).map(codeView),
      };
    });
  }

  async function builds(chat: AppChat, requestedAppId: string | undefined, limit = 10) {
    return withApp(chat, requestedAppId, async (tx, appId) => {
      const clamped = Math.min(Math.max(limit, 1), 20);
      const rows = (
        await tx.client.query(
          `SELECT id, commit, created_at::text AS "createdAt"
           FROM ${table(tx, 'tf_app_builds')}
           WHERE app_id = $1
           ORDER BY created_at DESC, id DESC
           LIMIT $2`,
          [appId, clamped],
        )
      ).rows as { id: AppBuildId; commit: string; createdAt: string }[];
      const items = await Promise.all(
        rows.map(async row => {
          const build = await readBuild(tx, row.id);
          const status = build?.status ?? null;
          const failure =
            status && 'failure' in status && status.failure
              ? {
                  code: status.failure.code,
                  message:
                    status.failure.message.length > 1500
                      ? `${status.failure.message.slice(0, 1499)}…`
                      : status.failure.message,
                }
              : undefined;
          return {
            id: row.id,
            commit: row.commit,
            status: status?.status ?? 'unknown',
            ...(failure ? { failure } : {}),
            createdAt: row.createdAt,
          };
        }),
      );
      return { appId, builds: items };
    });
  }

  async function list(chat: AppChat, requestedAppId: string | undefined, prefix = '') {
    return withApp(chat, requestedAppId, async (tx, appId) => {
      const { sizes } = await workingTree(chat, tx, appId, (await readDraft(tx, appId))!);
      const files = [...sizes]
        .filter(([path]) => path.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([path, bytes]) => ({ path, bytes }));
      return {
        files: files.slice(0, listedFiles),
        ...(files.length > listedFiles ? { truncated: true, total: files.length } : {}),
      };
    });
  }

  async function read(chat: AppChat, requestedAppId: string | undefined, path: string, offset: number, limit: number) {
    return withApp(chat, requestedAppId, async (tx, appId) => {
      const draft = (await readDraft(tx, appId))!;
      const { repository, sizes, staged } = await workingTree(chat, tx, appId, draft);
      if (!sizes.has(path)) return failure({ code: 'not-found', message: `${path} does not exist`, retryable: false });
      const bytes = staged.get(path) ?? (await repositories.file(repository, draft.headCommit!, path))!;
      const content = text(bytes);
      if (content === null) return { path, binary: true, bytes: bytes.byteLength };
      const end = Math.min(content.length, offset + limit);
      return {
        path,
        content: content.slice(offset, end),
        ...(end < content.length ? { nextOffset: end } : {}),
      };
    });
  }

  async function build(chat: AppChat, requestedAppId: string | undefined) {
    const saved = await withApp(chat, requestedAppId, async (tx, appId) => ({
      appId,
      app: (await readApp(tx, appId))!,
      draft: (await readDraft(tx, appId))!,
    }));
    if ('error' in saved) return saved;
    const result = await save(chat, saved.appId, saved.draft, false);
    if (!result.ok) return failure(result.failure);
    if (!result.commit)
      return failure({ code: 'not-found', message: 'Write a file before building the app', retryable: false });
    const buildId = await options.requestBuild({
      workspaceId: chat.workspaceId,
      appId: saved.appId,
      commit: result.commit,
      requestedBy: membership(chat.actor),
    });
    const deadline = Date.now() + buildWaitMs;
    for (;;) {
      const current = await withApp(chat, saved.appId, tx => readBuild(tx, buildId));
      if (current && 'error' in current) return current;
      const finished = current?.status.status === 'succeeded' || current?.status.status === 'failed';
      if (finished || Date.now() >= deadline || chat.signal?.aborted) {
        const published =
          current?.status.status === 'succeeded' && options.publishBuilt && !chat.signal?.aborted
            ? await options.publishBuilt({
                workspaceId: chat.workspaceId,
                appId: saved.appId,
                buildId,
                requestedBy: membership(chat.actor),
                signal: chat.signal,
              })
            : null;
        return {
          appId: saved.appId,
          slug: saved.app.slug,
          title: saved.app.title,
          buildId,
          commit: result.commit,
          ...(current?.status ?? { status: 'queued' }),
          ...(published
            ? {
                published: published.published,
                ...(published.liveUrl ? { liveUrl: published.liveUrl } : {}),
                ...(published.error ? { publishError: published.error } : {}),
              }
            : {}),
        };
      }
      await sleep(buildPollMs, undefined, chat.signal ? { signal: chat.signal } : undefined).catch(() => undefined);
    }
  }

  async function codeRun(
    chat: AppChat,
    requestedAppId: string | undefined,
    prompt: string,
    preferredHarness: AppHarnessKind | undefined,
  ) {
    if (!options.runHarness) {
      return failure({
        code: 'build-failed',
        message: 'App coding harness is not configured in this environment.',
        retryable: false,
      });
    }
    const target = await withApp(chat, requestedAppId, async (tx, appId) => ({
      appId,
      app: (await readApp(tx, appId))!,
      draft: (await readDraft(tx, appId))!,
      bundles: await readSourceBundles(tx, appId),
    }));
    if ('error' in target) return target;
    let initialBundle: Uint8Array | undefined;
    if (target.draft.headCommit) {
      const repo = await repositories.open(chat.workspaceId, target.appId, target.draft.headCommit, target.bundles);
      initialBundle = await repositories.exportBundle(repo, target.draft.headCommit);
    }
    const turn = await options.runHarness({
      workspaceId: chat.workspaceId,
      appId: target.appId,
      appTitle: target.app.title,
      appKind: target.app.kind,
      actor: chat.actor,
      conversationId: chat.conversationId,
      prompt,
      preferredHarness,
      initialBundle,
      signal: chat.signal,
    });
    const withoutBuild = () => ({
      appId: target.appId,
      slug: target.app.slug,
      title: target.app.title,
      kind: target.app.kind,
      harness: turn.harness,
      status: turn.status === 'completed' ? 'succeeded' : 'failed',
      summary: turn.summary,
      changedFiles: turn.changedFiles,
      buildPassed: turn.buildPassed,
      usage: turn.usage,
      ...(turn.error ? { error: turn.error } : {}),
    });
    if (!turn.bundle || !turn.commitSha) return withoutBuild();
    const saved = await saveHarnessBundle(
      action => withHuman(runtime, chat.workspaceId, chat.actor, 'read', raw => action(appTx(raw))),
      repositories,
      { workspaceId: chat.workspaceId, appId: target.appId, bundle: turn.bundle },
    );
    if (!saved.ok) return failure(saved.failure);
    if (turn.status !== 'completed' && saved.commit === target.draft.headCommit) return withoutBuild();
    const buildId = await options.requestBuild({
      workspaceId: chat.workspaceId,
      appId: target.appId,
      commit: saved.commit,
      requestedBy: membership(chat.actor),
    });
    const deadline = Date.now() + buildWaitMs;
    for (;;) {
      const current = await withApp(chat, target.appId, tx => readBuild(tx, buildId));
      if (current && 'error' in current) return current;
      const finished = current?.status.status === 'succeeded' || current?.status.status === 'failed';
      if (finished || Date.now() >= deadline || chat.signal?.aborted) {
        return {
          appId: target.appId,
          slug: target.app.slug,
          title: target.app.title,
          kind: target.app.kind,
          harness: turn.harness,
          buildId,
          commit: saved.commit,
          summary: turn.summary,
          changedFiles: turn.changedFiles,
          buildPassed: turn.buildPassed && current?.status.status === 'succeeded',
          usage: turn.usage,
          ...(turn.error ? { harnessError: turn.error } : {}),
          ...(current?.status ?? { status: 'queued' }),
        };
      }
      await sleep(buildPollMs, undefined, chat.signal ? { signal: chat.signal } : undefined).catch(() => undefined);
    }
  }

  return {
    async admitted(chat: AppChat) {
      return !('error' in (await withApp(chat, undefined, async () => ({ admitted: true }))));
    },

    invoke(
      chat: AppChat,
      call: AppToolCall,
      request: { readonly turnId: string; readonly callId: string },
    ): Promise<unknown> {
      switch (call.tool) {
        case 'apps.status':
          return status(chat, call.appId);
        case 'apps.builds':
          return builds(chat, call.appId, call.limit);
        case 'apps.files.list':
          return list(chat, call.appId, call.prefix);
        case 'apps.files.read':
          return read(chat, call.appId, call.path, call.offset, call.limit);
        case 'apps.files.write':
          return stage(chat, call.appId, call.path, new TextEncoder().encode(call.content));
        case 'apps.files.delete':
          return stage(chat, call.appId, call.path, null);
        // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
        case 'apps.preview.build':
          return build(chat, call.appId);
        case 'apps.code.run':
          return codeRun(chat, call.appId, call.prompt, call.harness);
        case 'apps.data.list':
        case 'apps.data.create':
        case 'apps.data.share':
        case 'apps.data.approve':
        case 'apps.data.revoke':
          return data.invoke(chat, call, request);
      }
    },

    async finishTurn(chat: AppChat, outcome: AppTurnOutcome): Promise<{ saved: GitCommit | null } | Failure> {
      const held = await withHuman(runtime, chat.workspaceId, chat.actor, 'read', async raw => {
        const tx = appTx(raw);
        const ids = await leasedApps(tx, chat.conversationId);
        const toSave: { appId: AppId; draft: AppDraft }[] = [];
        for (const appId of ids) {
          const app = await readApp(tx, appId);
          if (!app) continue;
          const draft = await readDraft(tx, appId);
          if (!draft?.lease || draft.lease.conversationId !== chat.conversationId) continue;
          if (outcome === 'completed' && (await editedApp(tx, chat, appId)) === appId) toSave.push({ appId, draft });
          else await discardDraftChanges(tx, appId, draft.lease.id);
        }
        return toSave;
      });
      let lastCommit: GitCommit | null = null;
      let firstFailure: AppFailure | null = null;
      for (const item of held) {
        const saved = await save(chat, item.appId, item.draft, true);
        if (!saved.ok) {
          firstFailure ??= saved.failure;
          await withHuman(runtime, chat.workspaceId, chat.actor, 'read', async raw => {
            if (item.draft.lease) await discardDraftChanges(appTx(raw), item.appId, item.draft.lease.id);
          }).catch(() => undefined);
          continue;
        }
        lastCommit = saved.commit;
      }
      return firstFailure ? failure(firstFailure) : { saved: lastCommit };
    },
  };
}
export type AppEditing = ReturnType<typeof createAppEditing>;

export type AppDirectoryOptions = {
  readonly publicAppsEnabled?: boolean;
  readonly appLink?: ((workspaceId: string, slug: string) => Promise<string | undefined>) | undefined;
};

export function createAppDirectory(runtime: AgentStorage, options: AppDirectoryOptions = {}) {
  const publicAppsEnabled = options.publicAppsEnabled ?? false;

  async function links(workspaceId: string, slug: string) {
    const url = await options.appLink?.(workspaceId, slug).catch(() => undefined);
    return url ? { url } : {};
  }

  async function list(chat: AppChat) {
    const found = await withHuman(runtime, chat.workspaceId, chat.actor, 'read', async raw => {
      const tx = appTx(raw);
      const { rows } = await tx.client.query(
        `SELECT a.id, a.kind, a.slug, a.title, a.public_name, a.live_release_id, role.member_role AS role
         FROM ${table(tx, 'tf_apps')} a
         CROSS JOIN LATERAL (
           SELECT g.role AS member_role FROM ${table(tx, 'tf_app_grants')} g
           WHERE g.app_id = a.id AND (
             g.grantee = 'workspace' OR g.membership_id = $1
             OR g.team_id IN (SELECT team_id FROM ${table(tx, 'tf_member_teams')} WHERE membership_id = $1)
           )
           ORDER BY g.role = 'edit' DESC LIMIT 1
         ) role
         WHERE a.archived_at IS NULL
         ORDER BY a.created_at DESC, a.id
         LIMIT 100`,
        [membership(chat.actor)],
      );
      return rows as {
        id: AppId;
        kind: AppKind;
        slug: string;
        title: string;
        public_name: string | null;
        live_release_id: string | null;
        role: 'use' | 'edit';
      }[];
    });
    const sitesDomain = process.env.TULIPFARM_APP_SITES_DOMAIN?.trim().toLowerCase() || null;
    const apps = await Promise.all(
      found.map(async app => {
        const liveUrl =
          app.kind === 'public' && app.live_release_id && app.public_name && sitesDomain
            ? `https://${app.public_name}.${sitesDomain}`
            : undefined;
        return {
          id: app.id,
          kind: app.kind,
          slug: app.slug,
          title: app.title,
          role: app.role,
          published: app.live_release_id !== null,
          ...(liveUrl ? { liveUrl } : {}),
          ...(await links(chat.workspaceId, app.slug)),
        };
      }),
    );
    return { apps };
  }

  async function create(
    chat: AppChat,
    callId: string,
    input: { readonly title: string; readonly kind: AppKind; readonly slug?: AppSlug | undefined },
  ) {
    if (input.kind === 'public' && !publicAppsEnabled)
      return failure({ code: 'forbidden', message: 'Public apps are not enabled in this workspace', retryable: false });
    const created = await withHuman(runtime, chat.workspaceId, chat.actor, 'read', async raw => {
      const tx = appTx(raw);
      const id = derivedId('app', membership(chat.actor), callId) as AppId;
      const base = input.slug ?? appSlugFromTitle(input.title);
      const candidates = input.slug ? [base] : [base, ...[2, 3, 4, 5, 6, 7, 8, 9].map(n => `${base}-${n}`)];
      let lastFailure: AppFailure = {
        code: 'name-taken',
        message: input.slug ? `Slug "${input.slug}" is already used by another app` : 'Choose a different app slug',
        retryable: false,
      };
      for (const slug of candidates) {
        const result = await createApp(tx, {
          id,
          kind: input.kind,
          slug: slug as AppSlug,
          title: input.title,
          createdBy: membership(chat.actor),
        });
        if (!result.ok) {
          lastFailure = result.failure;
          continue;
        }
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_conversations')}
             (id, owner_user_id, owner_membership_id, title, title_manual, app_id)
           VALUES ($1, $2, $3, $4, true, $5) ON CONFLICT (id) DO NOTHING`,
          [derivedId('app-chat', id), chat.actor.userId, membership(chat.actor), result.app.title, id],
        );
        return { ok: true as const, app: result.app };
      }
      return { ok: false as const, failure: lastFailure };
    });
    if (!created.ok) return failure(created.failure);
    return {
      id: created.app.id,
      slug: created.app.slug,
      title: created.app.title,
      kind: created.app.kind,
      ...(await links(chat.workspaceId, created.app.slug)),
    };
  }

  return {
    invoke(chat: AppChat, call: WorkspaceAppToolCall, callId: string): Promise<unknown> {
      switch (call.tool) {
        case 'apps.list':
          return list(chat);
        case 'apps.create':
          return create(chat, callId, call);
      }
    },
  };
}
export type AppDirectory = ReturnType<typeof createAppDirectory>;

export async function leasedApps(tx: AppTransaction, conversationId: string): Promise<AppId[]> {
  const found = await tx.client.query(
    `SELECT app_id FROM ${table(tx, 'tf_app_drafts')} WHERE lease_conversation_id = $1`,
    [conversationId],
  );
  return (found.rows as { app_id: AppId }[]).map(row => row.app_id);
}

export async function chatApp(tx: AppTransaction, conversationId: string) {
  const found = await tx.client.query(`SELECT app_id FROM ${table(tx, 'tf_conversations')} WHERE id = $1`, [
    conversationId,
  ]);
  return ((found.rows[0] as { app_id: string | null } | undefined)?.app_id ?? null) as AppId | null;
}
