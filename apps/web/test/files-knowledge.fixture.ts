import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { AccessDenied } from '@tulipfarm/access';
import { createFiles } from '@tulipfarm/files';
import { createLocalKnowledge } from '@tulipfarm/knowledge';
import { createTestSession, startRustApiServer, type RustApiServer } from '@tulipfarm/test-harness';
import { createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import { encryptCredential } from '@tulipfarm/workspaces/credentials';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { fixture } from '../../../packages/workspace-storage/test/integration/fixture.mjs';
import { filesObjectFixture } from '../../../packages/workspaces/test/files-object-fixture.mjs';

const runtimeKey = { keyId: 'test', key: Buffer.from('11'.repeat(32), 'hex') };
const migrationKey = { keyId: 'test', key: Buffer.from('22'.repeat(32), 'hex') };
const confirmationKey = { keyId: 'test', key: Buffer.from('33'.repeat(32), 'hex') };

interface CallOptions {
  method?: string;
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
}

export async function filesKnowledgeFixture() {
  const db = await fixture();
  let runtime: ReturnType<typeof createWorkspaceRuntime> | undefined;
  let object: Awaited<ReturnType<typeof filesObjectFixture>> | undefined;
  let api: RustApiServer | undefined;

  try {
    await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
    const stream = await workspaceTableMigrations();
    assert.ok(stream.some(migration => migration.name === '0001_baseline.sql'));

    const sessions = new Map<string, { user: Record<string, unknown>; session: Record<string, unknown> }>();
    const signIn = async (prefix = 'user') => {
      const id = randomUUID();
      const email = `${prefix}-${id}@tulipfarm.test`;
      const name = `${prefix} ${id.slice(0, 6)}`;
      const created = await createTestSession(db.platform, {
        userId: id,
        email,
        name,
        emailVerified: true,
      });
      sessions.set(created.cookie, {
        user: {
          id: created.user.id,
          email: created.user.email,
          name: created.user.name,
          emailVerified: true,
          image: null,
        },
        session: {
          id: created.session.id,
          userId: created.user.id,
          token: created.session.token,
        },
      });
      return { id: created.user.id, email: created.user.email, cookie: created.cookie };
    };

    const owner = await signIn('owner');
    const admin = await signIn('admin');
    const signed = {
      owner,
      admin,
      signIn,
      auth: {
        api: {
          getSession: async ({ headers }: { headers: Headers }) => {
            const cookie = headers.get('cookie') ?? '';
            const hit = sessions.get(cookie);
            if (!hit) return null;
            const row = (await db.platform.query('SELECT id, email, name FROM app.users WHERE id = $1', [hit.user.id]))
              .rows[0];
            return {
              ...hit,
              user: row ? { ...hit.user, email: row.email, name: row.name } : hit.user,
            };
          },
        },
      },
    };

    const workspace = await db.create(stream, { userId: owner.id });
    const table = (name: string) => qualified(workspace.names.schema, name);
    const adminMembership = randomUUID();
    await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id, user_id, role) VALUES ($1, $2, 'admin')`, [
      adminMembership,
      admin.id,
    ]);
    await db.registerPlatform();
    await db.platform.query(
      "UPDATE app.workspace_storage SET stage = 'ready', runtime_credential = $2, migration_credential = $3, confirmation_credential = $4 WHERE workspace_id = $1",
      [
        workspace.id,
        JSON.stringify(
          encryptCredential(
            db.login(workspace),
            { workspaceId: workspace.id, generation: 1, capability: 'runtime' },
            runtimeKey,
          ),
        ),
        JSON.stringify(
          encryptCredential(
            db.login(workspace, 'migration'),
            { workspaceId: workspace.id, generation: 1, capability: 'migration' },
            migrationKey,
          ),
        ),
        JSON.stringify(
          encryptCredential(
            db.login(workspace, 'confirmation'),
            { workspaceId: workspace.id, generation: 1, capability: 'confirmation' },
            confirmationKey,
          ),
        ),
      ],
    );

    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 24,
      resolveCredential: async (id: string) => {
        if (id !== workspace.id) throw new AccessDenied();
        return { workspaceId: id, generation: 1, connectionString: db.login(workspace) };
      },
    });
    object = await filesObjectFixture();
    const files = createFiles(runtime, object.adapter);
    const service = createLocalKnowledge({ runtime, files });

    api = await startRustApiServer({
      databaseUrl: db.connectionString,
      webOrigin: 'http://localhost:5173',
      env: {
        WORKSPACE_RUNTIME_KEY_ID: runtimeKey.keyId,
        WORKSPACE_RUNTIME_KEY: runtimeKey.key.toString('hex'),
        WORKSPACE_MIGRATION_KEY_ID: migrationKey.keyId,
        WORKSPACE_MIGRATION_KEY: migrationKey.key.toString('hex'),
        WORKSPACE_CONFIRMATION_KEY_ID: confirmationKey.keyId,
        WORKSPACE_CONFIRMATION_KEY: confirmationKey.key.toString('hex'),
        TULIPFARM_OBJECT_STORAGE_FILES_BUCKET: 'private-files-fixture',
        TULIPFARM_OBJECT_STORAGE_ENDPOINT: object.endpoint,
        TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID: 'local-fixture',
        TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY: 'local-fixture-secret',
        TULIPFARM_OBJECT_STORAGE_REGION: 'us-east-1',
      },
    });

    const origin = api.origin;
    const base = `/v1/workspaces/${workspace.id}/knowledge`;

    async function call(
      path = '/documents',
      { method = 'GET', body, cookie = owner.cookie, headers = {} }: CallOptions = {},
    ) {
      const response = await fetch(`${origin}${path.startsWith('/v1/') ? path : base + path}`, {
        method,
        headers: {
          cookie,
          origin: 'http://localhost:5173',
          ...(body === undefined
            ? {}
            : { 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) }),
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return {
        status: response.status,
        headers: response.headers,
        bytes,
        json: () => JSON.parse(bytes.toString()),
      };
    }

    const command = (
      input: Record<string, unknown> = {
        kind: 'note',
        text: '# Returns\nReturn orders within thirty days. Track OPS-123.',
      },
    ) => ({
      commandId: randomUUID(),
      expectedRevisionId: null,
      title: 'Returns handbook',
      input,
    });

    const save = (id: string, body: unknown, options: CallOptions = {}) =>
      call(`/documents/${id}`, { ...options, method: 'PUT', body });

    const share = (id: string, role: string) =>
      call(`/v1/workspaces/${workspace.id}/files/${id}/sharing`, {
        method: 'PUT',
        body: { subject: { kind: 'individual', id: adminMembership }, role },
      });

    const process = async (revisionId: string) => {
      const work = (await service.due(workspace.id)).find(
        (item: { revisionId: string }) => item.revisionId === revisionId,
      );
      assert.ok(work, 'saved revision is durable due work');
      await service.acknowledge(work);
      return service.process(work);
    };

    return {
      db,
      workspace,
      table,
      signed,
      adminMembership,
      runtime,
      object,
      service,
      files,
      api,
      origin,
      base,
      call,
      command,
      save,
      share,
      process,
      close: async () => {
        await api?.close();
        await object?.close();
        await runtime?.close();
        await db.close();
      },
    };
  } catch (error) {
    await api?.close();
    await object?.close();
    await runtime?.close();
    await db.close();
    throw error;
  }
}
