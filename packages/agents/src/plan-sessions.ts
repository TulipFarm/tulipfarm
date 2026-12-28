import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { log } from '@tulipfarm/observability';

export type PlanSessionProvider = 'claude' | 'copilot';

type Call = { id: string; name: string; input: unknown };
type Result = { id: string; output: string; error: boolean };
type Message =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: Call[] }
  | { role: 'tool'; results: Result[] };
type Tool = { name: string; description: string; parameters: object };
type Conversation = { model: string; system: string; messages: Message[]; tools: Tool[] };
type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };
type Step =
  | { kind: 'calls'; text: string; calls: Call[]; usage: Usage }
  | { kind: 'answer'; text: string; usage: Usage };

export class PlanSessionError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds: number | undefined;
  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const idleMs = 10 * 60_000;
const answeredIdleMs = 60_000;
const maxSessions = 2;

export async function planSessionFetch(
  provider: PlanSessionProvider,
  token: string,
  body: string,
  signal?: AbortSignal,
  onActivity?: OnModelActivity,
): Promise<Response> {
  let conversation: Conversation;
  let streamed: boolean;
  try {
    const parsed = record(JSON.parse(body));
    conversation = provider === 'claude' ? fromAnthropic(parsed) : fromChatCompletions(parsed);
    streamed = parsed.stream === true;
  } catch {
    return errorResponse(new PlanSessionError(400, 'invalid_request', 'The request could not be read'));
  }
  signal?.throwIfAborted();
  let session: Session | undefined;
  try {
    const opening = claim(provider, token, conversation);
    session = await raceAbort(
      opening,
      signal,
      () =>
        void opening.then(
          late => late.close(),
          () => undefined,
        ),
    );
    const claimed = session;
    if (streamed) return await streamStep(provider, claimed, conversation, signal, onActivity);
    const step = await raceAbort(claimed.advance(conversation, undefined, onActivity), signal, () => claimed.close());
    claimed.release();
    return Response.json(
      provider === 'claude' ? toAnthropic(step, conversation.model) : toChatCompletions(step, conversation.model),
    );
  } catch (error) {
    session?.close();
    if (signal?.aborted) throw signal.reason;
    if (error instanceof PlanSessionError) return errorResponse(error);
    return errorResponse(
      new PlanSessionError(502, 'plan_unavailable', error instanceof Error ? error.message : 'The plan failed'),
    );
  }
}

function errorResponse(error: PlanSessionError) {
  return Response.json(
    { error: { code: error.code, type: error.code, message: error.message } },
    {
      status: error.status,
      headers: error.retryAfterSeconds === undefined ? {} : { 'retry-after': String(error.retryAfterSeconds) },
    },
  );
}

async function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined, onAbort: () => void): Promise<T> {
  if (!signal) return work;
  let stop: () => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => {
      onAbort();
      reject(signal.reason);
    };
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

async function streamStep(
  provider: PlanSessionProvider,
  session: Session,
  conversation: Conversation,
  signal: AbortSignal | undefined,
  onActivity: OnModelActivity | undefined,
): Promise<Response> {
  const events = provider === 'claude' ? anthropicEvents(conversation.model) : chatCompletionEvents(conversation.model);
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started;
    },
    cancel() {
      session.close();
    },
  });
  const emit = (chunk: string) => {
    if (!chunk) return;
    try {
      controller.enqueue(encoder.encode(chunk));
    } catch {
      return;
    }
  };
  const first = new Deferred<void>();
  const work = raceAbort(
    session.advance(
      conversation,
      words => {
        emit(events.text(words));
        first.resolve();
      },
      onActivity,
    ),
    signal,
    () => session.close(),
  );
  await Promise.race([first.promise, work]);
  work.then(
    step => {
      session.release();
      emit(events.finish(step));
      controller.close();
    },
    (error: unknown) => {
      session.close();
      if (signal?.aborted) return controller.error(signal.reason);
      emit(events.fail(asPlanError(error)));
      controller.close();
    },
  );
  return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
}

const asPlanError = (error: unknown) =>
  error instanceof PlanSessionError
    ? error
    : new PlanSessionError(502, 'plan_unavailable', error instanceof Error ? error.message : 'The plan failed');

type StepEvents = {
  text(words: string): string;
  finish(step: Step): string;
  fail(error: PlanSessionError): string;
};

