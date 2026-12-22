import { z } from 'zod';

type MergeTarget = { repositoryId: number; pullRequestId: number; number: number; headSha: string };
type MergeMethod = 'squash' | 'merge' | 'rebase';
export type MergeProvider = {
  readRepository(): Promise<unknown>;
  readPull(): Promise<unknown>;
  claimOnce(target: Readonly<MergeTarget>): Promise<boolean>;
  merge(body: { sha: string; merge_method: MergeMethod }): Promise<unknown>;
};

const repository = z.object({
  id: z.int(),
  allow_squash_merge: z.boolean().optional(),
  allow_merge_commit: z.boolean().optional(),
  allow_rebase_merge: z.boolean().optional(),
});

function methodFor(value: unknown, repositoryId: number): MergeMethod | undefined {
  const repo = repository.safeParse(value);
  if (!repo.success || repo.data.id !== repositoryId) return;
  if (repo.data.allow_squash_merge) return 'squash';
  if (repo.data.allow_merge_commit) return 'merge';
  if (repo.data.allow_rebase_merge) return 'rebase';
}

export async function verifiedMerge(target: MergeTarget, allowed: () => Promise<boolean>, provider: MergeProvider) {
  const blocked = { status: 'blocked' } as const;
  const uncertain = { status: 'uncertain' } as const;
  if (!(await allowed())) return blocked;
  const pull = z.object({
    id: z.literal(target.pullRequestId),
    number: z.literal(target.number),
    base: z.object({ repo: z.object({ id: z.literal(target.repositoryId) }) }),
    head: z.object({ sha: z.literal(target.headSha) }),
  });
  const merged = pull.extend({
    state: z.literal('closed'),
    merged: z.literal(true),
    merge_commit_sha: z.string().regex(/^[a-f0-9]{40}$/),
  });
  function evidence(value: unknown) {
    const result = merged.safeParse(value);
    if (result.success)
      return { status: 'merged', headSha: target.headSha, mergeSha: result.data.merge_commit_sha } as const;
  }

  const before = await provider.readPull();
  const existing = evidence(before);
  if (existing) return existing;
  const ready = pull.extend({
    state: z.literal('open'),
    merged: z.literal(false),
    draft: z.literal(false),
    mergeable: z.literal(true),
    mergeable_state: z.literal('clean'),
  });
  if (!ready.safeParse(before).success) return blocked;
  const method = methodFor(await provider.readRepository(), target.repositoryId);
  if (!method) return blocked;
  if ((await provider.claimOnce({ ...target })) !== true) return uncertain;
  if (!(await allowed())) return blocked;
  const readback = async () => {
    try {
      return evidence(await provider.readPull()) ?? uncertain;
    } catch {
      return uncertain;
    }
  };
  try {
    await provider.merge({ sha: target.headSha, merge_method: method });
  } catch {
    return readback();
  }
  return readback();
}
