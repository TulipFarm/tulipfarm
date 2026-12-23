import { canonicalJson } from '@tulipfarm/tables/canonical';
import { modelImageMediaTypes } from '@tulipfarm/media';
import { z } from 'zod';
import { agentDefinitionSchema, scopeSchema, taskMutationSchema } from './contracts.ts';
import { googleAgentToolCallSchema } from './google-tool-contracts.ts';
import { resolvedProceduresSchema } from './workspace-skill-contracts.ts';
import { resolveSelectedSkill, resolveSelectedSkills, skillSelectionsSchema } from './skills.ts';
import { mcpModelCatalogSchema, isMcpCall } from './mcp-contracts.ts';
import { validateMcpCall } from './mcp-catalog.ts';
import { agentRuntimeToolNames, taskDirectToolNames, withBrowserGrant } from './tool-capabilities.ts';
import { skillDefinitionRevision } from './skill-packages.ts';
import { nativeAgentTools, type NativeCall, type ResolvedCall } from './native-tools.ts';
import { frameworkCallSchema, readOnlyCall, type ToolName } from './tools.ts';
import { withKnowledgeRetrieveGrant } from './knowledge-tool-contracts.ts';

export const chatToolSchema = frameworkCallSchema;
export const taskReadTools = new Set<string>(taskDirectToolNames);
const modelToolSchema = z.strictObject({
  id: z.uuid().optional(),
  activity: z.string().trim().min(1).max(120),
  call: chatToolSchema,
});

export const modelDecisionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('answer'),
    text: z.string().min(1),
    incomplete: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal('tool'), text: z.string().min(1), call: chatToolSchema }),
  z.strictObject({
    kind: z.literal('tools'),
    text: z.string().min(1),
    calls: z.array(modelToolSchema).min(2).max(8),
  }),
  z.strictObject({ kind: z.literal('clarify'), text: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('propose'),
    text: z.string().min(1),
    calls: z.array(taskMutationSchema).min(1).max(50),
  }),
]);
export const taskFileContentSchema = z
  .array(
    z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('text'), text: z.string().min(1) }),
      z.strictObject({ type: z.literal('image'), mediaType: z.enum(modelImageMediaTypes), data: z.base64() }),
    ]),
  )
  .min(1);
export type TaskFileContent = z.infer<typeof taskFileContentSchema>;
export const agentModelInputSchema = z
  .strictObject({
    prompt: z.string().min(1),
    definition: agentDefinitionSchema,
    scope: scopeSchema,
    procedures: resolvedProceduresSchema.optional(),
    task: z.literal(true).optional(),
    runtime: z.literal('slackChannel').optional(),
    images: z.literal(true).optional(),
    permissionMode: z.enum(['auto', 'ask']).optional(),
    personalMemory: z
      .strictObject({
        content: z.string().refine(value => Array.from(value).length <= 16000),
        revision: z.number().int().nonnegative(),
      })
      .optional(),
    lessons: z
      .array(z.strictObject({ text: z.string().min(1).max(200) }))
      .max(20)
      .optional(),
    mcp: mcpModelCatalogSchema.optional(),
    files: taskFileContentSchema.optional(),
    taskFiles: z.literal(true).optional(),
    taskSecrets: z.literal(true).optional(),
    browser: z.literal(true).optional(),
    codingRuns: z.literal(true).optional(),
  })
  .superRefine((input, ctx) => {
    if ((input.files || input.taskFiles || input.taskSecrets || input.browser || input.codingRuns) && !input.task)
      ctx.addIssue({ code: 'custom', message: 'File content requires a member-owned private task' });
    if (input.task && input.runtime)
      ctx.addIssue({ code: 'custom', message: 'Task inputs cannot select a Slack channel runtime' });
    if (input.personalMemory && !input.task)
      ctx.addIssue({ code: 'custom', message: 'Personal memory requires a member-owned private task' });
    if (input.lessons && !input.task) ctx.addIssue({ code: 'custom', message: 'Learned lessons require a task run' });
    if (input.mcp && (!input.task || !input.definition.mcp?.length))
      ctx.addIssue({ code: 'custom', message: 'MCP catalogs require a named task with explicit permission slots' });
    const selections = input.definition.skills ?? [];
    if (input.procedures === undefined) {
      const parsedSelections = skillSelectionsSchema.safeParse(selections);
      if (!parsedSelections.success)
        ctx.addIssue({ code: 'custom', message: 'Workspace procedures must be resolved from the run' });
      else {
        const missing = parsedSelections.data.find(selection => !resolveSelectedSkill(selection));
        if (missing) ctx.addIssue({ code: 'custom', message: `Skill "${missing.id}" is unavailable` });
      }
    } else if (
      input.procedures.length !== selections.length ||
      selections.some(
        (selection, i) =>
          selection.id !== input.procedures?.[i]?.id || selection.revision !== input.procedures?.[i]?.revision,
      )
    ) {
      ctx.addIssue({ code: 'custom', message: 'Resolved procedures must match the exact selections' });
    } else {
      for (const procedure of input.procedures) {
        const slugSelection = skillSelectionsSchema.safeParse([{ id: procedure.id, revision: procedure.revision }]);
        const resolvedSlug = slugSelection.success ? resolveSelectedSkill(slugSelection.data[0]!) : undefined;
        const valid = slugSelection.success
          ? resolvedSlug !== undefined && canonicalJson(resolvedSlug) === canonicalJson(procedure)
          : skillDefinitionRevision({
              name: procedure.name,
              ...(procedure.description ? { description: procedure.description } : {}),
              instructions: procedure.instructions,
              ...(procedure.package ? { package: procedure.package } : {}),
              ...(procedure.sources ? { sources: procedure.sources } : {}),
            }) === procedure.revision ||
            (!procedure.package &&
              skillDefinitionRevision({
                name: procedure.name,
                instructions: procedure.instructions,
                ...(procedure.sources ? { sources: procedure.sources } : {}),
              }) === procedure.revision);
        if (!valid) ctx.addIssue({ code: 'custom', message: 'Procedure content does not match its revision' });
      }
    }
  });