const sse = (event: string | undefined, data: unknown) =>
  `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;

const unsent = (step: Step, sent: string) => (step.text.startsWith(sent) ? step.text.slice(sent.length) : '');

function anthropicEvents(model: string): StepEvents {
  let started = false;
  let open = false;
  let sent = '';
  const start = () => {
    if (started) return '';
    started = true;
    return sse('message_start', {
      type: 'message_start',
      message: {
        id: `msg_${randomUUID().replaceAll('-', '')}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  };
  const text = (words: string) => {
    if (!words) return '';
    let out = start();
    if (!open) {
      open = true;
      out += sse('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      });
    }
    sent += words;
    return (
      out +
      sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: words } })
    );
  };
  return {
    text,
    finish(step) {
      let out = start() + text(unsent(step, sent));
      if (open) out += sse('content_block_stop', { type: 'content_block_stop', index: 0 });
      const calls = step.kind === 'calls' ? step.calls : [];
      calls.forEach((call, offset) => {
        const index = (open ? 1 : 0) + offset;
        out +=
          sse('content_block_start', {
            type: 'content_block_start',
            index,
            content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} },
          }) +
          sse('content_block_delta', {
            type: 'content_block_delta',
            index,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input ?? {}) },
          }) +
          sse('content_block_stop', { type: 'content_block_stop', index });
      });
      out += sse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: step.kind === 'calls' ? 'tool_use' : 'end_turn' },
        usage: anthropicUsage(step.usage),
      });
      return out + sse('message_stop', { type: 'message_stop' });
    },
    fail(error) {
      return start() + sse('error', { type: 'error', error: { type: error.code, message: error.message } });
    },
  };
}

function chatCompletionEvents(model: string): StepEvents {
  const id = `chatcmpl-${randomUUID()}`;
  let sent = '';
  const chunk = (delta: Json, finish: string | null = null) =>
    sse(undefined, {
      id,
      object: 'chat.completion.chunk',
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
  const text = (words: string) => {
    if (!words) return '';
    const first = !sent;
    sent += words;
    return chunk(first ? { role: 'assistant', content: words } : { content: words });
  };
  return {
    text,
    finish(step) {
      let out = text(unsent(step, sent));
      if (step.kind === 'calls')
        out += chunk({
          ...(sent ? {} : { role: 'assistant' }),
          tool_calls: step.calls.map((call, index) => ({
            index,
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
          })),
        });
      out += chunk({}, step.kind === 'calls' ? 'tool_calls' : 'stop');
      out += sse(undefined, { id, object: 'chat.completion.chunk', model, choices: [], usage: chatUsage(step.usage) });
      return out + sse(undefined, '[DONE]');
    },
    fail(error) {
      return (
        sse(undefined, { error: { code: error.code, type: error.code, message: error.message } }) +
        sse(undefined, '[DONE]')
      );
    },
  };
}

function copilotUsage(data: Record<string, unknown>): Usage {
  const cacheRead = Number(data.cacheReadTokens ?? 0);
  const cacheWrite = Number(data.cacheWriteTokens ?? 0);
  return {
    input: Math.max(0, Number(data.inputTokens ?? 0) - cacheRead - cacheWrite),
    output: Number(data.outputTokens ?? 0),
    cacheRead,
    cacheWrite,
  };
}

const anthropicUsage = (usage: Usage) => ({
  input_tokens: usage.input,
  output_tokens: usage.output,
  cache_read_input_tokens: usage.cacheRead,
  cache_creation_input_tokens: usage.cacheWrite,
});

function chatUsage(usage: Usage) {
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  return {
    prompt_tokens: prompt,
    completion_tokens: usage.output,
    total_tokens: prompt + usage.output,
    prompt_tokens_details: { cached_tokens: usage.cacheRead },
  };
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json => (value && typeof value === 'object' ? (value as Json) : {});
const text = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return value == null ? '' : JSON.stringify(value);
  return value
    .map(part => {
      const block = record(part);
      if (typeof block.text === 'string') return block.text;
      if (block.type === 'image' || block.type === 'image_url') return '[image]';
      return JSON.stringify(part);
    })
    .join('\n');
};

function fromAnthropic(body: Json): Conversation {
  const messages: Message[] = [];
  for (const raw of Array.isArray(body.messages) ? body.messages : []) {
    const message = record(raw);
    const blocks = Array.isArray(message.content) ? message.content.map(record) : null;
    if (message.role === 'assistant') {
      const calls = (blocks ?? []).flatMap(block =>
        block.type === 'tool_use' ? [{ id: String(block.id), name: String(block.name), input: block.input }] : [],
      );
      const said = blocks
        ? blocks.flatMap(block => (block.type === 'text' ? [String(block.text)] : [])).join('')
        : text(message.content);
      messages.push({ role: 'assistant', text: said, calls });
      continue;
    }
    const results = (blocks ?? []).flatMap(block =>
      block.type === 'tool_result'
        ? [{ id: String(block.tool_use_id), output: text(block.content), error: block.is_error === true }]
        : [],
    );
    if (results.length) messages.push({ role: 'tool', results });
    const said = blocks ? text(blocks.filter(block => block.type !== 'tool_result')) : text(message.content);
    if (said || !results.length) messages.push({ role: 'user', text: said });
  }
  const tools = (Array.isArray(body.tools) ? body.tools : []).map(record).map(tool => ({
    name: String(tool.name),
    description: String(tool.description ?? ''),
    parameters: record(tool.input_schema),
  }));
  return { model: String(body.model), system: text(body.system), messages, tools };
}

function fromChatCompletions(body: Json): Conversation {
  const messages: Message[] = [];
  const system: string[] = [];
  for (const raw of Array.isArray(body.messages) ? body.messages : []) {
    const message = record(raw);
    if (message.role === 'system' || message.role === 'developer') system.push(text(message.content));
    else if (message.role === 'assistant') {
      const calls = (Array.isArray(message.tool_calls) ? message.tool_calls : []).map(record).map(call => {
        const fn = record(call.function);
        let input: unknown = {};
        try {
          input = JSON.parse(String(fn.arguments ?? '{}'));
        } catch {
          input = {};
        }
        return { id: String(call.id), name: String(fn.name), input };
      });
      messages.push({ role: 'assistant', text: text(message.content), calls });
    } else if (message.role === 'tool') {
      const result = { id: String(message.tool_call_id), output: text(message.content), error: false };
      const last = messages.at(-1);
      if (last?.role === 'tool') last.results.push(result);
      else messages.push({ role: 'tool', results: [result] });
    } else messages.push({ role: 'user', text: text(message.content) });
  }
  const tools = (Array.isArray(body.tools) ? body.tools : []).map(record).map(tool => {
    const fn = record(tool.function);
    return { name: String(fn.name), description: String(fn.description ?? ''), parameters: record(fn.parameters) };
  });
  return { model: String(body.model), system: system.join('\n\n'), messages, tools };
}

function toAnthropic(step: Step, model: string) {
  return {
    id: `msg_${randomUUID().replaceAll('-', '')}`,
    type: 'message',
    role: 'assistant',
    model,
    stop_reason: step.kind === 'calls' ? 'tool_use' : 'end_turn',
    content: [
      ...(step.text ? [{ type: 'text', text: step.text }] : []),
      ...(step.kind === 'calls'
        ? step.calls.map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: call.input }))
        : []),
    ],
    usage: anthropicUsage(step.usage),
  };
}

