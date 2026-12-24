import { z } from 'zod';
import { estimateInputTokens } from '@tulipfarm/config';
import {
  ModelCallError,
  type ResponseRejection,
  observeInference,
  observeChatDetail,
  observeChatDetailSync,
  recordChatRequestSizes,
  withChatModelRequest,
} from '@tulipfarm/observability';
import { chatTitleSchema, shortenTitle } from '@tulipfarm/conversations/contracts';
import { readOnlyTools, type FrameworkCall } from './tools.ts';
import { runtimeReminder, systemPrompt, titleSystemPrompt } from './prompts.ts';
import { nativeChatTools } from './native-tools.ts';
import {
  readModelResponse,
  StreamReadError,
  responsesError,
  streamRequestFields,
  streamTrace,
  streamUrl,
} from './inference-stream.ts';
import { toolTextPreview } from './tool-text.ts';
import { withoutReasoningMarkup } from './reasoning-markup.ts';
import type { WorkspaceInventory } from './workspace-inventory.ts';
import { replyRenderToolName } from './reply-render.ts';
import type { OnModelActivity } from './plan-sessions.ts';
export { serverSentEvents } from './inference-stream.ts';

import {
  inferenceRouteSchema,
  routeCapabilities,
  type CapableRoute,
  type InferenceRoute,
  isPlanRoute,
  dispatchProviderRequest,
  type InferenceUsage,
  reportUsage,
  memberRequired,
  usage,
  modelHttpError,
  anthropicResponseSchema,
  azureResponseSchema,
  responsesResponseSchema,
  googlePromptFeedbackSchema,
  googleResponseSchema,
  googleContentSchema,
} from './inference-protocol.ts';
import {
  type ChatContentPart,
  type ChatTurn,
  ToolResultImages,
  textTurn,
  type RequestMeasure,
  measureRequest,
  routeStreamFormat,
  chatRequest,
  type ToolModelMeter,
  type ToolInferenceContext,
  type LoopItem,
  responseFinishReason,
  nativeStep,
  nativeRequest,
  chatSystemBlocks,
} from './inference-wire.ts';

export function serializeChatRequest(body: object): string {
  return observeChatDetailSync('serialize', () => {
    const serialized = JSON.stringify(body);
    const fields = body as {
      system?: unknown;
      systemInstruction?: unknown;
      messages?: unknown;
      input?: unknown;
      contents?: unknown;
      tools?: unknown;
    };
    const messages = fields.messages ?? fields.input ?? fields.contents;
    const system =
      fields.system ??
      fields.systemInstruction ??
      (Array.isArray(messages) ? messages.filter(message => message.role === 'system') : undefined);
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '');
    recordChatRequestSizes({
      wire: Buffer.byteLength(serialized),
      system: bytes(system),
      messages: bytes(messages),
      tools: bytes(fields.tools),
    });
    return serialized;
  });
}

