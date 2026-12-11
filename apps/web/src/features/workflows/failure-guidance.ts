import { z } from 'zod';

export type FailureDirectAction = {
  label: string;
  target: 'coding-accounts' | 'secrets' | 'integrations';
};

export type WorkflowFailureGuidance = {
  headline: string;
  explanation: string;
  directAction?: FailureDirectAction;
};

const guidanceByError: Record<string, WorkflowFailureGuidance> = {
  'coding-push-failed': {
    headline: 'GitHub blocked pushing the branch',
    explanation:
      'GitHub rejected pushing or forking. Forking and opening pull requests on third-party public repositories requires a classic GitHub Personal Access Token (ghp_...) with public_repo scope saved in Secrets and selected on the coding step (fine-grained tokens and GitHub App tokens cannot fork third-party repos).',
    directAction: { label: 'Configure GitHub token', target: 'coding-accounts' },
  },
  'coding-pull-request-failed': {
    headline: 'Pull request could not be opened',
    explanation:
      'The coding step pushed changes or tried to open a pull request, but GitHub rejected the request. Check repository permissions or attach a Personal Access Token secret on the coding step.',
    directAction: { label: 'Configure GitHub token', target: 'coding-accounts' },
  },
  'coding-github-secret-unavailable': {
    headline: 'GitHub token secret unavailable',
    explanation:
      'The Personal Access Token secret configured on this coding step is missing or no longer accessible. Create or pick a valid GitHub token secret.',
    directAction: { label: 'Configure GitHub token', target: 'coding-accounts' },
  },
  'coding-no-github-account': {
    headline: 'No GitHub account connected for coding',
    explanation: 'This coding step needs a connected GitHub account with Coding enabled, or a GitHub token secret.',
    directAction: { label: 'Connect GitHub', target: 'integrations' },
  },
  'coding-no-account': {
    headline: 'No coding model account available',
    explanation: 'No connected coding plan account (Claude, Codex, or Copilot) is enabled for coding steps.',
    directAction: { label: 'Configure coding accounts', target: 'coding-accounts' },
  },
  'coding-clone-failed': {
    headline: 'Repository could not be cloned',
    explanation:
      'The coding step could not clone the target repository. Check that the repository exists and the connected GitHub account or token has read access.',
    directAction: { label: 'Configure GitHub token', target: 'coding-accounts' },
  },
  'coding-repository-invalid': {
    headline: 'Invalid repository name',
    explanation: 'The coding step received an invalid repository value. Use owner/repo format.',
  },
  'coding-host-unavailable': {
    headline: 'Coding sandbox unavailable',
    explanation: 'The coding sandbox environment could not be reached. Retry the run or check the coding host.',
  },
  'table-input-invalid': {
    headline: 'Invalid table input',
    explanation:
      'A table step received missing or invalid input. Check the input fields and their types in Input JSON, then run the workflow again.',
  },
  'missing-value': {
    headline: 'Required input value missing',
    explanation:
      'A value needed by a step is missing. Fill in the run input, or correct the step mapping, then run the workflow again.',
  },
  'wait-until-invalid': {
    headline: 'Invalid wait timestamp',
    explanation: 'The wait step needs a valid date or date and time. Correct its input, then run the workflow again.',
  },
  'slack-app-not-in-channel': {
    headline: 'TulipFarm app not in Slack channel',
    explanation:
      'Slack message not sent: the TulipFarm app is not in this Slack channel. Add the app to the channel, then run the workflow again.',
  },
  'slack-requester-not-in-channel': {
    headline: 'Workflow runner not in Slack channel',
    explanation:
      'Slack message not sent: the person this workflow runs as is not in this Slack channel. They need to join it, then run the workflow again.',
  },
  'slack-account-not-linked': {
    headline: 'Slack account not linked',
    explanation:
      'Slack message not sent: the person this workflow runs as needs to connect or reconnect their Slack account. Then run the workflow again.',
    directAction: { label: 'Open integrations', target: 'integrations' },
  },
  'slack-destination-unavailable': {
    headline: 'Slack destination unavailable',
    explanation:
      "Slack message not sent: this channel is no longer a Slack destination. Add it again in Agents, on an agent's Execution tab under Slack destinations, then run the workflow again.",
  },
};