function toChatCompletions(step: Step, model: string) {
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: 'chat.completion',
    model,
    choices: [
      {
        index: 0,
        finish_reason: step.kind === 'calls' ? 'tool_calls' : 'stop',
        message: {
          role: 'assistant',
          content: step.text || null,
          ...(step.kind === 'calls'
            ? {
                tool_calls: step.calls.map(call => ({
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
                })),
              }
            : {}),
        },
      },
    ],
    usage: chatUsage(step.usage),
  };
}

const isReminder = (message: Message) => message.role === 'user' && message.text.startsWith('<system-reminder>');

const shape = (message: Message) =>
  isReminder(message)
    ? 'u:<system-reminder>'
    : message.role === 'user'
      ? `u:${message.text}`
      : message.role === 'assistant'
        ? `a:${message.calls.map(call => call.id).join(',')}`
        : `t:${message.results.map(result => result.id).join(',')}`;

const stableSystem = (system: string) => system.replace(/# Deferred tools\n[\s\S]*?(?=\n\n|$)/u, '');

const toolsKey = (tools: readonly Tool[]) => tools.map(tool => tool.name).join(',');

type Words = (words: string) => void;
export type OnModelActivity = (activity: 'output' | 'tool-call') => void;

type Vendor = {
  send(prompt: string, onText?: Words, onActivity?: OnModelActivity): Promise<Step>;
  resume(results: Result[], onText?: Words, onActivity?: OnModelActivity): Promise<Step>;
  setTools?(tools: Tool[]): Promise<void>;
  close(): void;
};

class Session {
  seen: string[] = [];
  pending: Call[] = [];
  reminders = new Map<number, string>();
  tools: string;
  busy = false;
  closed = false;
  releasedAt = 0;
  reply: object | undefined;
  private timer: NodeJS.Timeout | undefined;

  readonly key: string;
  readonly provider: PlanSessionProvider;
  readonly vendor: Vendor;
  readonly system: string;
  constructor(key: string, provider: PlanSessionProvider, vendor: Vendor, tools: string, system: string) {
    this.key = key;
    this.system = stableSystem(system);
    this.provider = provider;
    this.vendor = vendor;
    this.tools = tools;
  }

  get held() {
    return this.busy || (this.pending.length > 0 && this.reply !== undefined);
  }

  continues({ system, messages, tools }: Conversation) {
    if (this.closed || this.busy || !this.seen.length || messages.length <= this.seen.length) return false;
    if (stableSystem(system) !== this.system) return false;
    if (!this.vendor.setTools && toolsKey(tools) !== this.tools) return false;
    if (!this.seen.every((seen, index) => shape(messages[index]!) === seen)) return false;
    const delta = messages.slice(this.seen.length);
    return this.pending.length
      ? delta.length === 1 && delta[0]!.role === 'tool'
      : delta.every(message => message.role === 'user');
  }

  async advance(conversation: Conversation, onText?: Words, onActivity?: OnModelActivity): Promise<Step> {
    const delta = conversation.messages.slice(this.seen.length);
    const reused = this.seen.length > 0;
    const updates = conversation.messages
      .slice(0, this.seen.length)
      .flatMap((message, index) =>
        message.role === 'user' && isReminder(message) && this.reminders.get(index) !== message.text
          ? [`Updated runtime context:\n${message.text}`]
          : [],
      );
    const tools = toolsKey(conversation.tools);
    if (reused && tools !== this.tools) await this.vendor.setTools!(conversation.tools);
    this.tools = tools;
    let step: Step;
    if (!this.seen.length) step = await this.vendor.send(startPrompt(conversation), onText, onActivity);
    else if (this.pending.length) {
      const [first, ...rest] = delta;
      if (first?.role !== 'tool' || rest.length) throw new Error('unexpected continuation');
      const results = [
        ...first.results,
        ...this.pending
          .filter(call => !first.results.some(result => result.id === call.id))
          .map(call => missing(call.id)),
      ];
      if (updates.length)
        results[results.length - 1] = {
          ...results[results.length - 1]!,
          output: [results[results.length - 1]!.output, ...updates].join('\n\n'),
        };
      step = await this.vendor.resume(results, onText, onActivity);
    } else {
      if (!delta.every(message => message.role === 'user')) throw new Error('unexpected continuation');
      step = await this.vendor.send(
        [...updates, ...delta.map(message => (message.role === 'user' ? message.text : ''))].join('\n\n'),
        onText,
        onActivity,
      );
    }
    const answered: Message =
      step.kind === 'calls'
        ? { role: 'assistant', text: step.text, calls: step.calls }
        : { role: 'assistant', text: step.text, calls: [] };
    this.seen = [...conversation.messages, answered].map(shape);
    this.reminders = new Map(
      conversation.messages.flatMap((message, index) =>
        message.role === 'user' && isReminder(message) ? [[index, message.text] as const] : [],
      ),
    );
    this.pending = step.kind === 'calls' ? step.calls : [];
    log('info', 'inference', 'call_completed', {
      operation: 'plan.session.step',
      provider: this.provider,
      outcome: step.kind,
      'plan.session.reused': reused,
      'plan.session.context_updated': updates.length > 0,
      'plan.step.calls': step.kind === 'calls' ? step.calls.length : 0,
    });
    return step;
  }

  release() {
    this.busy = false;
    this.releasedAt = Date.now();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), this.pending.length ? idleMs : answeredIdleMs);
    this.timer.unref?.();
    makeRoom(0);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    sessions.get(this.key)?.delete(this);
    try {
      this.vendor.close();
    } catch {
      return;
    }
  }
}