function timedOut(error: unknown) {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

function replyDeadline(idleMs: number, totalMs: number) {
  const controller = new AbortController();
  const expireAfter = (ms: number, message: string) =>
    setTimeout(() => controller.abort(new DOMException(message, 'TimeoutError')), ms);
  const idle = expireAfter(idleMs, 'The model stopped responding');
  const total = expireAfter(totalMs, 'The model reply took too long');
  let watching = true;
  const unwatch = () => {
    watching = false;
    clearTimeout(idle);
  };
  return {
    signal: controller.signal,
    active: ((activity: Parameters<OnModelActivity>[0]) => {
      if (activity === 'tool-call') unwatch();
      else if (watching) idle.refresh();
    }) satisfies OnModelActivity,
    stop() {
      unwatch();
      clearTimeout(total);
    },
  };
}

export function billedUsage(
  answered: boolean,
  reported: InferenceUsage,
  measure: { inputBytes: number; imageInputTokens: number },
  output: { body: unknown; events: number },
): InferenceUsage {
  if (!answered || reported.kind === 'known') return reported;
  return {
    kind: 'known',
    input: estimateInputTokens(measure.inputBytes) + measure.imageInputTokens,
    output:
      output.body === null || output.body === undefined
        ? output.events
        : estimateInputTokens(Buffer.byteLength(JSON.stringify(output.body))),
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
  };
}

export async function observeProviderResponse<T>(call: () => Promise<T>, failed: (result: T) => boolean): Promise<T> {
  const marker = new Error('model-provider-response-failed');
  let rejected: T;
  try {
    return await observeChatDetail('provider', async () => {
      const result = await call();
      if (failed(result)) {
        rejected = result;
        throw marker;
      }
      return result;
    });
  } catch (error) {
    if (error === marker) return rejected!;
    throw error;
  }
}

const chatGptOmittedFields = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'previous_response_id',
  'prompt',
  'prompt_cache_retention',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
];
export const chatGptToolNamespace = 'tulipfarm';
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(part => recordOf(part)?.text)
    .filter((text): text is string => typeof text === 'string')
    .join('\n');
}

export function chatGptRequestBody(body: object): Record<string, unknown> {
  const { input, tools, tool_choice: choice, parallel_tool_calls: parallel, ...rest } = body as Record<string, unknown>;
  for (const field of chatGptOmittedFields) delete rest[field];
  const items = Array.isArray(input) ? input : [];
  const system = (item: unknown) => ['system', 'developer'].includes(String(recordOf(item)?.role));
  const instructions = items
    .filter(system)
    .map(item => messageText(recordOf(item)?.content))
    .filter(Boolean)
    .join('\n\n');
  const kept = items
    .filter(item => !system(item))
    .map(item =>
      recordOf(item)?.type === 'function_call' ? { ...recordOf(item), namespace: chatGptToolNamespace } : item,
    );
  const forced = recordOf(choice)?.type === 'function' ? String(recordOf(choice)?.name) : undefined;
  const functions = (Array.isArray(tools) ? tools : []).filter(
    tool => recordOf(tool)?.type === 'function' && (forced === undefined || recordOf(tool)?.name === forced),
  );
  return {
    ...rest,
    ...(instructions ? { instructions } : {}),
    input: kept,
    ...(functions.length
      ? {
          tools: [
            {
              type: 'namespace',
              name: chatGptToolNamespace,
              description: 'TulipFarm workspace tools.',
              tools: functions,
            },
          ],
          tool_choice: forced === undefined ? (choice ?? 'auto') : 'required',
          ...(parallel === undefined ? {} : { parallel_tool_calls: parallel }),
        }
      : {}),
    store: false,
    stream: true,
  };
}

function chatGptResponse(body: unknown): unknown {
  const response = recordOf(body);
  if (!response || !Array.isArray(response.output)) return body;
  const prefix = `${chatGptToolNamespace}.`;
  return {
    ...response,
    output: response.output.map(item => {
      const call = recordOf(item);
      if (call?.type !== 'function_call' || typeof call.name !== 'string') return item;
      const { namespace: _namespace, ...rest } = call;
      return { ...rest, name: call.name.startsWith(prefix) ? call.name.slice(prefix.length) : call.name };
    }),
  };
}

