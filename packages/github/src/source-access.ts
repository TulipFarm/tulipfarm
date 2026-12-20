import { z } from 'zod';
import { githubReadSchema, type GitHubRead } from './read-contracts.ts';

export function searchAccessTargets(operation: GitHubRead, data: unknown): GitHubRead[] | undefined {
  if (!['repository.list', 'repository.search', 'issue.search', 'pull.search', 'file.search'].includes(operation.kind))
    return undefined;
  const parsed = z
    .object({
      items: z
        .array(
          z
            .object({
              url: z.url(),
              repository: z.object({ full_name: z.string() }).passthrough().optional(),
            })
            .passthrough(),
        )
        .max(30),
    })
    .safeParse(data);
  if (!parsed.success) return undefined;
  const targets: GitHubRead[] = [];
  for (const item of parsed.data.items) {
    const url = new URL(item.url);
    if (url.origin !== 'https://api.github.com' || url.hash) return undefined;
    let owner: string | undefined;
    let repo: string | undefined;
    let family: string | undefined;
    let number: string | undefined;
    let path: string | undefined;
    const match = /^\/repos\/([^/]+)\/([^/]+)(?:\/(issues|pulls)\/(\d+)|\/contents\/(.+))?$/.exec(url.pathname);
    if (match) {
      [, owner, repo, family, number, path] = match;
    } else if (operation.kind === 'file.search') {
      const repoIdMatch = /^\/repositories\/\d+\/contents\/(.+)$/.exec(url.pathname);
      const parts = item.repository?.full_name.split('/');
      if (!repoIdMatch || parts?.length !== 2 || !parts[0] || !parts[1]) return undefined;
      [owner, repo] = parts;
      path = repoIdMatch[1];
    } else {
      return undefined;
    }
    let decodedPath: string | undefined;
    if (path) {
      try {
        decodedPath = decodeURIComponent(path);
      } catch {
        return undefined;
      }
    }
    const target = githubReadSchema.safeParse(
      (operation.kind === 'repository.search' || operation.kind === 'repository.list') && !family && !decodedPath
        ? { kind: 'repository.read', owner, repo }
        : (operation.kind === 'issue.search' || operation.kind === 'pull.search') && family
          ? { kind: family === 'pulls' ? 'pull.read' : 'issue.read', owner, repo, number: Number(number) }
          : operation.kind === 'file.search' && decodedPath
            ? {
                kind: 'file.read',
                owner,
                repo,
                path: decodedPath,
                ...(url.searchParams.has('ref') ? { ref: url.searchParams.get('ref') } : {}),
              }
            : null,
    );
    if (!target.success) return undefined;
    targets.push(target.data);
  }
  return targets;
}

export function hasFixedAccessTarget(operation: GitHubRead) {
  return 'repo' in operation || operation.kind === 'project.read' || operation.kind === 'project.fields';
}