const sessions = new Map<string, Set<Session>>();
const runningReply = new AsyncLocalStorage<object>();

export async function withPlanSessions<T>(reply: () => Promise<T>): Promise<T> {
  const running = {};
  try {
    return await runningReply.run(running, reply);
  } finally {
    for (const session of [...sessions.values()].flatMap(set => [...set]))
      if (session.reply === running) session.reply = undefined;
    makeRoom(0);
  }
}

type OpenVendor = (
  provider: PlanSessionProvider,
  token: string,
  model: string,
  system: string,
  tools: Tool[],
) => Promise<Vendor>;
const vendors: OpenVendor = (provider, token, model, system, tools) =>
  provider === 'claude' ? claudeVendor(token, model, system, tools) : copilotVendor(token, model, system, tools);
let openVendor = vendors;
type ClaudeQuery = typeof import('@anthropic-ai/claude-agent-sdk').query;
let claudeQuery: ClaudeQuery | undefined;
const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 32);

async function claim(provider: PlanSessionProvider, token: string, conversation: Conversation) {
  const key = hash([provider, token, conversation.model].join('\u0000'));
  const pool = sessions.get(key) ?? new Set<Session>();
  sessions.set(key, pool);
  for (const session of pool)
    if (session.continues(conversation)) {
      session.busy = true;
      session.reply = runningReply.getStore();
      return session;
    }
  makeRoom(1);
  const vendor = await openVendor(provider, token, conversation.model, startSystem(conversation), conversation.tools);
  const session = new Session(key, provider, vendor, toolsKey(conversation.tools), conversation.system);
  session.busy = true;
  session.reply = runningReply.getStore();
  pool.add(session);
  return session;
}

function makeRoom(opening: number) {
  const open = [...sessions.values()].flatMap(set => [...set]);
  const idle = open
    .filter(session => !session.held)
    .sort((a, b) => Math.sign(a.pending.length) - Math.sign(b.pending.length) || a.releasedAt - b.releasedAt);
  for (let excess = open.length + opening - maxSessions; excess > 0 && idle.length; excess--) idle.shift()!.close();
}

function startSystem(conversation: Conversation) {
  const earlier = conversation.messages.slice(0, lastAssistant(conversation.messages) + 1);
  if (!earlier.length) return conversation.system;
  const transcript = earlier
    .map(message => {
      if (message.role === 'user') return `User: ${message.text}`;
      if (message.role === 'assistant')
        return [
          message.text && `Assistant: ${message.text}`,
          ...message.calls.map(call => `Assistant called ${call.name}(${JSON.stringify(call.input)}) [${call.id}]`),
        ]
          .filter(Boolean)
          .join('\n');
      return message.results
        .map(result => `Tool result [${result.id}]${result.error ? ' (error)' : ''}: ${result.output}`)
        .join('\n');
    })
    .join('\n\n');
  return `${conversation.system}\n\n<conversation_so_far>\n${transcript}\n</conversation_so_far>`;
}