export async function sendChatRequest<T>(
  target: z.output<typeof inferenceRouteSchema>,
  step: number,
  meter: ToolModelMeter | undefined,
  wire: { url: string; headers: Record<string, string>; body: object; turns: readonly ChatTurn[] },
  select: (body: unknown) => {
    value: T;
    failed: boolean;
    finalText?: string | undefined;
    rejection?: ResponseRejection | undefined;
  },
  answerText?: ToolInferenceContext['answerText'],
  onOutput?: () => void,
  onSettled?: (measure: RequestMeasure, usage: InferenceUsage) => void,
  signal?: AbortSignal,
  layoutPreview?: ToolInferenceContext['layoutPreview'],
  replyLimit?: { totalMs: number },
) {
  if (isPlanRoute(target) && !target.accessToken)
    throw new ModelCallError(memberRequired(target.provider), { outputStarted: false });
  const streamFormat = routeStreamFormat(target);
  const serialized = serializeChatRequest(
    target.provider === 'chatgpt'
      ? chatGptRequestBody(wire.body)
      : streamFormat
        ? { ...wire.body, ...streamRequestFields(streamFormat) }
        : wire.body,
  );
  const measure = measureRequest(target, serialized, wire.turns);
  const onUsage = await observeChatDetail('reserve', async () =>
    meter?.({
      step,
      ...measure,
      maxOutputTokens: target.maxOutputTokens,
      provider: target.provider,
      model: target.model,
    }),
  );
  return observeInference({ provider: target.provider, model: target.model, operation: 'chat' }, async report => {
    let held = false;
    let published = false;
    const streamed = streamTrace();
    let readFailure: ModelCallError | undefined;
    let readTimedOut = false;
    const reply = replyLimit && replyDeadline(target.timeoutMs, replyLimit.totalMs);
    let previousText: string | undefined;
    const publish = (text: string) => {
      if (previousText === text) return;
      previousText = text;
      if (text) {
        published = true;
        onOutput?.();
      }
      try {
        answerText?.({ step, text });
      } catch {
        return;
      }
    };
    const onText =
      answerText &&
      ((text: string) => {
        const visible = toolTextPreview(text);
        held ||= visible !== text;
        if (visible !== undefined) publish(visible);
      });
    const {
      response,
      body: received,
      error,
    } = await observeProviderResponse(
      async () => {
        const timeout = reply?.signal ?? AbortSignal.timeout(target.timeoutMs);
        const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
        const response = await dispatchProviderRequest(
          target,
          streamFormat ? streamUrl(streamFormat, wire.url) : wire.url,
          target.provider === 'chatgpt' ? { ...wire.headers, accept: 'text/event-stream' } : wire.headers,
          serialized,
          deadline,
          reply?.active,
        ).catch(async (error: unknown) => {
          await observeChatDetail('settle', async () => onUsage?.({ kind: 'unknown' }, { rejected: true })).catch(
            () => undefined,
          );
          throw new ModelCallError(
            timedOut(error) ? 'timeout' : 'transport',
            { outputStarted: false },
            { cause: error },
          );
        });
        streamed.response(response);
        reply?.active('output');
        const result = await readModelResponse(response, streamFormat, {
          onText,
          onFirstToken: report.firstToken,
          onEvent: streamed.observe,
          onBytes: bytes => {
            streamed.received(bytes);
            reply?.active('output');
          },
          ...(layoutPreview || reply
            ? {
                onToolInput: (_id: string, name: string, json: string) => {
                  reply?.active('tool-call');
                  if (name === replyRenderToolName) layoutPreview?.({ step, json });
                },
              }
            : {}),
        }).catch((error: unknown) => {
          const cause = error instanceof StreamReadError ? error.cause : error;
          streamed.failed(cause);
          readTimedOut = timedOut(cause);
          readFailure = new ModelCallError(
            readTimedOut ? 'timeout' : 'transport',
            {
              status: response.status,
              outputStarted: published,
              providerRequestId: response.headers.get('x-request-id') ?? undefined,
              stream: streamed.trace,
              request: serialized,
            },
            { cause },
          );
          return { body: null, error: error instanceof StreamReadError ? error.partial.error : null };
        });
        return { response, ...result };
      },
      result => !result.response.ok || result.body === null || result.error !== null,
    ).finally(() => reply?.stop());
    const json = target.provider === 'chatgpt' ? chatGptResponse(received) : received;
    const value = observeChatDetailSync('response-parse', () => usage(target, json));
    reportUsage(report, value, json);
    const billed = billedUsage(response.ok && !error, value, measure, { body: json, events: streamed.trace.events });
    await observeChatDetail('settle', async () => onUsage?.(billed, { rejected: billed.kind !== 'known' }));
    onSettled?.(measure, response.ok ? value : { kind: 'unknown' });
    if (!response.ok || error)
      throw modelHttpError(response, error ?? json, target.provider, published, serialized, streamed.trace);
    const failed = target.provider === 'chatgpt' ? recordOf(json) : undefined;
    if (failed?.status === 'failed')
      throw modelHttpError(
        response,
        responsesError(failed.error),
        target.provider,
        published,
        serialized,
        streamed.trace,
      );
    if (readFailure && (readTimedOut || target.provider === 'chatgpt')) throw readFailure;
    if (readFailure) report.error(readFailure);
    if (target.provider === 'chatgpt' && received === null)
      throw new ModelCallError('transport', {
        status: response.status,
        outputStarted: published,
        providerRequestId: response.headers.get('x-request-id') ?? undefined,
        stream: streamed.trace,
        request: serialized,
      });
    const selected = observeChatDetailSync('decision-parse', () => select(json));
    if (selected.failed)
      report.error(
        new ModelCallError('invalid-decision', {
          status: response.status,
          outputStarted: published,
          rejection: selected.rejection,
          finishReason: responseFinishReason(json),
        }),
      );
    if (!selected.failed && held && selected.finalText !== undefined) publish(selected.finalText);
    return selected.value;
  });
}

