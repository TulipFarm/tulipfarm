import { z } from 'zod';

export const codingAgents = ['claude-code', 'codex', 'copilot', 'pi'] as const;
export type CodingAgent = (typeof codingAgents)[number];
export const codingAgentLabels: Record<CodingAgent, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  copilot: 'Copilot CLI',
  pi: 'Pi',
};

export const codingModelSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:/-]+$/, 'Expected a model ID')
  .refine(value => !value.startsWith('-'), 'Expected a model ID');

const branchSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9._/-]+$/)
  .refine(
    value =>
      !value.startsWith('-') &&
      !value.startsWith('/') &&
      !value.endsWith('/') &&
      !value.endsWith('.lock') &&
      !value.includes('..') &&
      !value.includes('//'),
    'Expected a branch name',
  );

export const codingCompletionSchema = z.enum(['open', 'ready', 'merge']);
export const codingRunCallSchema = z
  .strictObject({
    tool: z.literal('coding.run'),
    repository: z
      .string()
      .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/)
      .refine(value => !['.', '..'].includes(value.split('/')[1]!), 'Expected owner/name')
      .describe('GitHub repository as owner/name.'),
    task: z.string().trim().min(1).describe('What the coding agent should do, in full.'),
    agent: z
      .enum(codingAgents)
      .optional()
      .describe(
        "Only when the person names a coding agent. claude-code runs on Claude, codex on ChatGPT, copilot on GitHub Copilot, and pi on workspace models and API keys. Omit to use the person's default or the workspace default coding model.",
      ),
    model: codingModelSchema
      .optional()
      .describe(
        'Only when the person names a model. A model ID from agents.context or one the coding agent accepts. Omit to use the default coding model.',
      ),
    branch: branchSchema.optional().describe('Branch to start from. Defaults to the repository default branch.'),
    githubAccount: z
      .string()
      .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/)
      .optional()
      .describe(
        "Login of one of the person's own GitHub accounts to clone with. Omit to use their first account turned on for coding.",
      ),
    githubSecret: z
      .uuid()
      .optional()
      .describe(
        'Optional saved secret ID (UUID from secrets.list or secrets.request, allowed for github.com and api.github.com) used to clone, fork and open pull requests, especially on third-party public repositories where the GitHub App is not installed.',
      ),
    pullRequest: z
      .boolean()
      .optional()
      .describe(
        'When true, commits changes to a new branch (forking the repository automatically if the account lacks direct push access) and opens a pull request.',
      ),
    completion: codingCompletionSchema
      .optional()
      .describe(
        'Only with pullRequest. Open stops after creation. Ready waits for checks and approval. Merge waits for GitHub to confirm the merge. This does not grant permission to merge.',
      ),
    title: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .optional()
      .describe('Optional pull request title when pullRequest is true. Defaults to the first line of task.'),
  })
  .refine(call => !call.completion || call.pullRequest === true, 'Completion requires a pull request');
export type CodingRunCall = z.infer<typeof codingRunCallSchema>;
export type ResolvedCodingRunCall = CodingRunCall & { agent: CodingAgent };

export const taskCodingRunResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('plan-required'), message: z.string() }),
  z.strictObject({ status: z.literal('github-account-required'), instruction: z.string() }),
  z.strictObject({ status: z.literal('plan-changed'), message: z.string() }),
  z.strictObject({
    status: z.enum([
      'completed',
      'failed',
      'timed-out',
      'cancelled',
      'clone-failed',
      'push-failed',
      'pull-request-failed',
    ]),
    exitCode: z.number().int().optional(),
    message: z.string(),
    files: z.array(z.string()),
    diff: z.string(),
    diffTruncated: z.boolean(),
    branch: z.string().max(255).nullable().optional(),
    pullRequest: z
      .strictObject({
        number: z.number().int().positive(),
        url: z.string().max(2048),
        headSha: z
          .string()
          .regex(/^[a-f0-9]{40}$/)
          .optional(),
        repositoryId: z.number().int().positive().optional(),
        pullRequestId: z.number().int().positive().optional(),
      })
      .nullable()
      .optional(),
    log: z.string().optional(),
  }),
]);
export type TaskCodingRunResult = z.infer<typeof taskCodingRunResultSchema>;

export const CODING_RUN_APPROVAL_MS = 24 * 60 * 60 * 1000;

export const codingRunStatuses = [
  'awaiting-approval',
  'denied',
  'expired',
  'approved',
  'running',
  'finished',
  'interrupted',
] as const;
export type CodingRunStatus = (typeof codingRunStatuses)[number];

export const codingRunViewSchema = z.strictObject({
  id: z.uuid(),
  conversationId: z.uuid(),
  agent: z.enum(codingAgents),
  model: z.string().nullable().default(null),
  repository: z.string(),
  branch: z.string().nullable(),
  task: z.string(),
  digest: z.string(),
  ownPlan: z.boolean(),
  githubLogin: z.string().nullable(),
  pullRequest: z.boolean().default(false),
  completion: codingCompletionSchema.optional(),
  title: z.string().nullable().default(null),
  status: z.enum(codingRunStatuses),
  expiresAt: z.string(),
  outcome: z.string().nullable(),
});
export type CodingRunView = z.infer<typeof codingRunViewSchema>;

export const codingRunDecisionSchema = z.strictObject({
  commandId: z.uuid(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(['approve', 'deny']),
});
export type CodingRunDecision = z.infer<typeof codingRunDecisionSchema>;