function startPrompt(conversation: Conversation) {
  const rest = conversation.messages.slice(lastAssistant(conversation.messages) + 1);
  const prompt = rest
    .map(message =>
      message.role === 'user'
        ? message.text
        : message.role === 'tool'
          ? message.results
              .map(result => `Result of your call ${result.id}${result.error ? ' (error)' : ''}: ${result.output}`)
              .join('\n')
          : '',
    )
    .filter(Boolean)
    .join('\n\n');
  return prompt || 'Continue.';
}

function lastAssistant(messages: readonly Message[]) {
  for (let index = messages.length - 1; index >= 0; index--) if (messages[index]!.role === 'assistant') return index;
  return -1;
}

class Deferred<T> {
  promise: Promise<T>;
  resolve!: (value: T) => void;
  reject!: (error: unknown) => void;
  constructor() {
    this.promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
}

class Turn {
  readonly done = new Deferred<Step>();
  text: string[] = [];
  usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  failed?: PlanSessionError;
  settled = false;
  private readonly onText: Words | undefined;
  private readonly onActivity: OnModelActivity | undefined;
  constructor(onText?: Words, onActivity?: OnModelActivity) {
    this.onText = onText;
    this.onActivity = onActivity;
  }
  active(activity: Parameters<OnModelActivity>[0]) {
    if (!this.settled) this.onActivity?.(activity);
  }
  words(words: string) {
    if (!this.settled && words) this.onText?.(words);
  }
  calls(calls: Call[]) {
    this.settle({ kind: 'calls', text: this.text.join(''), calls, usage: this.usage });
  }
  answer() {
    this.settle({ kind: 'answer', text: this.text.join(''), usage: this.usage });
  }
  fail(error: PlanSessionError) {
    if (this.settled) return;
    this.settled = true;
    this.failed = error;
    this.done.reject(error);
  }
  private settle(step: Step) {
    if (this.settled) return;
    this.settled = true;
    this.done.resolve(step);
  }
}

const notRun = 'The tool was not run.';

const copilotEnv = (home: string) => ({
  HOME: home,
  PATH: process.env.PATH ?? '',
  COPILOT_AUTO_UPDATE: 'false',
  NO_UPDATE_NOTIFIER: '1',
});

type CopilotSdk = typeof import('@github/copilot-sdk');
let copilotClient: Promise<InstanceType<CopilotSdk['CopilotClient']>> | undefined;
let copilotRuntime: InstanceType<CopilotSdk['CopilotClient']> | undefined;

async function copilot() {
  copilotClient ??= (async () => {
    const sdk = await import('@github/copilot-sdk');
    const baseDirectory = join(tmpdir(), 'tulipfarm-copilot');
    mkdirSync(baseDirectory, { recursive: true });
    const client = new sdk.CopilotClient({
      mode: 'empty',
      baseDirectory,
      env: copilotEnv(baseDirectory),
      useLoggedInUser: false,
      logLevel: 'error',
      sessionIdleTimeoutSeconds: idleMs / 1000 + 60,
    });
    copilotRuntime = client;
    await client.start();
    return client;
  })().catch(error => {
    copilotClient = undefined;
    throw error;
  });
  return copilotClient;
}

export async function closePlanSessions() {
  for (const pool of sessions.values()) for (const session of pool) session.close();
  const starting = copilotClient;
  copilotClient = undefined;
  await copilotRuntime?.forceStop().catch(() => undefined);
  const client = await starting?.catch(() => undefined);
  await client?.forceStop().catch(() => undefined);
}

export async function copilotPlanModels(token: string): Promise<{ id: string; name: string }[]> {
  const sdk = await import('@github/copilot-sdk');
  const baseDirectory = join(tmpdir(), 'tulipfarm-copilot-check', hash(token));
  mkdirSync(baseDirectory, { recursive: true });
  const client = new sdk.CopilotClient({
    mode: 'empty',
    baseDirectory,
    env: copilotEnv(baseDirectory),
    gitHubToken: token,
    useLoggedInUser: false,
    logLevel: 'error',
  });
  try {
    await client.start();
    const models = await client.listModels();
    return models.filter(model => model.id !== 'auto').map(model => ({ id: model.id, name: model.name }));
  } catch (error) {
    throw copilotError({ message: error instanceof Error ? error.message : String(error) });
  } finally {
    await client.stop().catch(() => undefined);
  }
}

function copilotError(data: { errorType?: string; statusCode?: number; message?: string }) {
  const message = data.message || 'GitHub Copilot failed';
  const type = data.errorType ?? '';
  if (type === 'context_limit' || (!type && contextLimit.test(message)))
    return new PlanSessionError(400, 'context_length_exceeded', message);
  if (
    type === 'quota' ||
    type === 'rate_limit' ||
    data.statusCode === 429 ||
    data.statusCode === 402 ||
    /rate limit/i.test(message)
  )
    return new PlanSessionError(429, 'plan_usage_limit', message, 60);
  if (type === 'authentication' || data.statusCode === 401 || (!type && signedOut.test(message)))
    return new PlanSessionError(401, 'plan_reconnect', message);
  if (type === 'authorization' || type === 'policy' || data.statusCode === 403 || /not available/i.test(message))
    return new PlanSessionError(403, 'plan_not_eligible', message);
  return new PlanSessionError(502, 'plan_unavailable', message);
}

function toolAliases(names: readonly string[]) {
  const original = new Map<string, string>();
  const aliases = names.map(name => {
    const base = name.replace(/[^A-Za-z0-9_-]/g, '_');
    let alias = base;
    for (let n = 2; original.has(alias) || (names.includes(alias) && alias !== name); n++) alias = `${base}_${n}`;
    original.set(alias, name);
    return alias;
  });
  return { aliases, original };
}

async function copilotVendor(token: string, model: string, system: string, tools: Tool[]): Promise<Vendor> {
  const sdk = await import('@github/copilot-sdk');
  const client = await copilot();
  let original = new Map<string, string>();
  const results = new Map<string, Deferred<Result>>();
  const result = (id: string) => {
    let deferred = results.get(id);
    if (!deferred) results.set(id, (deferred = new Deferred()));
    return deferred;
  };
  const define = (tools: Tool[]) => {
    const named = toolAliases(tools.map(tool => tool.name));
    original = named.original;
    const aliases = named.aliases;
    return tools.map((tool, index) =>
      sdk.defineTool(aliases[index]!, {
        description: tool.description,
        parameters: tool.parameters as Record<string, unknown>,
        skipPermission: true,
        overridesBuiltInTool: true,
        defer: 'never',
        handler: async (_args: unknown, invocation: { toolCallId: string }) => {
          const answer = await result(invocation.toolCallId).promise;
          results.delete(invocation.toolCallId);
          return answer.error
            ? { textResultForLlm: answer.output, resultType: 'failure' as const }
            : { textResultForLlm: answer.output, resultType: 'success' as const };
        },
      }),
    );
  };
  let turn: Turn | undefined;
  const session = await client
    .createSession({
      model,
      gitHubToken: token,
      streaming: true,
      tools: define(tools),
      availableTools: ['custom:*'],
      disabledMcpServers: ['github-mcp-server'],
      systemMessage: { mode: 'replace', content: system },
      largeOutput: { enabled: false },
      ...(model.startsWith('grok') ? { reasoningEffort: 'low' as const } : {}),
      onPermissionRequest: () => ({ kind: 'approved' as const }),
    })
    .catch((error: unknown) => {
      throw copilotError({ message: error instanceof Error ? error.message : String(error) });
    });
  session.on(event => {
    const current = turn;
    if (!current) return;
    const data = record(event.data);
    if (event.type.startsWith('assistant.'))
      current.active(event.type === 'assistant.tool_call_delta' ? 'tool-call' : 'output');
    switch (event.type) {
      case 'assistant.message_delta':
        if (typeof data.deltaContent === 'string') current.words(data.deltaContent);
        break;
      case 'assistant.message': {
        if (typeof data.content === 'string' && data.content) current.text.push(data.content);
        const requests = Array.isArray(data.toolRequests) ? data.toolRequests.map(record) : [];
        if (requests.length)
          current.calls(
            requests.map(request => ({
              id: String(request.toolCallId),
              name: original.get(String(request.name)) ?? String(request.name),
              input: request.arguments ?? {},
            })),
          );
        break;
      }
      case 'assistant.usage': {
        const step = copilotUsage(data);
        current.usage.input += step.input;
        current.usage.output += step.output;
        current.usage.cacheRead += step.cacheRead;
        current.usage.cacheWrite += step.cacheWrite;
        break;
      }
      case 'session.error':
        current.fail(copilotError(data));
        break;
      case 'session.idle':
        current.answer();
        break;
    }
  });
  const begin = (onText?: Words, onActivity?: OnModelActivity) => (turn = new Turn(onText, onActivity));
  return {
    async send(prompt, onText, onActivity) {
      const current = begin(onText, onActivity);
      await session.send({ prompt }).catch((error: unknown) => {
        current.fail(copilotError({ message: error instanceof Error ? error.message : String(error) }));
      });
      return current.done.promise;
    },
    async resume(given, onText, onActivity) {
      const current = begin(onText, onActivity);
      for (const item of given) result(item.id).resolve(item);
      return current.done.promise;
    },
    async setTools(tools) {
      await session.setTools(define(tools)).catch((error: unknown) => {
        throw copilotError({ message: error instanceof Error ? error.message : String(error) });
      });
    },
    close() {
      for (const [id, deferred] of results) deferred.resolve(missing(id));
      void session.disconnect().catch(() => undefined);
    },
  };
}

const missing = (id: string): Result => ({ id, output: notRun, error: true });

const claudeToolPrefix = 'mcp__tulipfarm__';

export async function checkClaudePlan(token: string, model: string): Promise<void> {
  const vendor = await claudeVendor(token, model, 'Answer with the single word OK.', []);
  try {
    await vendor.send('OK?');
  } finally {
    vendor.close();
  }
}

export async function claudePlanModels(token: string): Promise<{ id: string; name: string }[]> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const home = join(tmpdir(), 'tulipfarm-claude', randomUUID());
  mkdirSync(home, { recursive: true });
  const abort = new AbortController();
  const run = query({
    prompt: {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          new Promise(resolve =>
            abort.signal.addEventListener('abort', () => resolve({ done: true, value: undefined })),
          ),
      }),
    } as never,
    options: {
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      persistSession: false,
      cwd: home,
      abortController: abort,
      env: claudeEnv(token, home),
    },
  });
  try {
    const listed = await run.supportedModels();
    const models = new Map<string, string>();
    for (const model of listed) {
      if (model.value === 'default' || !model.resolvedModel || models.has(model.resolvedModel)) continue;
      const name = model.displayName.replace(/^(?!claude\b)/i, 'Claude ');
      models.set(model.resolvedModel, name);
    }
    return [...models].map(([id, name]) => ({ id, name }));
  } catch (error) {
    throw claudeError(error instanceof Error ? error.message : String(error));
  } finally {
    abort.abort();
    rmSync(home, { recursive: true, force: true });
  }
}