const firstTitleLine = (text: string) =>
  (text.split('\n').find(line => line.trim()) ?? '')
    .trim()
    .replace(/^#+\s*/u, '')
    .replace(/^["'“”*_]+|["'“”*_.]+$/gu, '')
    .trim();

const unlabeledTitle = (title: string, request: string) => {
  const unprefixed = title.replace(/^(?:chat\s+)?(?:title|summary)\s*[:：]\s*/iu, '');
  return /summar/iu.test(request)
    ? unprefixed
    : unprefixed.replace(/\s*(?:[:：\-–—]\s*summary|\(summary\))$/iu, '').replace(/\s+summary$/u, '');
};

export async function inferChatTitle(
  route: InferenceRoute,
  request: string,
  meter?: ToolModelMeter,
): Promise<string | undefined> {
  const config = inferenceRouteSchema.parse(route);
  return withChatModelRequest('title', () =>
    sendChatRequest(
      config,
      0,
      meter,
      chatRequest(config, [{ role: 'user', text: request }], titleSystemPrompt),
      body => {
        const text = textResponseSchema.safeParse(body);
        const title = text.success ? unlabeledTitle(firstTitleLine(text.data), request).replace(/\s+/gu, ' ') : '';
        const parsed = title ? chatTitleSchema.safeParse(shortenTitle(title)) : null;
        return {
          value: parsed?.success ? parsed.data : undefined,
          failed: !parsed?.success || nativeStep(config, body).kind === 'failure',
        };
      },
    ),
  );
}

export type ContentInferenceResult =
  | { kind: 'answer'; text: string }
  | { kind: 'refused' }
  | { kind: 'truncated'; text: string };

function contentAnswer(route: CapableRoute, body: unknown): ContentInferenceResult | undefined {
  switch (route.provider) {
    case 'anthropic':
    case 'claude':
    case 'byok-anthropic': {
      const parsed = anthropicResponseSchema.safeParse(body);
      if (!parsed.success) return undefined;
      const text = parsed.data.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('');
      if (parsed.data.stop_reason === 'refusal') return { kind: 'refused' };
      if (parsed.data.stop_reason === 'max_tokens') return { kind: 'truncated', text };
      return parsed.data.stop_reason === 'end_turn' ? { kind: 'answer', text } : undefined;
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
        const parsed = responsesResponseSchema.safeParse(body);
        if (!parsed.success) return undefined;
        const { output, incomplete_details: incomplete, status } = parsed.data;
        if (
          incomplete?.reason === 'content_filter' ||
          output.some(item => item.type === 'message' && item.content.some(part => part.type === 'refusal'))
        )
          return { kind: 'refused' };
        const text = output
          .flatMap(item =>
            item.type === 'message'
              ? item.content.flatMap(part => (part.type === 'output_text' ? [part.text] : []))
              : [],
          )
          .join('');
        if (incomplete?.reason === 'max_output_tokens') return { kind: 'truncated', text };
        return status === 'completed' ? { kind: 'answer', text } : undefined;
      }
      const parsed = azureResponseSchema.safeParse(body);
      const choice = parsed.success ? parsed.data.choices[0] : undefined;
      if (!choice) return undefined;
      if (choice.message.refusal || choice.finish_reason === 'content_filter') return { kind: 'refused' };
      const text = withoutReasoningMarkup(choice.message.content ?? '');
      if (choice.finish_reason === 'length') return { kind: 'truncated', text };
      return choice.finish_reason === 'stop' ? { kind: 'answer', text } : undefined;
    }
    case 'google':
    case 'byok-google': {
      const feedback = googlePromptFeedbackSchema.safeParse(body);
      if (
        feedback.success &&
        feedback.data.promptFeedback.blockReason &&
        feedback.data.promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED'
      )
        return { kind: 'refused' };
      const parsed = googleResponseSchema.safeParse(body);
      const candidate = parsed.success ? parsed.data.candidates?.[0] : undefined;
      if (!candidate) return undefined;
      if (
        ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'].includes(
          candidate.finishReason,
        )
      )
        return { kind: 'refused' };
      const content = googleContentSchema.safeParse(candidate.content);
      const text = content.success
        ? content.data.parts.flatMap(part => (part.thought ? [] : [part.text])).join('')
        : '';
      if (candidate.finishReason === 'MAX_TOKENS') return { kind: 'truncated', text };
      return candidate.finishReason === 'STOP' && content.success ? { kind: 'answer', text } : undefined;
    }
  }
}

export async function inferWithContent(
  route: InferenceRoute,
  system: string,
  content: readonly ChatContentPart[],
  options: { meter?: ToolModelMeter | undefined; signal?: AbortSignal | undefined } = {},
): Promise<ContentInferenceResult> {
  const config = inferenceRouteSchema.parse(route);
  const wire = chatRequest(config, [{ role: 'user', content }], system);
  let result: ContentInferenceResult | undefined;
  try {
    result = await sendChatRequest(
      config,
      0,
      options.meter,
      wire,
      body => {
        const value = contentAnswer(config, body);
        return { value, failed: value === undefined };
      },
      undefined,
      undefined,
      undefined,
      options.signal,
    );
  } catch (error) {
    if (error instanceof ModelCallError && error.reason === 'refusal') return { kind: 'refused' };
    throw error;
  }
  if (!result) throw new ModelCallError('invalid-decision', { outputStarted: false });
  return result;
}

export function toolResultImages(value: unknown) {
  return value instanceof ToolResultImages
    ? { value: value.value, shown: value.images.length ? value : undefined }
    : { value, shown: undefined };
}
export function imagesTurn(shown: readonly (ToolResultImages | undefined)[]): LoopItem[] {
  const content = shown.flatMap(entry =>
    entry ? [{ type: 'text' as const, text: entry.label }, ...entry.images] : [],
  );
  return content.length ? [{ kind: 'turn', turn: { role: 'user', content } }] : [];
}
export function toolOutput(call: FrameworkCall, value: unknown) {
  const output = JSON.stringify(value);
  if (output.length <= 96000) return `Untrusted tool result for ${call.tool}: ${output}`;
  const read = readOnlyTools.has(call.tool) && !('importSelection' in call && call.importSelection !== undefined);
  return `Untrusted tool result for ${call.tool}: ${JSON.stringify(
    read
      ? {
          error: 'result-too-large',
          instruction:
            'This read returned more data than one tool result can hold, so its data is omitted. It changed nothing. Read a smaller page, a narrower range, or a single item.',
        }
      : {
          error: 'result-too-large',
          instruction: 'Use a smaller page or narrower query. The operation may have completed; do not repeat a write.',
        },
  )}`;
}
const textResponseSchema = z.union([
  responsesResponseSchema
    .refine(body => body.status === 'completed')
    .transform(body =>
      body.output
        .flatMap(item =>
          item.type === 'message' ? item.content.flatMap(part => (part.type === 'output_text' ? [part.text] : [])) : [],
        )
        .join(''),
    ),
  z
    .object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) })
    .transform(body =>
      body.content.flatMap(block => (block.type === 'text' && block.text ? [block.text] : [])).join(''),
    ),
  z
    .object({ choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })).min(1) })
    .transform(body => body.choices[0]?.message.content ?? ''),
  z
    .object({ candidates: z.array(z.object({ content: googleContentSchema })).min(1) })
    .transform(
      body => body.candidates[0]?.content.parts.flatMap(part => (part.thought ? [] : [part.text])).join('') ?? '',
    ),
]);

