import { z } from 'zod';

const providerId = z.string().regex(/^[1-9][0-9]{0,19}$/);
const scope = z.strictObject({
  agentId: z.uuid(),
  repositoryId: providerId,
  identityId: providerId,
  revision: z.string().regex(/^[a-f0-9]{64}$/),
});
export const repositoryActions = ['repair', 'review', 'resolve', 'approve', 'merge'] as const;
const selection = z.strictObject({ actions: z.array(z.enum(repositoryActions)).max(repositoryActions.length) });
export type RepositoryScope = z.infer<typeof scope>;
export type RepositoryAction = (typeof repositoryActions)[number];

function path(target: RepositoryScope) {
  const { agentId, repositoryId, identityId, revision } = scope.parse(target);
  return `/${agentId}/repository-grants/${repositoryId}/${identityId}/${revision}`;
}

export function repositoryGrantClient(
  request: (path: string, method: string, body?: unknown, signal?: AbortSignal) => Promise<unknown>,
) {
  return {
    read: async (target: RepositoryScope, signal: AbortSignal) =>
      selection.parse(await request(path(target), 'GET', undefined, signal)).actions,
    replace: async (target: RepositoryScope, actions: RepositoryAction[]) =>
      z.object({ saved: z.literal(true) }).parse(await request(path(target), 'PUT', selection.parse({ actions }))),
  };
}
