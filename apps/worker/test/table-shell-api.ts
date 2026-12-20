import { randomBytes, randomUUID } from 'node:crypto';
import { registerWorkspaces } from '../../api/dist/workspaces.js';
import { rustFront } from '../../api/test/rust-front.ts';
import { encryptCredential } from '../../../packages/workspaces/src/credentials.ts';
import { registerGovernance } from '../../api/dist/governance.js';
import { registerCredits } from '../../api/dist/credits.js';
import { registerModelCatalog } from '../../api/dist/model-catalog.js';
import { registerGoogleOperations } from '../../api/dist/google-operations.js';
import { createGoogleWorkspaceService } from '@tulipfarm/google-workspace';
import { createGoogleOperations } from '@tulipfarm/google-workspace/operations';
import { createGoogleApproval } from '@tulipfarm/google-workspace/operation-approval';
import { registerGitHubAccounts } from '../../api/dist/github-accounts.js';
import { createGitHubAccounts } from '@tulipfarm/github';
import { createGitHubReads } from '@tulipfarm/github/reads';
import { createGitHubBatches } from '@tulipfarm/github/batches';
import { createGitHubBatchDecision } from '@tulipfarm/github/batch-approval';
import { requireDraftSources } from '@tulipfarm/agents/draft-sources';
import { registerGitHubBatches } from '../../api/dist/github-batches.js';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';

export async function tableWorkspaceFront({ adapter, auth, pool, runtime, db, ws, temporal, cleanup }) {
  const key = { keyId: 'table-test', key: randomBytes(32) };
  const old = { ...process.env };
  cleanup.push(() => {
    process.env = old;
  });
  Object.assign(process.env, {
    BETTER_AUTH_SECRET: randomUUID(),
    WORKSPACE_STORAGE_CAPABILITY: 'isolated-v1',
    WORKSPACE_RUNTIME_KEY_ID: key.keyId,
    WORKSPACE_RUNTIME_KEY: key.key.toString('hex'),
  });
  await db.platform.query('UPDATE app.workspace_storage SET runtime_credential=$2 WHERE workspace_id=$1', [
    ws.id,
    encryptCredential(db.login(ws), { workspaceId: ws.id, generation: 1, capability: 'runtime' }, key),
  ]);
  cleanup.push(() => adapter.close());
  adapter.register(
    async routes => {
      registerWorkspaces(routes, { auth, pool }, temporal);
      registerGovernance(routes, { auth, runtime, identity: pool, compatibility: commonCompatibility });
    },
    { prefix: '/v1' },
  );
  const front = await rustFront(adapter, db.connectionString);
  cleanup.push(front.close);
  return front.address;
}

export async function registerTableShellApi({ app, auth, pool, runtime, db, ws, workspaceId, userId, soulCommit }) {
  await db.platform.query(
    "UPDATE app.workspaces SET name='Acceptance support',slug='acceptance',created_by=$2,soul_commit=$3,soul_bucket='local-fixture',soul_key='unused',ready_at=clock_timestamp() WHERE id=$1",
    [workspaceId, userId, soulCommit],
  );
  app.get('/auth/get-session', async (request, reply) => {
    const session = await auth.api.getSession({ headers: new Headers(request.headers) });
    reply.header('Cache-Control', 'no-store');
    return session;
  });
  registerGovernance(app, { auth, runtime, identity: pool, compatibility: commonCompatibility });
  registerCredits(app, { auth, runtime });
  registerModelCatalog(app, { auth, runtime, compatibility: commonCompatibility });
  const github = createGitHubAccounts({ runtime, configuration: null, keyring: null });
  registerGitHubAccounts(app, auth, github, createGitHubReads({ runtime, accounts: github }));
  const batchOptions = { runtime, accounts: github, requireSources: requireDraftSources };
  registerGitHubBatches(app, {
    auth,
    batches: createGitHubBatches(batchOptions),
    decide: createGitHubBatchDecision({
      ...batchOptions,
      resolveConfirmationCredential: async () => db.login(ws, 'confirmation'),
    }),
  });
  const integrations = createGoogleWorkspaceService({
    runtime,
    keyring: { activeKeyId: 'fixture', keys: { fixture: 'a'.repeat(64) } },
  });
  registerGoogleOperations(app, {
    auth,
    runtime,
    operations: createGoogleOperations({ runtime, integrations }),
    approve: createGoogleApproval({ runtime, resolveConfirmationCredential: async () => db.login(ws, 'confirmation') }),
  });
}