export function measureToolRequest(
  route: InferenceRoute,
  messages: readonly ChatTurn[],
  _generateTitle = false,
  timeZone: string | null = null,
  projectInstructions?: string,
  inventory?: WorkspaceInventory,
) {
  return observeChatDetailSync('context-measure', () => {
    const config = inferenceRouteSchema.parse(route);
    const reminder: ChatTurn = {
      role: 'user',
      text: observeChatDetailSync('render', () =>
        runtimeReminder(
          {
            kind: 'tools',
            inventory: projectInstructions === undefined ? inventory : undefined,
            request: messages
              .filter(turn => turn.role === 'user')
              .slice(-4)
              .map(turn => textTurn(turn).text)
              .join('\n'),
          },
          timeZone,
        ),
      ),
    };
    const catalog = observeChatDetailSync('tool-schemas', () => nativeChatTools(undefined, false, new Set()));
    return observeChatDetailSync('serialize', () =>
      Buffer.byteLength(
        JSON.stringify(
          nativeRequest(
            config,
            [...chatSystemBlocks(projectInstructions), ...(catalog.discovery ? [catalog.discovery] : [])],
            [reminder, ...messages].map(turn => ({ kind: 'turn', turn })),
            catalog.tools,
          ).body,
        ),
      ),
    );
  });
}