export function modelProcedures(
  input: z.infer<typeof agentModelInputSchema>,
): z.infer<typeof resolvedProceduresSchema> {
  const parsed = agentModelInputSchema.parse(input);
  return parsed.procedures ?? resolveSelectedSkills(skillSelectionsSchema.parse(parsed.definition.skills ?? []));
}
export type AgentModel = (input: z.infer<typeof agentModelInputSchema>) => Promise<z.infer<typeof modelDecisionSchema>>;
type ModelInput = Parameters<AgentModel>[0];

export function modelNativeTools(input: ModelInput) {
  const runtimeTools = input.runtime ? new Set<string>(agentRuntimeToolNames[input.runtime]) : null;
  const allowed: ToolName[] = input.task
    ? input.definition.tools.filter(tool => taskReadTools.has(tool))
    : runtimeTools
      ? input.definition.tools.filter(tool => runtimeTools.has(tool))
      : [...input.definition.tools];
  if (!input.images) allowed.splice(0, allowed.length, ...allowed.filter(tool => tool !== 'images.generate'));
  if (!input.browser) allowed.splice(0, allowed.length, ...allowed.filter(tool => !tool.startsWith('browser.')));
  else if (allowed.includes('browser.act'))
    allowed.push('browser.handoff', 'browser.upload', ...(input.taskSecrets ? (['browser.signIn'] as const) : []));
  if (!input.codingRuns) allowed.splice(0, allowed.length, ...allowed.filter(tool => tool !== 'coding.run'));
  if (
    (input.definition.skills?.length ?? 0) > 0 &&
    !allowed.includes('skills.read') &&
    (!runtimeTools || runtimeTools.has('skills.read'))
  )
    allowed.push('skills.read');
  if (input.task && !allowed.includes('api.request')) allowed.push('api.request');
  if (input.task && input.taskFiles && !allowed.includes('files.read')) allowed.push('files.read');
  if (input.task && input.taskSecrets) {
    if (!allowed.includes('secrets.request')) allowed.push('secrets.request');
    if (!allowed.includes('secrets.list')) allowed.push('secrets.list');
  }
  return nativeAgentTools(allowed, input.mcp, input.task === true);
}

export type DecisionRejectionCode =
  | 'tool-not-admitted'
  | 'mcp-origin-denied'
  | 'invalid-tool-call'
  | 'parallel-write'
  | 'tool-limit'
  | 'invalid-decision';

export type DecisionRejectionInfo = {
  code: DecisionRejectionCode;
  detail?: string;
  issues?: string[];
};

const decisionRejectionCodes = new Set<string>([
  'tool-not-admitted',
  'mcp-origin-denied',
  'invalid-tool-call',
  'parallel-write',
  'tool-limit',
  'invalid-decision',
]);

export class DecisionParseError extends Error {
  readonly code: DecisionRejectionCode;
  readonly detail?: string;
  readonly issues?: string[];
  constructor(code: DecisionRejectionCode, detail?: string, issues?: string[]) {
    super(code);
    this.code = code;
    if (detail) this.detail = detail;
    if (issues?.length) this.issues = issues;
  }
}

function compactDetail(value: string) {
  return value.replace(/\s+/gu, ' ').trim().slice(0, 2000);
}

export function decisionRejectionFromError(error: unknown): DecisionRejectionInfo {
  if (error instanceof DecisionParseError) {
    return {
      code: error.code,
      ...(error.detail ? { detail: error.detail } : {}),
      ...(error.issues?.length ? { issues: error.issues } : {}),
    };
  }
  if (error instanceof z.ZodError) {
    const issues = error.issues.slice(0, 12).map(issue => `${issue.path.join('.') || '_'}:${issue.code}`);
    return {
      code: 'invalid-decision',
      detail: compactDetail(`Invalid decision shape: ${issues.join(', ')}`),
      issues,
    };
  }
  if (error instanceof Error && decisionRejectionCodes.has(error.message)) {
    return { code: error.message as DecisionRejectionCode };
  }
  return { code: 'invalid-decision' };
}

