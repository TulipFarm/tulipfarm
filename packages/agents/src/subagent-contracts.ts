import { createHash } from 'node:crypto';
import { z } from 'zod';

export const subagentLimits = {
  children: 5,
  depth: 3,
  defaultSeconds: 180,
  minimumSeconds: 30,
  maximumSeconds: 300,
  helperToolCalls: 16,
  savedAgentCredits: 25,
} as const;

export const helperToolNames = [
  'web.search',
  'web.fetch',
  'google.read',
  'github.issue.read',
  'github.personal.read',
  'atlassian.read',
  'tables.list',
  'tables.definitions',
  'schema.inspect',
  'rows.get',
  'rows.list',
  'rows.summarize',
  'rows.classify',
  'rows.page',
  'agents.list',
  'agents.read',
  'skills.list',
  'skills.read',
] as const;
export type HelperToolName = (typeof helperToolNames)[number];

const savedSubagentSchema = z.strictObject({
  kind: z.literal('saved'),
  agentId: z.uuid().describe('An activated saved agent from agents.list.'),
  activationId: z.uuid().optional(),
  role: z.string().trim().min(1).max(80).describe('A short role shown to the user, such as "Market researcher".'),
  task: z.string().trim().min(1).max(8000).describe('A self-contained task with every detail the agent needs.'),
  credits: z.number().int().min(1).max(100).optional().describe('Most credits this agent may spend.'),
});
const helperSubagentSchema = z.strictObject({
  kind: z.literal('helper'),
  name: z.string().trim().min(1).max(60).describe('A short name, such as "Pricing scout".'),
  role: z.string().trim().min(1).max(80).describe('A short role shown to the user, such as "Researcher".'),
  task: z.string().trim().min(1).max(8000).describe('A self-contained task with every detail the helper needs.'),
  instructions: z
    .string()
    .trim()
    .max(4000)
    .optional()
    .describe('How the helper should work and what its report must contain.'),
  tools: z
    .array(z.enum(helperToolNames))
    .min(1)
    .max(helperToolNames.length)
    .describe('Only the read-only tools this helper needs.'),
});
export const subagentSpecSchema = z.discriminatedUnion('kind', [savedSubagentSchema, helperSubagentSchema]);
export type SubagentSpec = z.infer<typeof subagentSpecSchema>;

export const delegateCallSchema = z.strictObject({
  tool: z.literal('agents.delegate'),
  agents: z.array(subagentSpecSchema).min(1).max(subagentLimits.children),
  timeLimitSeconds: z
    .number()
    .int()
    .min(subagentLimits.minimumSeconds)
    .max(subagentLimits.maximumSeconds)
    .optional()
    .describe('Per-agent time limit. Agents still running then stop and return partial output.'),
});
export type DelegateCall = z.infer<typeof delegateCallSchema>;

export const subagentOutcomeSchema = z.enum(['done', 'failed', 'timed-out', 'stopped']);
export type SubagentOutcome = z.infer<typeof subagentOutcomeSchema>;

export function delegatedRequestId(callId: string, index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= subagentLimits.children) throw new RangeError('subagent-index');
  const hex = createHash('sha256').update(`agents.delegate:${callId}:${index}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