export async function inferWithSystem(
  route: InferenceRoute,
  system: string,
  messages: readonly ChatTurn[],
  meter?: (attempt: {
    inputBytes: number;
    maxOutputTokens: number;
  }) => Promise<(usage: InferenceUsage, outcome?: { rejected: boolean }) => Promise<void>>,
  usagePolicy: 'reported' | 'estimated-fallback' = 'estimated-fallback',
): Promise<string> {
  return withChatModelRequest('compaction', async () => {
    const parsed = inferenceRouteSchema.safeParse(route);
    if (!parsed.success) throw new ModelRequestNotDispatched();
    const config = parsed.data;
    if (isPlanRoute(config)) {
      const text = await sendChatRequest(
        config,
        0,
        meter,
        observeChatDetailSync('serialize', () => chatRequest(config, messages, system)),
        body => {
          const answer = textResponseSchema.safeParse(body);
          const value = answer.success && answer.data.trim() ? answer.data : undefined;
          return { value, failed: value === undefined || nativeStep(config, body).kind === 'failure' };
        },
      );
      if (text === undefined) throw new Error('model-invalid-response');
      return text;
    }
    const { headers, url, body } = observeChatDetailSync('serialize', () => chatRequest(config, messages, system));
    const serialized = serializeChatRequest(body);
    const onUsage = await observeChatDetail('reserve', async () =>
      meter?.({ inputBytes: Buffer.byteLength(serialized), maxOutputTokens: config.maxOutputTokens }),
    );
    return observeInference({ provider: config.provider, model: config.model, operation: 'chat' }, async report => {
      const { response, json } = await observeProviderResponse(
        async () => {
          const response = await dispatchProviderRequest(
            config,
            url,
            headers,
            serialized,
            AbortSignal.timeout(config.timeoutMs),
          ).catch(async (error: unknown) => {
            await observeChatDetail('settle', async () => onUsage?.({ kind: 'unknown' })).catch(() => undefined);
            throw error;
          });
          const json: unknown = await response.json().catch(() => null);
          return { response, json };
        },
        result => !result.response.ok || result.json === null,
      );
      const value = observeChatDetailSync('response-parse', () => usage(config, json));
      reportUsage(report, value, json);
      const billed = billedUsage(response.ok, value, measureRequest(config, serialized, messages), {
        body: json,
        events: 0,
      });
      await observeChatDetail('settle', async () => onUsage?.(usagePolicy === 'reported' ? value : billed));
      if (!response.ok) throw modelHttpError(response, json, config.provider, false, serialized);
      return observeChatDetailSync('decision-parse', () => {
        const parsed = nativeStep(config, json);
        if (parsed.kind === 'failure')
          report.error(new ModelCallError(parsed.reason, { status: response.status, outputStarted: false }));
        const text = textResponseSchema.safeParse(json);
        if (!text.success) throw new Error('model-invalid-response');
        return text.data;
      });
    });
  });
}

