import { useEffect, useState } from 'react';
import type { ChatDocument } from '@tulipfarm/conversations/rich-content';
import type { StreamProgress } from '@tulipfarm/conversations/events';
import type { SpinnerActivity } from '@tulipfarm/sprout/spinner';
import type { ConversationMessage, SkillReference } from './conversation-api';
import type { CommandState } from './conversation-state';
import type { ConversationStreamSnapshot } from './conversation-stream';
import type { FileReference } from './draft-files';

export type OutgoingMessage = {
  id: string;
  content: ChatDocument;
  references: FileReference[];
  skill: SkillReference | null;
  at: number;
};
type ReplyInput = {
  messages: ConversationMessage[] | undefined;
  outgoing: OutgoingMessage | null;
  command: CommandState;
  stream: ConversationStreamSnapshot;
};

export function currentReply({ messages, outgoing, command, stream }: ReplyInput) {
  const sending =
    (['sending', 'checking', 'uncertain'].includes(command.kind) &&
      'command' in command &&
      command.command.kind === 'send' &&
      command.command.messageId === outgoing?.id) ||
    (command.kind === 'accepted' && command.operation === 'send');
  const pending = outgoing && sending && !messages?.some(message => message.id === outgoing.id) ? outgoing : null;
  const unconfirmed = command.kind === 'checking' || command.kind === 'uncertain';
  const waiting = !!pending && command.kind === 'sending' && !!command.waiting;
  const first = messages?.find(
    message => message.turn && !['completed', 'cancelled', 'blocked'].includes(message.turn.status),
  );
  const replying = first?.turn && ['queued', 'processing'].includes(first.turn.status) ? first : undefined;
  const ahead = first?.turn?.status === 'failed' ? undefined : first;
  const queuedMessages =
    messages?.filter(message => message.turn?.status === 'queued' && ahead && message.sequence > ahead.sequence) ?? [];
  const pendingQueued = !!pending && !!ahead && !unconfirmed;
  const queueLabel =
    ahead?.turn && ['waiting', 'reconciling'].includes(ahead.turn.status) ? 'Queued until you answer above' : 'Queued';
  const turn = replying?.turn;
  const tools = replying?.tools ?? [];
  const preview = turn && stream.previews.get(turn.id);
  const previewText = preview && preview.identity.generation === turn?.generation ? preview.text : '';
  const progressUpdate = turn && stream.progress.get(turn.id);
  const progress = progressUpdate && progressUpdate.generation === turn?.generation ? progressUpdate : undefined;
  const running = tools.find(tool => (tool.activityStatus ?? tool.status) === 'running');
  const stepText =
    previewText && (running || (progress && preview && preview.identity.step < progress.step)) ? previewText : '';
  const layoutState = turn && stream.layouts?.get(turn.id);
  const layoutJson =
    layoutState &&
    layoutState.identity.generation === turn?.generation &&
    (!preview || layoutState.identity.step >= preview.identity.step)
      ? layoutState.text
      : '';
  const live = !!previewText && !layoutJson && turn?.status === 'processing' && progress?.status !== 'done';
  const shown = live || !!stepText;
  const narration =
    shown && !tools.some(tool => (tool.said ?? tool.narration)?.includes(previewText.trim())) ? previewText : '';
  const answerText = shown || layoutJson ? '' : previewText;
  const activity = thinkingOf(running, tools.length > 0, progress);
  const queuedKey = turn?.status === 'queued' ? `${turn.id}:${turn.generation}` : null;
  const stepKey =
    turn?.status === 'processing'
      ? [
          turn.id,
          turn.generation,
          progress?.step,
          progress?.status,
          progress?.toolRounds,
          tools.map(tool => tool.activityStatus ?? tool.status).join(','),
        ].join(':')
      : null;
  const processingKey = stepKey && [stepKey, progress?.seq, previewText.length, layoutJson.length].join(':');
  return {
    pending,
    draftSent: (!!pending && !unconfirmed) || (command.kind === 'sending' && command.command.kind === 'send'),
    turn,
    thinking: (!!pending && !waiting && !pendingQueued && !unconfirmed) || !!replying,
    waiting,
    pendingQueued,
    queuedMessages,
    queueLabel,
    unconfirmed,
    replyAfter: replying && messages ? lastOfTurn(messages, replying.sequence) : null,
    since: replying?.createdAt ?? pending?.at,
    narration,
    answerText,
    layoutJson,
    activity,
    status: progress?.status,
    queuedKey,
    stepKey,
    processingKey,
  };
}

function lastOfTurn(messages: readonly ConversationMessage[], sequence: number) {
  let at = -1;
  messages.forEach((message, index) => {
    if ((message.turnSequence ?? message.sequence) <= sequence) at = index;
  });
  return at;
}

type Activity = { activity: SpinnerActivity; label: string };

function runningActivity(tool: string): Activity {
  return /\.(draft|propose)$/.test(tool)
    ? { activity: 'shaping', label: 'Drafting' }
    : /\.(execute|send|reply|add|create|update|delete|save)$/.test(tool)
      ? { activity: 'connecting', label: 'Working' }
      : { activity: 'searching', label: 'Searching' };
}

function thinkingOf(
  running: ConversationMessage['tools'][number] | undefined,
  hasTools: boolean,
  progress?: Pick<StreamProgress, 'round' | 'status' | 'toolRounds'>,
): Activity {
  switch (progress?.status) {
    case 'thinking':
      return { activity: 'working', label: progress.toolRounds ? 'Planning next step' : 'Thinking' };
    case 'tool':
      return running ? runningActivity(running.tool) : { activity: 'working', label: 'Working' };
    case undefined:
      return running
        ? runningActivity(running.tool)
        : { activity: 'working', label: hasTools || (progress?.round ?? 1) > 1 ? 'Planning next step' : 'Thinking' };
    default:
      return { activity: 'working', label: 'Finishing up' };
  }
}

export function useCurrentReply(input: ReplyInput) {
  const { queuedKey, processingKey, ...reply } = currentReply(input);
  const [stalledKey, setStalledKey] = useState<string | null>(null);
  useEffect(() => {
    if (!queuedKey) return;
    const timer = setTimeout(() => setStalledKey(queuedKey), 60_000);
    return () => {
      clearTimeout(timer);
      setStalledKey(null);
    };
  }, [queuedKey]);
  const [slowKey, setSlowKey] = useState<string | null>(null);
  useEffect(() => {
    if (!processingKey) return;
    const timer = setTimeout(() => setSlowKey(processingKey), 20_000);
    return () => clearTimeout(timer);
  }, [processingKey]);
  return {
    ...reply,
    stalledTurn: queuedKey && stalledKey === queuedKey ? reply.turn : null,
    slowTurn: processingKey && slowKey === processingKey && !reply.answerText && !reply.layoutJson ? reply.turn : null,
  };
}
