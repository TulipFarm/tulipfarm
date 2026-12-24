import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { authenticatedFixture } from '../../api/test/auth-fixture.ts';
import { rustFront } from '../../api/test/rust-front.ts';
import { markWorkspaceReady } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { encryptCredential } from '../../../packages/workspaces/src/credentials.ts';

async function githubProvider() {
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const origin = request.url.startsWith('/mcp/') ? 'https://api.githubcopilot.com' : 'https://api.github.com';
      const { host: _, 'content-length': __, connection: ___, ...headers } = request.headers;
      const result = await globalThis.fetch(origin + request.url, {
        method: request.method,
        headers,
        redirect: 'error',
        ...(chunks.length ? { body: Buffer.concat(chunks).toString() } : {}),
      });
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch {
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function entryLogin(db) {
  const url = new URL(db.connectionString);
  url.username = `entry_${randomUUID().replaceAll('-', '')}`;
  url.password = randomUUID();
  const role = `"${url.username}"`;
  await db.databaseAdmin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${url.password}';
 GRANT CONNECT ON DATABASE "${url.pathname.slice(1)}" TO ${role};
 GRANT USAGE ON SCHEMA app TO ${role};
 GRANT SELECT,INSERT,UPDATE ON app.users,app.sessions TO ${role};
 GRANT DELETE ON app.sessions TO ${role};
 GRANT SELECT,INSERT,UPDATE,DELETE ON app.verifications,app.accounts,app.api_rate_limits TO ${role};
 GRANT SELECT ON app.workspaces,app.workspace_storage TO ${role}`);
  return { url, drop: () => db.databaseAdmin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`) };
}

export async function githubChatApi(fixture) {
  const key = { keyId: 'github-browser', key: randomBytes(32) };
  Object.assign(process.env, {
    NODE_ENV: 'test',
    BETTER_AUTH_SECRET: randomUUID(),
    BETTER_AUTH_URL: 'http://localhost:3001',
    WORKSPACE_STORAGE_CAPABILITY: 'isolated-v1',
    WORKSPACE_RUNTIME_KEY_ID: key.keyId,
    WORKSPACE_RUNTIME_KEY: key.key.toString('hex'),
  });
  let owner;
  const f = await fixture({
    async createMember(db) {
      const signed = await authenticatedFixture(db, process.env.WEB_ORIGIN);
      owner = signed.owner;
      await signed.identity.end();
      return owner.id;
    },
  });
  try {
    await markWorkspaceReady(f.db.platform, f.one.id);
    await f.db.platform.query('UPDATE app.workspace_storage SET runtime_credential=$2 WHERE workspace_id=$1', [
      f.one.id,
      encryptCredential(f.db.login(f.one), { workspaceId: f.one.id, generation: 1, capability: 'runtime' }, key),
    ]);
    async function start(app) {
      let front;
      const provider = await githubProvider();
      const login = await entryLogin(f.db);
      app.addHook('onClose', async () => {
        await front?.close();
        provider.closeAllConnections();
        provider.close();
        await login.drop();
      });
      process.env.GITHUB_FIXTURE_PORT = String(provider.address().port);
      try {
        front = await rustFront(app, login.url.href);
      } finally {
        delete process.env.GITHUB_FIXTURE_PORT;
      }
      return (request, url) =>
        front.inject({
          url,
          method: request.method(),
          headers: { origin: process.env.WEB_ORIGIN, cookie: owner.cookie },
          payload: request.postDataJSON() ?? undefined,
        });
    }
    return { f, start };
  } catch (error) {
    await f.close();
    throw error;
  }
}
