import { z } from 'zod';

export const codingAgents = ['claude-code', 'codex', 'copilot'] as const;
export type CodingAgent = (typeof codingAgents)[number];
export const codingAgentLabels: Record<CodingAgent, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  copilot: 'Copilot CLI',
};

/** Optional model ID passed via `--model` to Claude Code, Codex, or Copilot CLI. */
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

export const codingRunCallSchema = z.strictObject({
  tool: z.literal('coding.run'),
  repository: z
    .string()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/)
    .refine(value => !['.', '..'].includes(value.split('/')[1]!), 'Expected owner/name')
    .describe('GitHub repository as owner/name.'),
  task: z.string().trim().min(1).max(16000).describe('What the coding agent should do, in full.'),
  agent: z.enum(codingAgents).describe('claude-code runs on Claude, codex on ChatGPT and copilot on GitHub Copilot.'),
  model: codingModelSchema
    .optional()
    .describe('Model ID passed to the coding agent CLI via --model. Omit to use the CLI default.'),
  branch: branchSchema.optional().describe('Branch to start from. Defaults to the repository default branch.'),
  githubAccount: z
    .string()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/)
    .optional()
    .describe(
      "Login of one of the person's own GitHub accounts to clone with. Omit to use their first account turned on for coding.",
    ),
});
export type CodingRunCall = z.infer<typeof codingRunCallSchema>;

/** A saved-agent task's `coding.run` result stored on `tf_agent_tool_calls.result`. */
export const taskCodingRunResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('plan-required'), message: z.string() }),
  z.strictObject({ status: z.literal('github-account-required'), instruction: z.string() }),
  z.strictObject({ status: z.literal('plan-changed'), message: z.string() }),
  z.strictObject({
    status: z.enum(['completed', 'failed', 'timed-out', 'cancelled', 'clone-failed']),
    exitCode: z.number().int().optional(),
    message: z.string(),
    files: z.array(z.string()),
    diff: z.string(),
    diffTruncated: z.boolean(),
    log: z.string().optional(),
  }),
]);
export type TaskCodingRunResult = z.infer<typeof taskCodingRunResultSchema>;

/** How long a run waits for its member's decision before it expires. */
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

/** A run as its member reviews it. Nobody else can read it. */
export const codingRunViewSchema = z.strictObject({
  id: z.uuid(),
  conversationId: z.uuid(),
  agent: z.enum(codingAgents),
  model: z.string().nullable().default(null),
  repository: z.string(),
  branch: z.string().nullable(),
  task: z.string(),
  digest: z.string(),
  /** Whether the run uses the member's own plan rather than one shared with them. */
  ownPlan: z.boolean(),
  /** Login of the member's GitHub account the run clones with; null for runs proposed before it was stored. */
  githubLogin: z.string().nullable(),
  status: z.enum(codingRunStatuses),
  expiresAt: z.string(),
  /** How a finished run ended, such as `completed` or `timed-out`. */
  outcome: z.string().nullable(),
});
export type CodingRunView = z.infer<typeof codingRunViewSchema>;

export const codingRunDecisionSchema = z.strictObject({
  commandId: z.uuid(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(['approve', 'deny']),
});
export type CodingRunDecision = z.infer<typeof codingRunDecisionSchema>;