export function parseNativeAgentDecision(
  value: { text: string; calls: NativeCall[] },
  input: ModelInput,
  catalog = modelNativeTools(input),
) {
  if (!value.calls.length) return parseModelDecision({ kind: 'answer', text: value.text }, input);
  if (value.calls.length > 8)
    throw new DecisionParseError('tool-limit', `Made ${value.calls.length} tool calls in one step.`, [
      `calls:${value.calls.length}`,
    ]);
  const resolved = value.calls.map(call => ({ name: call.name, result: catalog.resolve(call) }));
  const invalid = resolved.filter(
    (entry): entry is { name: string; result: Extract<ResolvedCall, { ok: false }> } => !entry.result.ok,
  );
  if (invalid.length) {
    const detail = compactDetail(invalid.map(entry => `${entry.name}: ${entry.result.error}`).join('; '));
    const issues = invalid
      .flatMap(entry =>
        entry.result.issues?.length
          ? entry.result.issues.map(issue => `${entry.name}:${issue.path.join('.') || '_'}:${issue.code}`)
          : [`${entry.name}:invalid`],
      )
      .slice(0, 12);
    throw new DecisionParseError('invalid-tool-call', detail, issues);
  }
  const calls = resolved.flatMap(entry =>
    entry.result.ok ? [{ activity: entry.result.activity, call: entry.result.call }] : [],
  );
  if (calls.length > 1 && calls.some(item => !readOnlyCall(item.call))) {
    const tools = [...new Set(calls.map(item => item.call.tool))];
    throw new DecisionParseError(
      'parallel-write',
      compactDetail(`Combined ${tools.join(', ')} in one step.`),
      tools.slice(0, 12),
    );
  }
  const text = value.text.trim() || calls.map(item => item.activity).join('\n');
  return parseModelDecision(
    calls.length === 1 ? { kind: 'tool', text, call: calls[0]?.call } : { kind: 'tools', text, calls },
    input,
  );
}

export function parseModelDecision(value: unknown, input: Parameters<AgentModel>[0]) {
  const decision = modelDecisionSchema.parse(value);
  const calls =
    decision.kind === 'tool' ? [decision.call] : decision.kind === 'tools' ? decision.calls.map(item => item.call) : [];
  for (const call of calls) {
    if (isMcpCall(call)) {
      if (!input.task || !input.definition.mcp?.length) throw new Error('mcp-origin-denied');
      validateMcpCall(call, input.mcp);
    } else {
      if (call.tool.startsWith('google.')) googleAgentToolCallSchema.parse(call);
      const runtimeTools = input.task
        ? taskReadTools
        : input.runtime
          ? new Set<string>(agentRuntimeToolNames[input.runtime])
          : null;
      const grantedTools = new Set<string>(withBrowserGrant(withKnowledgeRetrieveGrant(input.definition.tools)));
      if (call.tool === 'api.request' || call.tool === 'files.read') {
        if (input.task && (call.tool === 'api.request' || input.taskFiles)) continue;
        if (!grantedTools.has(call.tool)) throw new Error('tool-not-admitted');
        continue;
      }
      if (call.tool === 'secrets.request' || call.tool === 'secrets.list') {
        if (input.task && input.taskSecrets) continue;
        if (!grantedTools.has(call.tool)) throw new Error('tool-not-admitted');
        continue;
      }
      const automaticSkillRead = call.tool === 'skills.read' && (input.definition.skills?.length ?? 0) > 0;
      if (automaticSkillRead && call.revision === undefined)
        call.revision = input.definition.skills?.find(selection => selection.id === call.skillId)?.revision;
      if (
        (!grantedTools.has(call.tool) && !automaticSkillRead) ||
        (call.tool.startsWith('browser.') && !input.browser) ||
        (runtimeTools && !withBrowserGrant([...runtimeTools]).includes(call.tool))
      )
        throw new Error('tool-not-admitted');
      if (call.tool === 'skills.read') {
        const id = call.skillId;
        const selected = input.definition.skills?.find(selection => selection.id === id);
        if (automaticSkillRead && (!selected || selected.revision !== call.revision))
          throw new Error('tool-not-admitted');
        if (z.uuid().safeParse(id).success && (!selected || selected.revision !== call.revision))
          throw new Error('tool-not-admitted');
        if (selected && call.revision !== undefined && selected.revision !== call.revision)
          throw new Error('tool-not-admitted');
        if (z.uuid().safeParse(id).success && !/^[a-f0-9]{64}$/.test(call.revision ?? ''))
          throw new Error('tool-not-admitted');
      }
    }
  }
  if (
    decision.kind === 'propose' &&
    (!input.task || decision.calls.some(call => !input.definition.tools.includes(call.tool)))
  )
    throw new Error('tool-not-admitted');
  return decision;
}
export class ModelUnavailable extends Error {
  readonly status: number | null;
  constructor(status: number | null) {
    super('Model decision unavailable');
    this.status = status;
  }
}
