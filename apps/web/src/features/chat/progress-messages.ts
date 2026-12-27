import type { ConversationMessage } from './conversation-api';
import { isHiddenTool, progressLabel, toolProblem, type ToolProblem, type Viewer } from './tool-progress.ts';

type Tool = ConversationMessage['tools'][number];
export type ProblemMessage = ToolProblem & { id: string };

const askingTools = new Set(['present.choice', 'bud.preference.ask', 'secrets.request']);
const lineLimit = 120;

const fitsLine = (text: string) => text.length <= lineLimit && !text.includes('\n');

function workLabel(tool: Tool) {
  if (askingTools.has(tool.tool) || toolProblem(tool)) return null;
  const narration = tool.narration?.trim();
  if (narration && fitsLine(narration)) return narration;
  return isHiddenTool(tool) ? null : progressLabel(tool);
}

export function currentWork(tools: readonly Tool[]) {
  const running = tools.filter(tool => (tool.activityStatus ?? tool.status) === 'running');
  const label = (from: readonly Tool[]) => from.flatMap(tool => workLabel(tool) ?? []).at(-1);
  return label(running) ?? label(tools) ?? null;
}

export function saidMessages(tools: readonly Tool[]) {
  const shown = new Set<string>();
  return tools.flatMap(tool => {
    const text = tool.said?.trim();
    if (!text || askingTools.has(tool.tool) || shown.has(text)) return [];
    shown.add(text);
    return [{ id: tool.id, text }];
  });
}

const workspaceRead =
  /^(tables|rows|schema|tasks|agents|workflows)\.(list|get|page|read|runs|status|inspect|context|definitions|summarize)$/;

function gotPast(tools: readonly Tool[], index: number) {
  const step = tools[index]!;
  const failedRead = workspaceRead.test(step.tool) && (step.activityStatus ?? step.status) === 'failed';
  return tools
    .slice(index + 1)
    .some(
      later =>
        (failedRead || later.tool === step.tool) &&
        !toolProblem(later) &&
        ['completed', 'waiting'].includes(later.activityStatus ?? later.status),
    );
}

export function problemMessages(tools: readonly Tool[], viewer: Viewer = {}): ProblemMessage[] {
  const shown = new Set<string>();
  return tools.flatMap((tool, index) => {
    const problem = isHiddenTool(tool) ? null : toolProblem(tool, viewer);
    if (!problem || gotPast(tools, index)) return [];
    const text = `${problem.label}\n${problem.detail}`;
    if (shown.has(text)) return [];
    shown.add(text);
    return [{ id: tool.id, ...problem }];
  });
}

export function replyProblems(messages: readonly ConversationMessage[], viewer: Viewer): ProblemMessage[][] {
  const placed: ProblemMessage[][] = messages.map(() => []);
  messages.forEach((message, index) => {
    if (message.turn && ['queued', 'processing'].includes(message.turn.status)) return;
    const lastQuestion = messages.reduce(
      (last, later, at) =>
        at > index && later.turnSequence === message.sequence && later.parts.some(part => part.kind === 'request')
          ? at
          : last,
      index,
    );
    placed[lastQuestion]!.push(...problemMessages(message.tools, viewer));
  });
  return placed;
}