export function workflowFailureGuidance(
  error: string | null | undefined,
  stepMessage?: string | null,
): WorkflowFailureGuidance | null {
  if (!error) return null;
  if (
    (error === 'coding-push-failed' || error === 'coding-pull-request-failed') &&
    stepMessage &&
    /personal access token|fine-grained/i.test(stepMessage)
  ) {
    return {
      headline: 'GitHub Personal Access Token lacks fork permission',
      explanation:
        'The configured GitHub Personal Access Token cannot fork or open pull requests on third-party public repositories. Use a classic Personal Access Token (ghp_...) with the public_repo scope — fine-grained tokens cannot fork third-party repos.',
      directAction: { label: 'Configure GitHub token', target: 'coding-accounts' },
    };
  }
  return Object.hasOwn(guidanceByError, error) ? guidanceByError[error]! : null;
}

const codingStepMessageSchema = z.object({
  result: z.object({
    kind: z.literal('failed'),
    message: z.string().min(1),
  }),
});

export function extractStepFailureMessage(output: unknown): string | null {
  const parsed = codingStepMessageSchema.safeParse(output);
  return parsed.success ? parsed.data.result.message : null;
}

const githubTokenErrors = new Set([
  'coding-push-failed',
  'coding-pull-request-failed',
  'coding-github-secret-unavailable',
  'coding-no-github-account',
  'coding-clone-failed',
]);

export function fixWorkflowPrompt(input: {
  workflowId: string;
  workflowName?: string | undefined;
  runId?: string | undefined;
  error?: string | undefined;
  stepId?: string | undefined;
  message?: string | undefined;
}) {
  const details = [
    `workflow ${input.workflowName ? `"${input.workflowName}" (${input.workflowId})` : input.workflowId}`,
    ...(input.runId ? [`failed run ${input.runId}`] : []),
    ...(input.stepId ? [`step "${input.stepId}"`] : []),
    ...(input.error ? [`error "${input.error}"`] : []),
  ].join(', ');
  const extra = input.message ? ` Reported error detail: ${input.message}` : '';
  if (input.error && githubTokenErrors.has(input.error)) {
    return `Help me fix ${details}.${extra} Read the workflow definition first. If this coding step needs a GitHub Personal Access Token (for example to fork or open pull requests on a third-party repository), read skills.read(browser-setup) and do NOT reuse the failing token or send manual instructions — open the pre-filled classic token page using browser.act with action {"action":"navigate","url":"https://github.com/settings/tokens/new?scopes=public_repo&description=TulipFarm"} in the live browser panel first (it must be a classic ghp_ token with public_repo scope, NOT a fine-grained token). If GitHub asks for sign-in, call browser.handoff (setting reason and signIn: "github.com") and STOP your turn to wait for me to finish signing in — do NOT call secrets.request in the same turn as a sign-in handoff. Once I am signed in and ready to generate the token, call secrets.request with placement {"kind":"bearer"} and requireNew: true on the field so I can copy and paste the new token alongside the chat. After I provide the token, attach it as githubSecret on the coding step, update and activate the workflow immediately, confirm that the past failed run is automatically recovering from its last completed step, and ask if I want to share the saved secret with my team or workspace.`;
  }
  return `Help me diagnose and fix ${details}.${extra} Inspect the workflow and the failed run, explain clearly why it failed, and walk me through the fix. If creating or replacing a token, API key, webhook, or provider setting is needed, read skills.read(browser-setup) and do NOT send manual instructions — open the setup page in the live browser panel first using browser.act; if sign-in is required, call browser.handoff(signIn) and wait for me to finish signing in before calling secrets.request (do NOT call secrets.request in the same turn as a sign-in handoff). Once signed in, call secrets.request (always setting placement for the provider, and requireNew: true when replacing an existing token), then ask after setup if I want to share the saved secret; otherwise update and activate the workflow immediately and confirm that the past failed run is automatically recovering from its last completed step.`;
}

export function fixTaskPrompt(taskId: string) {
  return `Help me diagnose and fix failed agent task ${taskId}. Check why it failed, explain the root cause clearly, and guide me through whatever setup, permission, or secret is needed. If creating a token, API key, or provider setting is needed, read skills.read(browser-setup) and start browser-assisted setup in the live browser panel first before calling secrets.request.`;
}