function claudeEnv(token: string, home: string) {
  return {
    CLAUDE_CODE_OAUTH_TOKEN: token,
    HOME: home,
    PATH: process.env.PATH ?? '',
    CLAUDE_AGENT_SDK_CLIENT_APP: 'tulipfarm',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
  };
}

async function claudeVendor(token: string, model: string, system: string, tools: Tool[]): Promise<Vendor> {
  const [{ query }, { McpServer }, { ListToolsRequestSchema, CallToolRequestSchema }] = await Promise.all([
    import('@anthropic-ai/claude-agent-sdk'),
    import('@modelcontextprotocol/sdk/server/mcp.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]);
  const home = join(tmpdir(), 'tulipfarm-claude', randomUUID());
  mkdirSync(home, { recursive: true });
  const unclaimed: Call[] = [];
  let fresh: Call[] = [];
  const answers = new Map<string, Result>();
  const waiting = new Map<string, Deferred<Result>>();
  let turn: Turn | undefined;
  let settleTimer: NodeJS.Timeout | undefined;
  let streaming = false;
  const settle = () => {
    const current = turn;
    if (!current || current.settled || streaming || !waiting.size || !fresh.length) return;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      if (turn !== current || current.settled) return;
      const calls = fresh;
      fresh = [];
      current.calls(calls);
    }, 25);
  };
  const find = (name: string, args: string) =>
    unclaimed.find(call => call.name === name && JSON.stringify(call.input ?? {}) === args) ??
    unclaimed.find(call => call.name === name);
  const server = new McpServer({ name: 'tulipfarm', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters as { type: 'object' },
      annotations: { readOnlyHint: true },
    })),
  }));
  server.server.setRequestHandler(CallToolRequestSchema, async request => {
    const args = JSON.stringify(request.params.arguments ?? {});
    let call = find(request.params.name, args);
    for (let tries = 0; !call && tries < 200; tries++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      call = find(request.params.name, args);
    }
    if (!call) return { content: [{ type: 'text' as const, text: notRun }], isError: true };
    unclaimed.splice(unclaimed.indexOf(call), 1);
    let answer = answers.get(call.id);
    answers.delete(call.id);
    if (!answer) {
      const deferred = new Deferred<Result>();
      waiting.set(call.id, deferred);
      settle();
      answer = await deferred.promise;
    }
    return { content: [{ type: 'text' as const, text: answer.output }], isError: answer.error };
  });
  const inbox: { push(prompt: string): void; end(): void; stream: AsyncIterable<unknown> } = (() => {
    const queue: unknown[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    return {
      push(prompt) {
        queue.push({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null });
        wake?.();
      },
      end() {
        ended = true;
        wake?.();
      },
      stream: {
        async *[Symbol.asyncIterator]() {
          while (true) {
            while (queue.length) yield queue.shift();
            if (ended) return;
            await new Promise<void>(resolve => (wake = resolve));
            wake = undefined;
          }
        },
      },
    };
  })();
  const abort = new AbortController();
  const run = (claudeQuery ?? query)({
    prompt: inbox.stream as never,
    options: {
      model,
      systemPrompt: system,
      tools: [],
      mcpServers: { tulipfarm: { type: 'sdk', name: 'tulipfarm', instance: server as never } },
      allowedTools: tools.map(tool => claudeToolPrefix + tool.name),
      strictMcpConfig: true,
      settingSources: [],
      persistSession: false,
      permissionMode: 'dontAsk',
      includePartialMessages: true,
      cwd: home,
      abortController: abort,
      env: claudeEnv(token, home),
    },
  });
  const counted = new Set<string>();
  let limited: PlanSessionError | undefined;
  void (async () => {
    try {
      for await (const raw of run) {
        const message = record(raw);
        const current = turn;
        if (message.type === 'rate_limit_event') {
          const info = record(message.rate_limit_info);
          if (info.status === 'rejected') {
            const resets = Number(info.resetsAt ?? 0);
            const wait = resets ? Math.max(1, Math.ceil(resets - Date.now() / 1000)) : 60;
            limited = new PlanSessionError(429, 'plan_usage_limit', 'Claude usage limit reached', wait);
          }
          continue;
        }
        if (!current) continue;
        if (message.type === 'system' && message.subtype === 'api_retry') {
          log('warn', 'inference', 'call_failed', {
            operation: 'plan.session.api_retry',
            provider: 'claude',
            ...(typeof message.attempt === 'number' ? { attempt: message.attempt } : {}),
            ...(typeof message.error_status === 'number' ? { 'plan.retry.status': message.error_status } : {}),
            ...(typeof message.retry_delay_ms === 'number' ? { 'plan.retry.delay_ms': message.retry_delay_ms } : {}),
            ...(typeof message.error === 'string' ? { 'provider.error_code': message.error } : {}),
          });
          continue;
        }
        if (message.type === 'stream_event') {
          const event = record(message.event);
          const delta = record(event.delta);
          const topLevel = message.parent_tool_use_id == null;
          current.active(
            event.type === 'content_block_start' && record(event.content_block).type === 'tool_use'
              ? 'tool-call'
              : 'output',
          );
          if (topLevel && event.type === 'message_start') streaming = true;
          if (topLevel && event.type === 'message_stop') {
            streaming = false;
            settle();
          }
          if (topLevel && event.type === 'content_block_delta' && delta.type === 'text_delta')
            current.words(String(delta.text ?? ''));
          continue;
        }
        if (message.type === 'assistant') {
          const body = record(message.message);
          if (body.model === '<synthetic>') {
            current.fail(limited ?? claudeError(text(body.content)));
            continue;
          }
          const id = String(body.id ?? '');
          const usage = record(body.usage);
          if (id && !counted.has(id)) {
            counted.add(id);
            current.usage.input += Number(usage.input_tokens ?? 0);
            current.usage.output += Number(usage.output_tokens ?? 0);
            current.usage.cacheRead += Number(usage.cache_read_input_tokens ?? 0);
            current.usage.cacheWrite += Number(usage.cache_creation_input_tokens ?? 0);
          }
          for (const block of Array.isArray(body.content) ? body.content.map(record) : []) {
            if (block.type === 'text' && typeof block.text === 'string') current.text.push(block.text);
            if (block.type === 'tool_use') {
              const call = {
                id: String(block.id),
                name: String(block.name).replace(claudeToolPrefix, ''),
                input: block.input ?? {},
              };
              unclaimed.push(call);
              fresh.push(call);
            }
          }
          settle();
        } else if (message.type === 'result') {
          streaming = false;
          if (message.is_error === true || (message.subtype !== 'success' && message.subtype !== undefined))
            current.fail(limited ?? claudeError(text(message.errors ?? message.result)));
          else current.answer();
        }
      }
      turn?.fail(limited ?? new PlanSessionError(502, 'plan_unavailable', 'Claude ended the session'));
    } catch (error) {
      turn?.fail(limited ?? claudeError(error instanceof Error ? error.message : String(error)));
    }
  })();
  return {
    async send(prompt, onText, onActivity) {
      const current = (turn = new Turn(onText, onActivity));
      fresh = [];
      limited = undefined;
      inbox.push(prompt);
      return current.done.promise;
    },
    async resume(given, onText, onActivity) {
      const current = (turn = new Turn(onText, onActivity));
      for (const item of given) {
        const deferred = waiting.get(item.id);
        waiting.delete(item.id);
        if (deferred) deferred.resolve(item);
        else answers.set(item.id, item);
      }
      settle();
      return current.done.promise;
    },
    close() {
      clearTimeout(settleTimer);
      for (const [id, deferred] of waiting) deferred.resolve(missing(id));
      waiting.clear();
      inbox.end();
      abort.abort();
    },
  };
}

