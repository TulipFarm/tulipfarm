import type { RunFacts } from './run-facts-contracts.ts';
import { defaultAssistantName } from '@tulipfarm/conversations/bud-contracts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { modelImageLimits, reasoningRequestFields } from '@tulipfarm/config';
import { log, type ResponseRejection } from '@tulipfarm/observability';
import { type ReviewCardReference, type ReviewCardState } from '@tulipfarm/conversations/results';
import { type RowReviewTurn } from './row-review-request.ts';
import { withoutTrailingControlMarker } from '@tulipfarm/conversations/reply-text';
import { toolNameSchema } from './tool-capabilities.ts';
import {
  agentInstructionsPrompt,
  getSystemPrompt,
  projectInstructionsPrompt,
  type OutputStyle,
  type PersonalMemoryContext,
} from './prompts.ts';
import { nativeToolName, type NativeCall, type NativeTool } from './native-tools.ts';
import { type McpModelCatalog } from './mcp-contracts.ts';
import { type StreamFormat } from './inference-stream.ts';
import { containsToolEnvelope } from './tool-text.ts';
import { withoutReasoningMarkup } from './reasoning-markup.ts';
import type { WorkspaceInventory } from './workspace-inventory.ts';
import { type ReplyContextLimits } from './reply-context.ts';
import type { ReplyStatus } from '@tulipfarm/conversations/events';
import type { AppKind } from '@tulipfarm/apps';
import type { ChatDecisions } from './decisions.ts';
import { type ModelFallbackReason } from '@tulipfarm/config/model-fallback';
export { serverSentEvents } from './inference-stream.ts';

import {
  inferenceRouteSchema,
  routeCapabilities,
  type CapableRoute,
  type InferenceRoute,
  anthropicKey,
  googleKey,
  openAiWire,
  type InferenceUsage,
  type InferenceFailure,
  type PlanFailure,
  googleSchema,
  anthropicToolChoice,
  chatToolSchema,
  isPlainRecord,
  openAiShapedRequest,
  googlePromptFeedbackSchema,
  googleResponseSchema,
} from './inference-protocol.ts';

export type ChatTextTurn = RowReviewTurn;
export const chatImageMediaTypes = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const);
export type ChatImageMediaType = (typeof chatImageMediaTypes)[number];
export type ChatImagePart = { type: 'image'; mediaType: ChatImageMediaType; data: Uint8Array | string };
export type ChatContentPart = { type: 'text'; text: string } | ChatImagePart;
export type ChatContentTurn = { role: 'user'; content: readonly ChatContentPart[] };
export type ChatTurn = ChatTextTurn | ChatContentTurn;

export class ToolResultImages {
  readonly value: unknown;
  readonly label: string;
  readonly images: readonly ChatImagePart[];
  constructor(value: unknown, label: string, images: readonly ChatImagePart[]) {
    this.value = value;
    this.label = label;
    this.images = images;
  }
}

const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
function imageBase64(part: ChatImagePart) {
  if (!chatImageMediaTypes.includes(part.mediaType)) throw new Error(`Unsupported image media type ${part.mediaType}`);
  if (typeof part.data !== 'string') return Buffer.from(part.data).toString('base64');
  if (!part.data || !base64Pattern.test(part.data)) throw new Error('Image data must be base64');
  return part.data;
}
const base64Length = (part: ChatImagePart) =>
  typeof part.data === 'string' ? part.data.length : Math.ceil(part.data.byteLength / 3) * 4;
const imageByteLength = (part: ChatImagePart) =>
  typeof part.data === 'string'
    ? Math.floor((part.data.length * 3) / 4) - (part.data.match(/=+$/)?.[0].length ?? 0)
    : part.data.byteLength;
export function textTurn(turn: ChatTurn): ChatTextTurn {
  if ('text' in turn) return turn;
  return {
    role: turn.role,
    text: turn.content
      .map(part => (part.type === 'text' ? part.text : `[image ${part.mediaType} ${imageByteLength(part)} bytes]`))
      .join('\n'),
  };
}
export const imageDataSize = (_key: string, value: unknown) =>
  typeof value === 'object' && value !== null && 'type' in value && value.type === 'image' && 'mediaType' in value
    ? { ...value, data: `[${imageByteLength(value as ChatImagePart)} bytes]` }
    : value;
