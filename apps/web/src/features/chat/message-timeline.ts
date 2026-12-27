import { monsterAvatar, monsterAvatarPresets } from '@tulipfarm/sprout/monster-avatar';
import type { ConversationMessage } from './conversation-api';
import { saidMessages } from './progress-messages';

const budColor = monsterAvatarPresets.find(preset => preset.name === 'Bud')?.config.color;

export const chatColor = (agentId: string | null | undefined) => (agentId ? monsterAvatar(agentId).color : budColor);

const pause = 60 * 60_000;

export function startsRun(createdAt: string, previous: string | undefined) {
  if (!previous) return true;
  const [now, before] = [new Date(createdAt), new Date(previous)];
  return now.toDateString() !== before.toDateString() || now.getTime() - before.getTime() >= pause;
}

export function runTime(createdAt: string, now = new Date()) {
  const date = new Date(createdAt);
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === now.toDateString()) return `Today ${time}`;
  if (date.toDateString() === yesterday.toDateString()) return `Yesterday ${time}`;
  const day = date.toLocaleDateString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
  return `${day} ${time}`;
}

export function messageGap(author: ConversationMessage['author'], previous: ConversationMessage | undefined) {
  if (!previous) return '';
  const last = saidMessages(previous.tools).length ? 'assistant' : previous.author;
  return last === author ? 'mt-1' : 'mt-3';
}