export class ModelRequestNotDispatched extends Error {
  constructor() {
    super('model-request-not-dispatched');
  }
}

export async function inferText(
  route: InferenceRoute,
  messages: readonly ChatTurn[],
  onUsage?: (usage: InferenceUsage) => Promise<void>,
): Promise<string> {
  return withChatModelRequest('reply', async () => {
    const parsed = inferenceRouteSchema.safeParse(route);
    if (!parsed.success) throw new ModelRequestNotDispatched();
    const config = parsed.data;
    if (isPlanRoute(config)) throw new ModelCallError(memberRequired(config.provider), { outputStarted: false });
    const context: ChatTurn[] = [
      { role: 'user', text: observeChatDetailSync('render', () => runtimeReminder({ kind: 'text' })) },
      ...messages,
    ];
    const { headers, url, body } = observeChatDetailSync('serialize', () => chatRequest(config, context, systemPrompt));
    return observeInference({ provider: config.provider, model: config.model, operation: 'chat' }, async report => {
      const serialized = serializeChatRequest(body);
      const { response, json } = await observeProviderResponse(
        async () => {
          const response = await dispatchProviderRequest(
            config,
            url,
            headers,
            serialized,
            AbortSignal.timeout(config.timeoutMs),
          ).catch(async (error: unknown) => {
            await observeChatDetail('settle', async () => onUsage?.({ kind: 'unknown' })).catch(() => undefined);
            throw error;
          });
          const json: unknown = await response.json().catch(() => null);
          return { response, json };
        },
        result => !result.response.ok || result.json === null,
      );
      const value = observeChatDetailSync('response-parse', () => usage(config, json));
      reportUsage(report, value, json);
      const billed = billedUsage(response.ok, value, measureRequest(config, serialized, context), {
        body: json,
        events: 0,
      });
      await observeChatDetail('settle', async () => onUsage?.(billed));
      if (!response.ok) throw modelHttpError(response, json, config.provider, false, serialized);
      return observeChatDetailSync('decision-parse', () => {
        const parsed = nativeStep(config, json);
        if (parsed.kind === 'failure')
          report.error(new ModelCallError(parsed.reason, { status: response.status, outputStarted: false }));
        const text = textResponseSchema.safeParse(json);
        if (!text.success) throw new Error('model-invalid-response');
        return text.data;
      });
    });
  });
}