export const turnImages = (turns: Iterable<ChatTurn>) =>
  [...turns].flatMap(turn => ('content' in turn ? turn.content.filter(part => part.type === 'image') : []));
export const loopTurns = (items: readonly LoopItem[]) =>
  items.flatMap(item => (item.kind === 'turn' ? [item.turn] : []));
export type RequestMeasure = { inputBytes: number; imageInputTokens: number };
export function measureRequest(route: CapableRoute, serialized: string, turns: Iterable<ChatTurn>): RequestMeasure {
  const images = turnImages(turns);
  return {
    inputBytes: Buffer.byteLength(serialized) - images.reduce((sum, part) => sum + base64Length(part), 0),
    imageInputTokens: images.length && images.length * modelImageLimits(route.provider, route.model).imageInputTokens,
  };
}
export type RoundShape = { fixed: string; items: number; prefix: string };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
export function roundShape(route: CapableRoute, fixed: unknown, items: readonly LoopItem[]): RoundShape {
  return { fixed: digest([route.provider, route.model, fixed]), items: items.length, prefix: digest(items) };
}
export function extendsRound(earlier: RoundShape, later: RoundShape, items: readonly LoopItem[]) {
  if (earlier.fixed !== later.fixed || items.length < earlier.items) return false;
  return items.length === earlier.items
    ? earlier.prefix === later.prefix
    : earlier.prefix === digest(items.slice(0, earlier.items));
}
function turnContent(route: CapableRoute, turn: ChatTurn): string | object[] {
  if ('text' in turn) return turn.text;
  const { api, imageInput } = routeCapabilities(route);
  if (!imageInput && turn.content.some(part => part.type === 'image'))
    throw new Error(`Model ${route.model} does not declare imageInput`);
  return turn.content.map(part => {
    if (part.type === 'text') {
      if (api === 'gemini') return { text: part.text };
      return api === 'responses' ? { type: 'input_text', text: part.text } : { type: 'text', text: part.text };
    }
    const data = imageBase64(part);
    switch (api) {
      case 'chat-completions':
        return { type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${data}` } };
      case 'responses':
        return { type: 'input_image', image_url: `data:${part.mediaType};base64,${data}` };
      case 'anthropic-messages':
        return { type: 'image', source: { type: 'base64', media_type: part.mediaType, data } };
      case 'gemini':
        return { inlineData: { mimeType: part.mediaType, data } };
    }
  });
}
function googleParts(route: CapableRoute, turn: ChatTurn) {
  if ('text' in turn) return [{ text: turn.text }];
  return turnContent(route, turn) as object[];
}
export function routeStreamFormat(route: CapableRoute): StreamFormat | null {
  if (route.provider === 'chatgpt') return 'responses';
  const capabilities = routeCapabilities(route);
  if (!capabilities.streaming) return null;
  return capabilities.api === 'anthropic-messages' ? 'anthropic' : capabilities.api;
}
export function chatRequest(
  config: z.output<typeof inferenceRouteSchema>,
  context: readonly ChatTurn[],
  system: string,
  schema?: object,
) {
  return { ...chatWire(config, context, system, schema), turns: context };
}
function chatWire(
  config: z.output<typeof inferenceRouteSchema>,
  context: readonly ChatTurn[],
  system: string,
  schema?: object,
) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const description = 'Answer or select a tool for server execution.';
  switch (config.provider) {
    case 'anthropic':
    case 'claude':
    case 'byok-anthropic':
      return {
        url: `${config.endpoint.replace(/\/+$/, '')}/v1/messages`,
        headers: { ...headers, ...anthropicKey(config), 'anthropic-version': '2023-06-01' },
        body: {
          model: config.model,
          max_tokens: config.maxOutputTokens,
          system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
          messages: context.map(message => ({
            role: message.role,
            content: turnContent(config, message),
          })),
          ...(schema
            ? {
                tools: [{ name: 'select_action', description, input_schema: schema }],
                tool_choice: anthropicToolChoice(routeCapabilities(config)),
              }
            : {}),
        },
      };
    case 'github-copilot':
    case 'chatgpt':
    case 'copilot':
    case 'openai':
    case 'xai':
    case 'openai-compatible':
    case 'byok-openai':
    case 'byok-xai':
    case 'byok-openai-compatible':
    case 'azure':
      return openAiShapedRequest(
        config,
        [
          { role: 'system', content: system },
          ...context.map(message => ({
            role: message.role,
            content: turnContent(config, message),
          })),
        ],
        description,
        schema,
      );
    case 'google':
    case 'byok-google': {
      const base = config.endpoint.replace(/\/+$/, '');
      const googleBase = base.endsWith('/v1beta') ? base : `${base}/v1beta`;
      return {
        url: `${googleBase}/models/${config.model}:generateContent`,
        headers: { ...headers, 'x-goog-api-key': googleKey(config) },
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: context.map(message => ({
            role: message.role === 'user' ? 'user' : 'model',
            parts: googleParts(config, message),
          })),
          generationConfig: {
            maxOutputTokens: config.maxOutputTokens,
            ...(schema ? { responseMimeType: 'application/json', responseJsonSchema: googleSchema(schema) } : {}),
          },
        },
      };
    }
  }
}
export type ToolModelMeter = (attempt: {
  step: number;
  inputBytes: number;
  imageInputTokens: number;
  maxOutputTokens: number;
  provider: string;
  model: string;
  fallbackReason?: ModelFallbackReason;
  previous?: { inputBytes: number; imageInputTokens: number; inputTokens: number };
}) => Promise<(usage: InferenceUsage, outcome?: { rejected: boolean }) => Promise<void>>;
export type ToolInferenceContext = {
  layout?: boolean | { slack: { interactive: boolean } };
  permissionMode?: 'auto' | 'risk' | 'ask' | undefined;
  readWorkspaceInventory?: (() => Promise<WorkspaceInventory | undefined>) | undefined;
  readPersonalMemory?: (() => Promise<PersonalMemoryContext | undefined>) | undefined;
  catalog?: () => Promise<McpModelCatalog | undefined>;
  webWithheld?: (() => Promise<boolean>) | undefined;
  toolCallLimit?: number;
  priorCalls?: number;
  priorToolCalls?: readonly unknown[];
  priorFileResults?: readonly { call: unknown; result: unknown }[];
  planFiles?: readonly string[];
  priorToolResults?: readonly { call: unknown; output: unknown; beforeRetry?: boolean | undefined }[];
  readWorkspaceDirectory?: (() => Promise<unknown>) | undefined;
  priorReviewCards?: readonly ReviewCardReference[];
  reviewCards?: ((references: readonly ReviewCardReference[]) => Promise<readonly ReviewCardState[]>) | undefined;
  earlierMessages?: boolean;
  chatFiles?: boolean;
  codingRuns?: boolean;
  browser?: boolean;
  personalGitHub?: boolean;
  apps?: AppKind | undefined;
  workspaceApps?: 'all' | 'private' | undefined;
  preloadedTools?: readonly string[];
  learnedSkill?: { id: string; revision: string } | undefined;
  previousTarget?: 'table' | 'row';
  loadPreloadedSkills?:
    | ((
        skills: readonly { id: string; revision: string }[],
      ) => Promise<readonly { id: string; name: string; description?: string | undefined; instructions: string }[]>)
    | undefined;
  builtinSkills?: readonly string[] | undefined;
  agentBuilderUrl?: string;
  answerText?: (update: { step: number; text: string }) => void;
  layoutPreview?: (update: { step: number; json: string }) => void;
  progress?: (update: { step: number; round: number; status: ReplyStatus; tool?: string; toolRounds: number }) => void;
  projectInstructions?: string | undefined;
  agentDefinition?: { name: string; instructions: string } | undefined;
  outputStyle?: OutputStyle | undefined;
  assistantName?: string | undefined;
  facts?: RunFacts | undefined;
  beforeRound?: (() => Promise<void>) | undefined;
  fallback?: { route: InferenceRoute; label: string } | undefined;
  nextPlanCredential?:
    | ((
        failure: PlanFailure,
        retryAfterMs?: number,
      ) => Promise<string | { token: string; endpoint?: string | null; model?: string | null } | null>)
    | undefined;
  waitingCards?: (() => Promise<number>) | undefined;
  requestCards?: ((ids: readonly string[]) => Promise<{ open: number; uncounted: number }>) | undefined;
  waitingRowCards?: (() => Promise<{ table: string; input: unknown }[]>) | undefined;
  completionCheck?: InferenceRoute | undefined;
  completionCheckWindow?: number | undefined;
  decisions?: ChatDecisions | undefined;
  context?: ReplyContextLimits | undefined;
  compactToolResults?: ((input: { round: number; system: string; text: string }) => Promise<string>) | undefined;
  signal?: AbortSignal | undefined;
};

export type CardReceipt = Readonly<{ id?: string; status?: string; installsItself?: true }>;
export type ToolResult = {
  id: string;
  name: string;
  output: string;
  error: boolean;
  providerId: boolean;
  ref?: string;
  compacted?: 'summary' | 'stub';
  readonly cardReceipt?: CardReceipt;
  readonly readOnly?: boolean;
  readonly executionStatus?:
    | ReturnType<typeof import('@tulipfarm/conversations/tool-activity').toolOutcomeStatus>
    | 'skipped';
  reviewCard?: ReviewCardReference;
  reviewPending?: boolean;
};
export type LoopItem =
  | { kind: 'turn'; turn: ChatTurn }
  | { kind: 'model'; text: string; calls: NativeCall[]; raw: unknown }
  | { kind: 'results'; results: ToolResult[] };
export const nativeFrameworkToolNames = new Set(toolNameSchema.options.map(nativeToolName));
export const presentChoiceName = nativeToolName('present.choice');
export const skillsReadName = nativeToolName('skills.read');
export const skillReadKey = (skillId: string, resource?: string) => JSON.stringify([skillId, resource ?? '']);
export const webToolNames = new Set(['web.search', 'web.fetch'].map(nativeToolName));
export const webResultNames = new Set(['web.search', 'web.fetch']);
export const webWithheldPrompt =
  'Web search and page fetching are not available in this reply, because it includes data from a connected MCP integration and TulipFarm does not send that data to outside services. If the person asks for something online, say plainly that web lookups are unavailable here and answer with what you have.';
export const rowAnswerReadTools = new Set(
  ['web.search', 'web.fetch', 'knowledge.search', 'knowledge.read', 'files.read', 'tables.query', 'rows.list'].map(
    nativeToolName,
  ),
);
export type ToolRejection =
  | 'render-batch'
  | 'unknown-tool'
  | 'invalid-arguments'
  | 'mcp-invalid'
  | 'ungrounded-outbound';
type NativeStep =
  | { kind: 'step'; text: string; calls: NativeCall[]; raw: unknown }
  | {
      kind: 'failure';
      reason: InferenceFailure;
      rejection?: ResponseRejection;
      callStarted?: boolean;
    };

export const unusableStep = (step: NativeStep) =>
  step.kind === 'failure' ? step.reason === 'invalid-decision' : containsToolEnvelope(step.text);

const anthropicNativeSchema = z.object({
  stop_reason: z.string(),
  content: z.array(
    z.discriminatedUnion('type', [
      z.object({ type: z.literal('tool_use'), id: z.string(), name: z.string(), input: z.unknown() }),
      z.object({ type: z.literal('text'), text: z.string() }),
      z.object({ type: z.literal('thinking') }),
      z.object({ type: z.literal('redacted_thinking') }),
    ]),
  ),
});
const azureNativeSchema = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.string(),
        message: z.object({
          content: z.string().nullish(),
          refusal: z.string().nullish(),
          tool_calls: z
            .array(
              z.object({
                id: z.string(),
                type: z.literal('function'),
                function: z.object({ name: z.string(), arguments: z.string() }),
              }),
            )
            .nullish(),
        }),
      }),
    )
    .length(1),
});
const responsesNativeSchema = z.object({
  status: z.string(),
  incomplete_details: z.object({ reason: z.string() }).nullish(),
  output: z.array(
    z.discriminatedUnion('type', [
      z.object({
        type: z.literal('function_call'),
        call_id: z.string(),
        name: z.string(),
        arguments: z.string(),
        status: z.string().optional(),
      }),
      z.object({ type: z.literal('reasoning') }),
      z.object({
        type: z.literal('message'),
        content: z.array(
          z.discriminatedUnion('type', [
            z.object({ type: z.literal('output_text'), text: z.string() }),
            z.object({ type: z.literal('refusal') }),
          ]),
        ),
      }),
    ]),
  ),
});
const googlePartSchema = z
  .object({
    text: z.string().optional(),
    thought: z.boolean().optional(),
    functionCall: z.object({ name: z.string(), args: z.unknown().optional(), id: z.string().optional() }).optional(),
  })
  .loose();
const googleNativeContentSchema = z.object({ parts: z.array(googlePartSchema).default([]) });

function parseArguments(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text || '{}') };
  } catch {
    return { ok: false };
  }
}

export function responseFinishReason(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const value = body as {
    stop_reason?: unknown;
    status?: unknown;
    choices?: { finish_reason?: unknown }[];
    candidates?: { finishReason?: unknown }[];
  };
  const reason =
    value.choices?.[0]?.finish_reason ?? value.candidates?.[0]?.finishReason ?? value.stop_reason ?? value.status;
  return typeof reason === 'string' ? reason : undefined;
}

export function nativeStep(route: CapableRoute, body: unknown): NativeStep {
  const invalid = (rejection: ResponseRejection): NativeStep => ({
    kind: 'failure',
    reason: 'invalid-decision',
    rejection,
  });
  const step = (text: string, calls: NativeCall[], raw: unknown): NativeStep => {
    const cleaned = withoutTrailingControlMarker(text);
    if (cleaned !== text)
      log('info', 'inference', 'reply_marker_stripped', {
        'gen_ai.request.model': route.model,
        marker_stripped: true,
      });
    return cleaned.trim() || calls.length ? { kind: 'step', text: cleaned, calls, raw } : invalid('empty');
  };
  switch (route.provider) {
    case 'anthropic':
    case 'claude':
    case 'byok-anthropic': {
      const parsed = anthropicNativeSchema.safeParse(body);
      if (!parsed.success) return invalid('schema');
      const data = parsed.data;
      if (data.stop_reason === 'refusal') return { kind: 'failure', reason: 'refusal' };
      if (data.stop_reason === 'model_context_window_exceeded') return { kind: 'failure', reason: 'context-overflow' };
      if (data.stop_reason === 'max_tokens')
        return {
          kind: 'failure',
          reason: 'output-limit',
          callStarted: data.content.some(block => block.type === 'tool_use'),
        };
      if (!['end_turn', 'tool_use', 'stop_sequence'].includes(data.stop_reason)) return invalid('finish-reason');
      const calls = data.content.flatMap(block =>
        block.type === 'tool_use' ? [{ id: block.id, name: block.name, input: block.input, providerId: true }] : [],
      );
      return step(data.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join(''), calls, null);
    }
    case 'github-copilot':
    case 'chatgpt':
    case 'copilot':
    case 'openai':
    case 'xai':
    case 'openai-compatible':
    case 'byok-openai':
    case 'byok-xai':
    case 'byok-openai-compatible':
    case 'azure': {
      if (routeCapabilities(route).api === 'responses') {
        const parsed = responsesNativeSchema.safeParse(body);
        if (!parsed.success) return invalid('schema');
        const data = parsed.data;
        if (data.incomplete_details?.reason === 'max_output_tokens')
          return {
            kind: 'failure',
            reason: 'output-limit',
            callStarted: data.output.some(item => item.type === 'function_call'),
          };
        if (
          data.incomplete_details?.reason === 'content_filter' ||
          data.output.some(item => item.type === 'message' && item.content.some(part => part.type === 'refusal'))
        )
          return { kind: 'failure', reason: 'refusal' };
        if (data.status !== 'completed') return invalid('finish-reason');
        const calls: NativeCall[] = [];
        for (const item of data.output) {
          if (item.type !== 'function_call') continue;
          const input = parseArguments(item.arguments);
          if (!input.ok) return invalid('tool-arguments');
          calls.push({ id: item.call_id, name: item.name, input: input.value, providerId: true });
        }
        return step(
          data.output
            .flatMap(item =>
              item.type === 'message'
                ? item.content.flatMap(part => (part.type === 'output_text' ? [part.text] : []))
                : [],
            )
            .join(''),
          calls,
          null,
        );
      }
      const parsed = azureNativeSchema.safeParse(body);
      const choice = parsed.success ? parsed.data.choices[0] : undefined;
      if (!choice) return invalid('schema');
      if (choice.message.refusal || choice.finish_reason === 'content_filter')
        return { kind: 'failure', reason: 'refusal' };
      if (choice.finish_reason === 'length')
        return { kind: 'failure', reason: 'output-limit', callStarted: Boolean(choice.message.tool_calls?.length) };
      if (!['tool_calls', 'stop'].includes(choice.finish_reason)) return invalid('finish-reason');
      const calls: NativeCall[] = [];
      for (const call of choice.message.tool_calls ?? []) {
        const input = parseArguments(call.function.arguments);
        if (!input.ok) return invalid('tool-arguments');
        calls.push({ id: call.id, name: call.function.name, input: input.value, providerId: true });
      }
      return step(withoutReasoningMarkup(choice.message.content ?? ''), calls, null);
    }
    case 'google':
    case 'byok-google': {
      const feedback = googlePromptFeedbackSchema.safeParse(body);
      if (
        feedback.success &&
        feedback.data.promptFeedback.blockReason &&
        feedback.data.promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED'
      )
        return { kind: 'failure', reason: 'refusal' };
      const parsed = googleResponseSchema.safeParse(body);
      const candidate = parsed.success ? parsed.data.candidates?.[0] : undefined;
      if (!candidate) return invalid('schema');
      if (
        ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'].includes(
          candidate.finishReason,
        )
      )
        return { kind: 'failure', reason: 'refusal' };
      const content = googleNativeContentSchema.safeParse(candidate.content);
      if (candidate.finishReason === 'MAX_TOKENS')
        return {
          kind: 'failure',
          reason: 'output-limit',
          callStarted: content.success && content.data.parts.some(part => part.functionCall),
        };
      if (candidate.finishReason !== 'STOP') return invalid('finish-reason');
      if (!content.success) return invalid('schema');
      const parts = content.data.parts;
      const calls = parts.flatMap((part, index) =>
        part.functionCall
          ? [
              {
                id: part.functionCall.id ?? `call_${index}`,
                name: part.functionCall.name,
                input: part.functionCall.args ?? {},
                providerId: part.functionCall.id !== undefined,
              },
            ]
          : [],
      );
      return step(
        parts.flatMap(part => (!part.thought && typeof part.text === 'string' ? [part.text] : [])).join(''),
        calls,
        parts,
      );
    }
  }
}

const forcedReasoningTokens: Partial<Record<ReasoningEffort, number>> = { none: 0, minimal: 2048, low: 2048 };
type ReasoningEffort = NonNullable<ReturnType<typeof routeCapabilities>['reasoningEffort']>;

export function nativeRequest(
  config: z.output<typeof inferenceRouteSchema>,
  blocks: readonly string[],
  items: readonly LoopItem[],
  tools: readonly NativeTool[],
  required?: string,
) {
  const forced = required !== undefined && tools.some(tool => tool.name === required) ? required : undefined;
  const capabilities = routeCapabilities(config);
  const effort = capabilities.reasoningEffort ?? (capabilities.reasoningOffForTools ? 'none' : undefined);
  const reasoning = effort && forcedReasoningTokens[effort];
  const bound =
    forced && reasoning !== undefined ? argumentTokenBound(tools.find(tool => tool.name === forced)!.parameters) : 0;
  const capped =
    bound && reasoning !== undefined
      ? { ...config, maxOutputTokens: Math.min(config.maxOutputTokens, bound + 1024 + reasoning) }
      : config;
  return { ...nativeWire(capped, blocks, items, tools, forced), turns: loopTurns(items) };
}

function argumentTokenBound(schema: unknown): number | undefined {
  if (!isPlainRecord(schema)) return undefined;
  if (Array.isArray(schema.enum) || 'const' in schema) return 16;
  const options = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(options)) {
    const bounds = options.map(argumentTokenBound);
    return bounds.every(bound => bound !== undefined) ? Math.max(0, ...bounds) : undefined;
  }
  switch (schema.type) {
    case 'string':
      return typeof schema.maxLength === 'number' ? schema.maxLength * 2 + 4 : undefined;
    case 'number':
    case 'integer':
    case 'boolean':
    case 'null':
      return 16;
    case 'array': {
      const item = argumentTokenBound(schema.items);
      return typeof schema.maxItems === 'number' && item !== undefined ? schema.maxItems * (item + 2) + 4 : undefined;
    }
    case 'object': {
      if (!isPlainRecord(schema.properties) || schema.additionalProperties !== false) return undefined;
      let total = 4;
      for (const [name, property] of Object.entries(schema.properties)) {
        const bound = argumentTokenBound(property);
        if (bound === undefined) return undefined;
        total += name.length + 4 + bound;
      }
      return total;
    }
    default:
      return undefined;
  }
}
function nativeWire(
  config: z.output<typeof inferenceRouteSchema>,
  blocks: readonly string[],
  items: readonly LoopItem[],
  tools: readonly NativeTool[],
  required?: string,
) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const system = blocks.join('\n\n');
  switch (config.provider) {
    case 'anthropic':
    case 'claude':
    case 'byok-anthropic': {
      const messages = items.map(item => {
        if (item.kind === 'turn') return { role: item.turn.role, content: turnContent(config, item.turn) };
        if (item.kind === 'model')
          return {
            role: 'assistant',
            content: [
              ...(item.text ? [{ type: 'text', text: item.text }] : []),
              ...item.calls.map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: call.input })),
            ],
          };
        return {
          role: 'user',
          content: item.results.map(result => ({
            type: 'tool_result',
            tool_use_id: result.id,
            content: result.output,
            ...(result.error ? { is_error: true } : {}),
          })),
        };
      });
      return {
        url: `${config.endpoint.replace(/\/+$/, '')}/v1/messages`,
        headers: { ...headers, ...anthropicKey(config), 'anthropic-version': '2023-06-01' },
        body: {
          model: config.model,
          max_tokens: config.maxOutputTokens,
          system: blocks.map((text, index) =>
            index === 0 ? { type: 'text', text, cache_control: { type: 'ephemeral' } } : { type: 'text', text },
          ),
          messages,
          ...(tools.length
            ? {
                tools: tools.map(tool => ({
                  name: tool.name,
                  description: tool.description,
                  input_schema: tool.parameters,
                })),
                tool_choice: required ? { type: 'tool', name: required } : { type: 'auto' },
              }
            : {}),
        },
      };
    }
    case 'github-copilot':
    case 'chatgpt':
    case 'copilot':
    case 'openai':
    case 'xai':
    case 'openai-compatible':
    case 'byok-openai':
    case 'byok-xai':
    case 'byok-openai-compatible':
    case 'azure': {
      const { base, auth } = openAiWire(config);
      const capabilities = routeCapabilities(config);
      if (capabilities.api === 'responses') {
        const input = [
          { role: 'system', content: system },
          ...items.flatMap((item): object[] => {
            if (item.kind === 'turn') return [{ role: item.turn.role, content: turnContent(config, item.turn) }];
            if (item.kind === 'model')
              return [
                ...(item.text ? [{ role: 'assistant', content: item.text }] : []),
                ...item.calls.map(call => ({
                  type: 'function_call',
                  call_id: call.id,
                  name: call.name,
                  arguments: JSON.stringify(call.input),
                })),
              ];
            return item.results.map(result => ({
              type: 'function_call_output',
              call_id: result.id,
              output: result.output,
            }));
          }),
        ];
        return {
          url: `${base}responses`,
          headers: { ...headers, ...auth },
          body: {
            model: config.model,
            input,
            max_output_tokens: config.maxOutputTokens,
            store: false,
            ...(tools.length
              ? {
                  tools: tools.map(tool => ({
                    type: 'function',
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                    strict: false,
                  })),
                  tool_choice: required ? { type: 'function', name: required } : 'auto',
                  parallel_tool_calls: true,
                }
              : {}),
            ...reasoningRequestFields(capabilities, true),
          },
        };
      }
      const messages = [
        { role: 'system', content: system },
        ...items.flatMap((item): object[] => {
          if (item.kind === 'turn') return [{ role: item.turn.role, content: turnContent(config, item.turn) }];
          if (item.kind === 'model')
            return [
              {
                role: 'assistant',
                content: item.text || null,
                ...(item.calls.length
                  ? {
                      tool_calls: item.calls.map(call => ({
                        id: call.id,
                        type: 'function',
                        function: { name: call.name, arguments: JSON.stringify(call.input) },
                      })),
                    }
                  : {}),
              },
            ];
          return item.results.map(result => ({ role: 'tool', tool_call_id: result.id, content: result.output }));
        }),
      ];
      return {
        url: `${base}chat/completions`,
        headers: { ...headers, ...auth },
        body: {
          model: config.model,
          messages,
          max_completion_tokens: config.maxOutputTokens,
          ...(tools.length
            ? {
                tools: tools.map(tool => ({
                  type: 'function',
                  function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: chatToolSchema(tool.parameters, config.provider, base),
                  },
                })),
                tool_choice: required ? { type: 'function', function: { name: required } } : 'auto',
                parallel_tool_calls: true,
              }
            : {}),
          ...reasoningRequestFields(capabilities, true),
        },
      };
    }
    case 'google':
    case 'byok-google': {
      const contents = items.map(item => {
        if (item.kind === 'turn')
          return { role: item.turn.role === 'user' ? 'user' : 'model', parts: googleParts(config, item.turn) };
        if (item.kind === 'model') return { role: 'model', parts: item.raw };
        return {
          role: 'user',
          parts: item.results.map(result => ({
            functionResponse: {
              name: result.name,
              response: { [result.error ? 'error' : 'output']: result.output },
              ...(result.providerId ? { id: result.id } : {}),
            },
          })),
        };
      });
      const base = config.endpoint.replace(/\/+$/, '');
      const googleBase = base.endsWith('/v1beta') ? base : `${base}/v1beta`;
      return {
        url: `${googleBase}/models/${config.model}:generateContent`,
        headers: { ...headers, 'x-goog-api-key': googleKey(config) },
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents,
          ...(tools.length
            ? {
                tools: [
                  {
                    functionDeclarations: tools.map(tool => ({
                      name: tool.name,
                      description: tool.description,
                      parametersJsonSchema: googleSchema(tool.parameters),
                    })),
                  },
                ],
                toolConfig: {
                  functionCallingConfig: required
                    ? { mode: 'ANY', allowedFunctionNames: [required] }
                    : { mode: 'AUTO' },
                },
              }
            : {}),
          generationConfig: { maxOutputTokens: config.maxOutputTokens },
        },
      };
    }
  }
}

export const chatSystemBlocks = (
  projectInstructions?: string,
  agentDefinition?: { name: string; instructions: string },
  toolCallLimit?: number,
  assistantName: string = defaultAssistantName,
) => [
  getSystemPrompt(
    'tools',
    toolCallLimit,
    agentDefinition ? { kind: 'agent', name: agentDefinition.name } : { kind: 'assistant', name: assistantName },
  ),
  ...(agentDefinition ? [agentInstructionsPrompt(agentDefinition)] : []),
  ...(projectInstructions?.trim() ? [projectInstructionsPrompt(projectInstructions)] : []),
];
