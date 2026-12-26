import type { ConversationMessage } from './conversation-api';
import { isHiddenTool, progressLabel, toolProblem, type ToolProblem, type Viewer } from './tool-progress.ts';

type Tool = ConversationMessage['tools'][number];
export type ProgressMessage = { id: string; text: string; problem?: ToolProblem };
type Options = Viewer & { working?: boolean };
type Placed = ProgressMessage & { at: number };

const askingTools = new Set(['present.choice', 'bud.preference.ask', 'secrets.request']);

function gotPast(tools: readonly Tool[], index: number) {
  return tools
    .slice(index + 1)
    .some(
      later =>
        later.tool === tools[index]!.tool &&
        !toolProblem(later) &&
        ['completed', 'waiting'].includes(later.activityStatus ?? later.status),
    );
}

function placedMessages(tools: readonly Tool[], { working = false, ...viewer }: Options): Placed[] {
  const messages: Placed[] = [];
  const shown = new Set<string>();
  const shownTools = new Set<string>();
  let narrated = false;
  const add = (id: string, at: number, text: string) => {
    if (shown.has(text)) return;
    shown.add(text);
    messages.push({ id, at, text });
  };
  tools.forEach((tool, at) => {
    const narration = tool.narration?.trim();
    if (narration) {
      narrated = true;
      add(tool.id, at, narration);
      return;
    }
    if (narrated || tool.narration === undefined || isHiddenTool(tool) || shownTools.has(tool.tool)) return;
    if (askingTools.has(tool.tool) || toolProblem(tool, viewer)) return;
    const label = progressLabel(tool);
    if (!label) return;
    shownTools.add(tool.tool);
    add(tool.id, at, label);
  });
  if (working) return messages;
  tools.forEach((tool, index) => {
    if (isHiddenTool(tool)) return;
    const problem = toolProblem(tool, viewer);
    if (!problem || gotPast(tools, index)) return;
    const text = `${problem.label}\n${problem.detail}`;
    if (shown.has(text)) return;
    shown.add(text);
    messages.push({ id: `problem:${tool.id}`, at: tools.length, text, problem });
  });
  return messages;
}

const unplaced = ({ id, text, problem }: Placed): ProgressMessage => ({ id, text, ...(problem && { problem }) });

export function progressMessages(tools: readonly Tool[], options: Options = {}): ProgressMessage[] {
  return placedMessages(tools, options).map(unplaced);
}

export function replyProgress(messages: readonly ConversationMessage[], viewer: Viewer): ProgressMessage[][] {
  const placed: ProgressMessage[][] = messages.map(() => []);
  messages.forEach((message, index) => {
    const working = !!message.turn && ['queued', 'processing'].includes(message.turn.status);
    const progress = placedMessages(message.tools, { ...viewer, working });
    const asked = message.tools.flatMap((tool, at) => (askingTools.has(tool.tool) ? [at] : []));
    const questions = messages.flatMap((later, at) =>
      at > index && later.turnSequence === message.sequence && later.parts.some(part => part.kind === 'request')
        ? [at]
        : [],
    );
    const split = !!message.turn && asked.length === questions.length;
    for (const item of progress) {
      const answered = split ? asked.filter(at => at < item.at).length : 0;
      placed[answered ? questions[answered - 1]! : index]!.push(unplaced(item));
    }
  });
  return placed;
}
