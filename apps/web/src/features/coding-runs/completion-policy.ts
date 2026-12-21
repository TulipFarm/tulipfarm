import type { CodingRunView } from '@tulipfarm/agents/coding-run-contracts';

export function completionPolicy(run: Pick<CodingRunView, 'pullRequest' | 'completion'>) {
  if (!run.pullRequest) return 'Nothing is pushed.';
  const start = 'The agent can push a branch and open a pull request.';
  switch (run.completion) {
    case 'ready':
      return `${start} It waits for checks and approval, not a merge.`;
    case 'merge':
      return `${start} It waits until GitHub confirms the merge. Approving this run does not grant merge permission.`;
    default:
      return `${start} It stops after opening the pull request.`;
  }
}
