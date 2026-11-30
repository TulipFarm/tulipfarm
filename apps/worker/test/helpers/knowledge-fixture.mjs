import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { AccessDenied } from '@tulipfarm/access';
import { createFiles } from '@tulipfarm/files';
import { createGoogleWorkspaceService } from '@tulipfarm/google-workspace';
import { createGoogleCorpusProvider } from '@tulipfarm/google-workspace/corpus';
import {
  createAtlassianKnowledge,
  createDefaultKnowledge,
  createGitHubKnowledge,
  createGoogleKnowledge,
  createKnowledgeKeepFeed,
  createKnowledgeKeepIndex,
  createKnowledgeSearch,
  createLocalKnowledge,
  createSlackKnowledge,
  KnowledgeError,
} from '@tulipfarm/knowledge';
import { createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { createTestSession } from '@tulipfarm/test-harness/auth';
import {
  startAtlassianKnowledgeWorkflow,
  startDefaultKnowledgeWorkflow,
  startGitHubKnowledgeWorkflow,
  startGoogleKnowledgeWorkflow,
  startKnowledgeWorkflow,
  startSlackKnowledgeWorkflow,
} from '@tulipfarm/test-harness/temporal';
import { fixture, markWorkspaceReady } from '../../../../packages/workspace-storage/test/integration/fixture.mjs';
import { filesObjectFixture } from '../../../../packages/workspaces/test/files-object-fixture.mjs';
import { fakeKnowledgeKeep } from '../../../../packages/knowledge/test/fake-keep.mjs';

export async function knowledgeFixture({
  filesEnabled = true,
  googleOptions,
  temporal,
  slackCorpus,
  githubCorpus,
  atlassianCorpus,
  createOtherWorkspace = true,
} = {}) {
  const db = await fixture();
  let runtime, identity, object;
  const timers = [];
  try {
    await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../../database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
    const stream = await workspaceTableMigrations();
    assert.ok(stream.some(migration => migration.name === '0001_baseline.sql'));
    identity = new Pool({ connectionString: db.connectionString, options: '-c search_path=app' });
    const usersByCookie = new Map();
    async function signIn() {
      const created = await createTestSession(identity, { email: `${randomUUID()}@example.com` });
      const user = { id: created.user.id, sessionId: created.session.id, cookie: created.cookie };
      usersByCookie.set(user.cookie, user);
      return user;
    }
    const owner = await signIn();
    const admin = await signIn();
    const workspace = await db.create(stream, { userId: owner.id });
    const other = createOtherWorkspace ? await db.create(stream, { userId: admin.id }) : undefined;
    const table = name => qualified(workspace.names.schema, name);
    async function addAdmin(target = workspace) {
      const membershipId = randomUUID();
      await db.platform.query(
        `INSERT INTO ${qualified(target.names.schema, 'tf_memberships')} (id,user_id,role) VALUES ($1,$2,'admin')`,
        [membershipId, admin.id],
      );
      return membershipId;
    }
    const adminMembership = await addAdmin(workspace);
    const signed = { identity, owner, admin, signIn, addAdmin };
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 24,
      resolveCredential: async id => {
        const target = [workspace, other].find(item => item?.id === id);
        if (!target) throw new AccessDenied();
        return { workspaceId: id, generation: 1, connectionString: db.login(target) };
      },
    });
    object = await filesObjectFixture();
    const unavailable = async () => {
      throw new KnowledgeError('adapter-required');
    };
    const files = filesEnabled
      ? createFiles(runtime, object.adapter)
      : createFiles(runtime, { read: unavailable, putIfAbsent: unavailable, remove: unavailable });
    const googleService = googleOptions ? createGoogleWorkspaceService({ runtime, ...googleOptions }) : undefined;
    if (temporal) {
      await markWorkspaceReady(db.platform, workspace.id);
    }
    const keep = fakeKnowledgeKeep();
    const feed = createKnowledgeKeepFeed({ runtime, client: () => keep.client });
    async function deliver(workspaceId = workspace.id) {
      let after = null;
      for (;;) {
        const page = await feed.due(workspaceId, after, 50);
        if (!page.length) return;
        for (const work of page) await feed.sync(workspaceId, work.document_id);
        after = page.at(-1).document_id;
      }
    }
    const service = createLocalKnowledge({ runtime, files });
    const google = googleService
      ? createGoogleKnowledge({
          runtime,
          provider: createGoogleCorpusProvider({
            service: googleService,
            ...(googleOptions?.providerFetch ? { providerFetch: googleOptions.providerFetch } : {}),
          }),
        })
      : undefined;
    const slack = slackCorpus ? createSlackKnowledge({ runtime, provider: slackCorpus(runtime) }) : undefined;
    const github = githubCorpus ? createGitHubKnowledge({ runtime, provider: githubCorpus(runtime) }) : undefined;
    const atlassian = atlassianCorpus
      ? createAtlassianKnowledge({ runtime, provider: atlassianCorpus(runtime) })
      : undefined;
    const defaults = createDefaultKnowledge({
      runtime,
      engines: {
        ...(google ? { google } : {}),
        ...(slack ? { slack } : {}),
        ...(github ? { github } : {}),
        ...(atlassian ? { atlassian } : {}),
      },
    });
    const search = createKnowledgeSearch({
      runtime,
      ...(google ? { google } : {}),
      ...(slack ? { slack } : {}),
      ...(github ? { github } : {}),
      ...(atlassian ? { atlassian } : {}),
      index: createKnowledgeKeepIndex({ client: () => keep.client }),
    });

    if (temporal) {
      const startSweep = (dueFn, startFn) => {
        let running = false;
        const tick = async () => {
          if (running) return;
          running = true;
          try {
            for (const work of await dueFn(workspace.id)) await startFn(temporal, work);
          } catch {
            // Best-effort background sweep during test teardown
          } finally {
            running = false;
          }
        };
        const timer = setInterval(() => void tick(), 50);
        timer.unref();
        timers.push(timer);
        void tick();
      };
      startSweep(id => service.due(id), startKnowledgeWorkflow);
      if (google) startSweep(id => google.due(id), startGoogleKnowledgeWorkflow);
      if (slack) startSweep(id => slack.due(id), startSlackKnowledgeWorkflow);
      if (github) startSweep(id => github.due(id), startGitHubKnowledgeWorkflow);
      if (atlassian) startSweep(id => atlassian.due(id), startAtlassianKnowledgeWorkflow);
      startSweep(id => defaults.due(id), startDefaultKnowledgeWorkflow);
    }

    const ok = value => {
      const bytes = Buffer.from(JSON.stringify(value));
      return { status: 200, headers: new Headers({ 'cache-control': 'no-store' }), bytes, json: () => value };
    };
    async function call(path = '/documents', { method = 'GET', body, cookie = signed.owner.cookie } = {}) {
      const who = usersByCookie.get(cookie) ?? signed.owner;
      const prefix = `/v1/workspaces/${workspace.id}/knowledge`;
      const rel = path.startsWith(prefix) ? path.slice(prefix.length) : path;
      if (rel === '/search' && method === 'POST') {
        await deliver();
        return ok(await search.search(workspace.id, who.id, body));
      }
      if (rel === '/github/sources' && method === 'POST') {
        return ok(await github.configure(workspace.id, who.id, body));
      }
      if (rel === '/atlassian/sources' && method === 'POST') {
        return ok(await atlassian.configure(workspace.id, who.id, body));
      }
      if (rel === '/slack/sources' && method === 'POST') {
        return ok(await slack.configure(workspace.id, who.id, body));
      }
      if (rel === '/google/sources' && method === 'POST') {
        return ok(await google.configure(workspace.id, who.id, body));
      }
      const googleDocMatch = /^\/google\/documents\/([^/]+)$/.exec(rel);
      if (googleDocMatch && method === 'GET') {
        return ok(await google.status(workspace.id, who.id, googleDocMatch[1]));
      }
      const googleSourceDocsMatch = /^\/google\/sources\/([^/]+)\/documents$/.exec(rel);
      if (googleSourceDocsMatch && method === 'GET') {
        return ok(await google.listDocuments(workspace.id, who.id, googleSourceDocsMatch[1]));
      }
      const defaultsManageMatch = /^\/defaults\/([^/]+)\/manage$/.exec(rel);
      if (defaultsManageMatch && method === 'POST') {
        return ok(await defaults.manage(workspace.id, who.id, defaultsManageMatch[1], body ?? {}));
      }
      const docMatch = /^\/documents\/([^/]+)$/.exec(rel);
      if (docMatch && method === 'PUT') {
        return ok(await service.save(workspace.id, who.id, { ...body, documentId: docMatch[1] }));
      }
      throw new Error(`Unsupported knowledge fixture call: ${method} ${path}`);
    }

    const command = (
      input = { kind: 'note', text: '# Returns\nReturn orders within thirty days. Track OPS-123.' },
    ) => ({
      commandId: randomUUID(),
      expectedRevisionId: null,
      title: 'Returns handbook',
      input,
    });
    const save = (id, body, options = {}) => call(`/documents/${id}`, { ...options, method: 'PUT', body });

    return {
      db,
      workspace,
      other,
      table,
      signed,
      adminMembership,
      runtime,
      object,
      app: { async close() {} },
      service,
      files,
      googleService,
      keep,
      deliver,
      call,
      command,
      save,
      async close() {
        for (const timer of timers) clearInterval(timer);
        await object.close();
        await runtime.close();
        await identity.end();
        await db.close();
      },
    };
  } catch (error) {
    for (const timer of timers) clearInterval(timer);
    if (object) await object.close();
    if (runtime) await runtime.close();
    if (identity) await identity.end();
    await db.close();
    throw error;
  }
}
