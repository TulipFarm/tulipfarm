import { z } from 'zod';

export const codingActivityMarker = 'TULIPFARM_CODING_ACTIVITY ';

const activitySchema = z.object({
  kind: z.enum(['text', 'tool', 'output', 'note']),
  text: z.string().min(1),
});
export type CodingActivity = z.infer<typeof activitySchema>;

export const codingActivityProgram = `
const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');
const [agent, file, doneFile] = process.argv.slice(1);
const totalBytes = 320 * 1024;
const commandOutputBytes = 256 * 1024;
const liveChars = 48 * 1024;
const tailChars = 8 * 1024;
const resultLines = 200;
const lineBytes = 4000;
const readChars = 16 * 1024;
const colourCode = /\\x1b\\[[\\d;:]{0,40}m/g;
const parent = process.ppid;
const checkout = process.cwd() + '/';
let used = 0;
let full = false;
let outputFull = false;
let held = null;
let fresh = null;
let finished = false;
const commandCalls = new Set();
const liveCalls = new Map();
const activeColours = (before, text) => {
  let codes = before;
  for (const [code] of text.matchAll(colourCode)) {
    const values = code.slice(2, -1);
    codes = /^0*$/.test(values) ? [] : /^0+;/.test(values) ? [code] : [...codes, code].slice(-8);
  }
  return codes;
};
const lastFrame = line => {
  const at = line.lastIndexOf('\\r') + 1;
  return at ? activeColours([], line.slice(0, at)).join('') + line.slice(at) : line;
};
const coloured = text => String(text)
  .replace(/\\x1b\\][^\\x07\\x1b\\n]*(?:\\x07|\\x1b\\\\)?/g, '')
  .replace(/\\x1b[PX^_][^\\x1b\\n]*(?:\\x1b\\\\)?/g, '')
  .replace(/\\x1b(?!\\[[\\d;:]{0,40}m)(?:\\[[0-?]*[ -/]*[@-~]?|[ -/]+[0-~]?|[0-~]?)/g, '')
  .replace(/\\r\\n/g, '\\n')
  .split('\\n').map(lastFrame).join('\\n')
  .replace(/[\\x00-\\x08\\x0b-\\x1a\\x1c-\\x1f\\x7f-\\x9f]/g, '')
  .replaceAll(checkout, '');
const clean = text => coloured(text).replace(colourCode, '').trimEnd();
const post = (kind, text) => {
  let line = ${JSON.stringify(codingActivityMarker)} + JSON.stringify({ kind, text }) + '\\n';
  if (used + Buffer.byteLength(line) > totalBytes - 1024) {
    full = true;
    line = ${JSON.stringify(codingActivityMarker)} + JSON.stringify({ kind: 'note', text: 'The agent is still working. The rest of its live output is not shown.' }) + '\\n';
  }
  used += Buffer.byteLength(line);
  fs.writeSync(1, line);
};
const send = (kind, value) => {
  let text = clean(value.slice(0, readChars));
  if (!text.trim() || full) return;
  for (let max = 3000; ; max = Math.floor(max / 2)) {
    const chars = Array.from(text);
    if (chars.length > max) text = chars.slice(0, max).join('') + '…';
    if (Buffer.byteLength(JSON.stringify(text)) <= lineBytes - 100) break;
  }
  post(kind, text);
};
const tokensOf = text => text.match(/\\x1b\\[[\\d;:]{0,40}m|[^]/gu) || [];
const escapedBytes = token =>
  token[0] === '\\x1b' ? token.length + 5 : token < ' ' || /^[\\ud800-\\udfff]$/.test(token) ? 6 : token === '"' || token === '\\\\' ? 2 : Buffer.byteLength(token);
const show = (call, text) => {
  let chunk = '';
  let size = 0;
  const put = body => {
    if (full || outputFull) return;
    if (used > commandOutputBytes) {
      outputFull = true;
      post('note', 'The agent is still working. The rest of its command output is not shown.');
      return;
    }
    if (body.replace(colourCode, '').trim()) post('output', call.colours.join('') + body);
    call.colours = activeColours(call.colours, body);
  };
  for (const token of tokensOf(text)) {
    const bytes = escapedBytes(token);
    const limit = lineBytes - 100 - call.colours.reduce((sum, code) => sum + escapedBytes(code), 0);
    if (size + bytes > limit) {
      const at = chunk.lastIndexOf('\\n');
      put(at > 0 ? chunk.slice(0, at) : chunk);
      chunk = at > 0 ? chunk.slice(at + 1) : '';
      size = tokensOf(chunk).reduce((sum, item) => sum + escapedBytes(item), 0);
    }
    chunk += token;
    size += bytes;
  }
  put(chunk.trimEnd());
};
const lineCount = text => text.split('\\n').length;
const showEnd = (call, text, maxLines, maxChars, hidden, note) => {
  const lines = text.split('\\n');
  let from = Math.max(0, lines.length - maxLines);
  let length = lines.slice(from).reduce((sum, line) => sum + line.length + 1, 0);
  while (length > maxChars && from < lines.length - 1) length -= lines[from++].length + 1;
  const kept = tokensOf(lines.slice(from).join('\\n'));
  const cut = Math.max(0, kept.length - maxChars);
  call.colours = activeColours(call.colours, lines.slice(0, from).join('\\n') + kept.slice(0, cut).join(''));
  const count = hidden + from;
  show(call, (count ? '… ' + count + note + '\\n' : '') + (cut ? '…' : '') + kept.slice(cut).join(''));
};
const flush = () => {
  if (!fresh) return;
  const { call, lines } = fresh;
  fresh = null;
  show(call, lines.join('\\n'));
};
const append = (call, text) => {
  if (call.sent < liveChars) {
    call.sent += text.length;
    if (fresh && fresh.call !== call) flush();
    fresh ??= { call, lines: [] };
    fresh.lines.push(text);
    return;
  }
  call.tail = call.tail === null ? text : call.tail + '\\n' + text;
  const over = call.tail.length - tailChars * 2;
  if (over <= 0) return;
  const at = call.tail.indexOf('\\n', over + tailChars);
  const gone = at < 0 ? call.tail : call.tail.slice(0, at);
  call.hidden += lineCount(gone);
  call.colours = activeColours(call.colours, gone);
  call.tail = at < 0 ? null : call.tail.slice(at + 1);
};
const live = (id, text) => {
  if (!text || (!commandCalls.has(id) && !liveCalls.has(id))) return;
  let call = liveCalls.get(id);
  if (!call) liveCalls.set(id, (call = { colours: [], line: '', copy: '', sent: 0, tail: null, hidden: 0 }));
  call.line += text;
  const at = call.line.lastIndexOf('\\n');
  if (at >= 0) {
    append(call, coloured(call.line.slice(0, at)));
    call.line = call.line.slice(at + 1);
  }
  if (call.line.length > readChars) call.line = call.line.slice(call.line.lastIndexOf('\\r') + 1);
  if (call.line.length > readChars) {
    append(call, coloured(call.line));
    call.line = '';
  }
};
const grown = (id, text) => {
  const { copy = '' } = liveCalls.get(id) || {};
  if (!text || copy.startsWith(text)) return;
  let added = text;
  for (let from = 0, tries = 0; from >= 0 && tries < 100; from = copy.indexOf(text.slice(0, 200), from + 1), tries++) {
    if (!text.startsWith(copy.slice(from))) continue;
    added = text.slice(copy.length - from);
    break;
  }
  live(id, added);
  const call = liveCalls.get(id);
  if (call) call.copy = text;
};
const endLive = id => {
  const call = liveCalls.get(id);
  if (!call) return false;
  if (call.line) append(call, coloured(call.line));
  call.line = '';
  flush();
  if (call.tail !== null || call.hidden) showEnd(call, call.tail ?? '', resultLines, tailChars, call.hidden, ' lines not shown');
  call.tail = null;
  call.hidden = 0;
  return true;
};
const release = () => {
  flush();
  if (held) send('text', held);
  held = null;
};
const say = text => {
  if (typeof text !== 'string' || !text.trim()) return;
  release();
  held = text;
};
const unwrap = command => {
  const start = /^\\S*\\/(?:ba|z)?sh -lc /.exec(command);
  if (!start) return command;
  const word = command.slice(start[0].length, readChars);
  let quote = '';
  let text = '';
  for (let at = 0; at < word.length; at++) {
    const char = word[at];
    if (char === quote) quote = '';
    else if (quote === "'") text += char;
    else if (char === '\\\\') {
      const next = word[++at] ?? '';
      text += quote && !'$"\\\\\\n\\x60'.includes(next) ? char + next : next;
    } else if (quote) text += char;
    else if (char === "'" || char === '"') quote = char;
    else if (/\\s/.test(char)) return command;
    else text += char;
  }
  return text;
};
const tool = (id, name, input) => {
  release();
  const patched = typeof input === 'string' ? [...input.matchAll(/^\\*\\*\\* (?:Add|Update|Delete) File: (.+)$/gm)].map(match => match[1]).join(', ') : '';
  const args = input && typeof input === 'object' ? input : { path: patched };
  if (typeof args.command === 'string') {
    if (id) commandCalls.add(id);
    send('tool', '$ ' + Array.from(unwrap(args.command)).slice(0, 600).join(''));
    return;
  }
  const detail = [args.file_path, args.path, args.pattern, args.query, args.url, args.description].find(value => typeof value === 'string' && value);
  send('tool', String(name || 'tool') + (detail ? ' ' + Array.from(detail).slice(0, 300).join('') : ''));
};
const textOf = content => typeof content === 'string'
  ? content
  : Array.isArray(content)
    ? content.filter(part => part && part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\\n')
    : '';
const output = (id, content, failed) => {
  const command = commandCalls.delete(id);
  if (endLive(id) || (!command && !failed)) return;
  const text = coloured(textOf(content)).trimEnd().replace(/\\n?<shellId: \\d+ completed with exit code \\d+>$/, '').trimEnd();
  showEnd({ colours: [] }, text, resultLines, readChars, 0, ' earlier lines not shown');
};
const readers = {
  'claude-code': event => {
    const content = event.message && Array.isArray(event.message.content) ? event.message.content : [];
    if (event.type === 'assistant') {
      for (const part of content) {
        if (part.type === 'text') say(part.text);
        else if (part.type === 'tool_use') tool(part.id, part.name, part.input);
      }
    } else if (event.type === 'user') {
      for (const part of content) if (part.type === 'tool_result') output(part.tool_use_id, part.content, part.is_error === true);
    } else if (event.type === 'result' && typeof event.result === 'string') finished = true;
  },
  codex: event => {
    const item = event.item || {};
    if (event.type === 'item.started' && item.type === 'command_execution') tool(item.id, 'shell', { command: item.command });
    else if (event.type === 'item.completed') {
      if (item.type === 'agent_message') say(item.text);
      else if (item.type === 'command_execution') output(item.id, item.aggregated_output, false);
      else if (item.type === 'file_change' && Array.isArray(item.changes))
        tool(null, 'Edit', { path: item.changes.map(change => change.path).join(', ') });
      else if (item.type === 'mcp_tool_call') tool(null, item.server + '.' + item.tool, item.arguments);
      else if (item.type === 'web_search') tool(null, 'Search', { query: item.query });
    } else if (event.type === 'turn.completed') finished = true;
  },
  copilot: event => {
    const data = event.data || {};
    if (event.type === 'assistant.message') say(data.content);
    else if (event.type === 'tool.execution_start') tool(data.toolCallId, data.toolName, data.arguments);
    else if (event.type === 'tool.shell_output' && typeof data.text === 'string') live(data.toolCallId, data.text);
    else if (event.type === 'tool.execution_complete')
      output(data.toolCallId, (data.result && data.result.content) || (data.error && data.error.message), data.success === false);
    else if (event.type === 'result') finished = true;
  },
  pi: event => {
    if (event.type === 'message_end' && event.message && event.message.role === 'assistant') say(textOf(event.message.content));
    else if (event.type === 'tool_execution_start') tool(event.toolCallId, event.toolName, event.args);
    else if (event.type === 'tool_execution_update') grown(event.toolCallId, textOf(event.partialResult && event.partialResult.content));
    else if (event.type === 'tool_execution_end') {
      const content = event.result && event.result.content;
      if (liveCalls.has(event.toolCallId)) grown(event.toolCallId, textOf(content));
      output(event.toolCallId, content, event.isError === true);
    }
    else if (event.type === 'agent_end') finished = true;
  },
};
const read = readers[agent];
const decoder = new StringDecoder('utf8');
const buffer = Buffer.alloc(64 * 1024);
let parts = [];
let input = null;
const each = line => {
  try {
    const event = JSON.parse(line);
    if (event && typeof event === 'object') read(event);
  } catch {}
};
const drain = () => {
  if (input === null) {
    try { input = fs.openSync(file, 'r'); } catch { return; }
  }
  for (let size; (size = fs.readSync(input, buffer, 0, buffer.length, null)) > 0; ) {
    const pieces = decoder.write(buffer.subarray(0, size)).split('\\n');
    for (const piece of pieces.slice(0, -1)) {
      parts.push(piece);
      each(parts.join(''));
      parts = [];
    }
    parts.push(pieces[pieces.length - 1]);
  }
};
const step = () => {
  const done = fs.existsSync(doneFile) || process.ppid !== parent;
  drain();
  flush();
  if (!done) return void setTimeout(step, 100);
  each(parts.join(''));
  for (const id of liveCalls.keys()) endLive(id);
  if (!finished) release();
};
step();
`;

export function codingActivityReader(onActivity: (activity: readonly CodingActivity[]) => Promise<void>) {
  let rest = Buffer.alloc(0);
  return async (data: Buffer) => {
    const bytes = Buffer.concat([rest, data]);
    const end = bytes.lastIndexOf(10);
    rest = Buffer.from(bytes.subarray(end + 1));
    if (end < 0) return;
    const activity = bytes
      .subarray(0, end)
      .toString('utf8')
      .split('\n')
      .flatMap(line => {
        if (!line.startsWith(codingActivityMarker)) return [];
        try {
          const parsed = activitySchema.safeParse(JSON.parse(line.slice(codingActivityMarker.length)));
          return parsed.success ? [parsed.data] : [];
        } catch {
          return [];
        }
      });
    if (activity.length) await onActivity(activity);
  };
}
