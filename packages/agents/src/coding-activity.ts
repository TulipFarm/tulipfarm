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
const totalBytes = 192 * 1024;
const commandOutputBytes = 96 * 1024;
const lineBytes = 4000;
const readChars = 16 * 1024;
const parent = process.ppid;
const checkout = process.cwd() + '/';
let used = 0;
let full = false;
let held = null;
let finished = false;
const commandCalls = new Set();
const clean = text => String(text)
  .replace(/\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\\\\\)/g, '')
  .replace(/\\x1b\\[[0-?]*[ -/]*[@-~]/g, '')
  .replace(/\\r\\n/g, '\\n')
  .split('\\n').map(line => line.slice(line.lastIndexOf('\\r') + 1)).join('\\n')
  .replace(/[\\x00-\\x08\\x0b-\\x1f\\x7f]/g, '')
  .replaceAll(checkout, '')
  .replace(/\\n?<shellId: \\d+ completed with exit code \\d+>$/, '')
  .trimEnd();
const send = (kind, value, fromEnd) => {
  let text = clean(fromEnd ? value.slice(-readChars) : value.slice(0, readChars));
  if (!text.trim() || full) return;
  let line = '';
  for (let max = 3000; ; max = Math.floor(max / 2)) {
    const chars = Array.from(text);
    if (chars.length > max) text = fromEnd ? '…' + chars.slice(chars.length - max).join('') : chars.slice(0, max).join('') + '…';
    line = ${JSON.stringify(codingActivityMarker)} + JSON.stringify({ kind, text }) + '\\n';
    if (Buffer.byteLength(line) <= lineBytes) break;
  }
  if (used + Buffer.byteLength(line) > totalBytes) {
    full = true;
    line = ${JSON.stringify(codingActivityMarker)} + JSON.stringify({ kind: 'note', text: 'The agent is still working. The rest of its live output is not shown.' }) + '\\n';
  }
  used += Buffer.byteLength(line);
  fs.writeSync(1, line);
};
const release = () => {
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
  if ((!command && !failed) || used > commandOutputBytes) return;
  send('output', clean(textOf(content).slice(-readChars)).split('\\n').slice(-12).join('\\n'), true);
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
    else if (event.type === 'tool.execution_complete')
      output(data.toolCallId, (data.result && data.result.content) || (data.error && data.error.message), data.success === false);
    else if (event.type === 'result') finished = true;
  },
  pi: event => {
    if (event.type === 'message_end' && event.message && event.message.role === 'assistant') say(textOf(event.message.content));
    else if (event.type === 'tool_execution_start') tool(event.toolCallId, event.toolName, event.args);
    else if (event.type === 'tool_execution_end') output(event.toolCallId, event.result && event.result.content, event.isError === true);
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
  if (!done) return void setTimeout(step, 250);
  each(parts.join(''));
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