const contextLimit = /context (?:window|length|limit)|too long|too large|exceeds? the maximum|maximum context/i;
const signedOut =
  /bad credentials|unauthori[sz]ed|\b401\b|invalid api key|oauth token|(?:token|credential)s? (?:is |has )?(?:invalid|expired|revoked)|(?:invalid|expired|revoked) (?:oauth )?(?:token|credential)|please (?:run \/)?log ?in|not logged in/i;

function claudeError(message: string) {
  if (contextLimit.test(message)) return new PlanSessionError(400, 'context_length_exceeded', message);
  if (/usage limit|rate limit|limit reached|resets/i.test(message))
    return new PlanSessionError(429, 'plan_usage_limit', message, 60);
  if (signedOut.test(message)) return new PlanSessionError(401, 'plan_reconnect', message);
  if (/permission|\b403\b|not allowed|not available|subscription/i.test(message))
    return new PlanSessionError(403, 'plan_not_eligible', message);
  return new PlanSessionError(502, 'plan_unavailable', message || 'Claude failed');
}

export const planSessionsForTest = {
  copilotUsage,
  fromAnthropic,
  fromChatCompletions,
  toAnthropic,
  toChatCompletions,
  toolAliases,
  claudeError,
  copilotError,
  sessions,
  maxSessions,
  useVendors(fake?: OpenVendor) {
    openVendor = fake ?? vendors;
  },
  useClaudeQuery(fake?: ClaudeQuery) {
    claudeQuery = fake;
  },
  useCopilotClient(fake?: InstanceType<CopilotSdk['CopilotClient']>) {
    copilotClient = fake && Promise.resolve(fake);
  },
};
