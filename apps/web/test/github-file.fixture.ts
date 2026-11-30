import assert from 'node:assert/strict';
import { githubChatFixture } from './github-read.fixture.ts';
import { fileProviderFixture } from '../../../packages/github/test/file-provider-fixture.mjs';
import { createGitHubAccounts } from '@tulipfarm/github';
import { createGitHubBatches } from '@tulipfarm/github/batches';
import { createGitHubBatchDecision } from '@tulipfarm/github/batch-approval';
import { requireDraftSources } from '@tulipfarm/agents/draft-sources';

export async function githubFileFixture(configuration?: Parameters<typeof githubChatFixture>[0]) {
  const nativeFetch = globalThis.fetch;
  const f = await githubChatFixture(configuration);
  const accountId = await f.connect(123);
  const chatId = await f.chat();
  await f.db.platform.query(
    `UPDATE ${f.table('tf_github_accounts')} SET scopes=ARRAY['repo','read:user','workflow'] WHERE id=$1`,
    [accountId],
  );
  await f.reads.select(f.one.id, f.member.userId, chatId, { accountId, expectedVersion: 0 });
  const provider = await fileProviderFixture(nativeFetch);
  f.setProvider(provider.fetcher);
  const accounts = createGitHubAccounts({ runtime: f.runtime, configuration: f.configuration, keyring: f.keyring });
  const options = { runtime: f.runtime, accounts, requireSources: requireDraftSources };
  const batches = createGitHubBatches(options);
  const decide = createGitHubBatchDecision({
    ...options,
    resolveConfirmationCredential: async () => f.db.login(f.one, 'confirmation'),
  });
  const args = (batch: { snapshot: { id: string } }) => [f.one.id, f.member.userId, chatId, batch.snapshot.id] as const;
  return {
    ...f,
    ...provider,
    accountId,
    chatId,
    options,
    batches,
    async propose(actions: unknown[], sources: unknown[] = []) {
      f.decide(
        [
          ...sources.map(operation => ({ tool: 'github.personal.read', operation })),
          { tool: 'github.personal.propose', actions },
        ],
        'Review the exact file changes.',
      );
      assert.equal((await f.send(chatId, `Prepare files ${Date.now()}.`)).status, 'completed');
      const batch = (await batches.list(f.one.id, f.member.userId, chatId)).batches[0];
      assert.ok(batch?.snapshot);
      return batch;
    },
    approve: (batch: { snapshot: { id: string }; digest: string }) =>
      decide(...args(batch), { digest: batch.digest, decision: 'approve' }),
    execute: (batch: { snapshot: { id: string } }) => batches.execute(...args(batch)),
    read: (batch: { snapshot: { id: string } }) => batches.read(...args(batch)),
    status: (batch: { snapshot: { id: string } }) => batches.status(...args(batch)),
    reconcile: (batch: { snapshot: { id: string } }) => batches.reconcile(...args(batch)),
    reconcileStatus: (batch: { snapshot: { id: string } }) => batches.reconcileStatus(...args(batch)),
    async worker(batch: { snapshot: { id: string } }) {
      f.decide([{ tool: 'github.personal.execute', batchId: batch.snapshot.id }], 'Checked the approved file changes.');
      return f.send(chatId, `Execute files ${Date.now()}.`);
    },
    async close() {
      await provider.close();
      await f.close();
    },
  };
}
