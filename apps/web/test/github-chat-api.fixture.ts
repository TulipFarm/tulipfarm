import { randomBytes, randomUUID } from 'node:crypto';
import { authenticatedFixture } from '../../api/test/auth-fixture.ts';
import { rustFront } from '../../api/test/rust-front.ts';
import { markWorkspaceReady } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { encryptCredential } from '../../../packages/workspaces/src/credentials.ts';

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
      app.addHook('onClose', async () => front?.close());
      front = await rustFront(app, f.db.connectionString);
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
