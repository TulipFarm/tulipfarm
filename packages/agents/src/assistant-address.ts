import { defaultAssistantName } from '@tulipfarm/conversations/bud-contracts';

const greeting = String.raw`(?:hey|hi|hello|ok(?:ay)?|thanks|thank\s+you|please|yes|yeah|yep|no|sure|great|perfect|now|and|then|so)`;
const request = String.raw`(?:please|can|could|would|will|let['’]?s|draft|activate|enable|turn|switch|make|create|add|save|build|show|do(?:n['’]t)?)`;

export function asDefaultAddress(text: string, name: string | undefined): string {
  if (!name || name === defaultAssistantName) return text;
  const called = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, String.raw`\s+`);
  const start = String.raw`(?<=^\s*|[.!?\n]\s*)`;
  return text
    .replace(
      new RegExp(String.raw`(${start}(?:${greeting}[\s,]+)+)${called}(?![\p{L}\p{N}_'’-])`, 'giu'),
      `$1${defaultAssistantName}`,
    )
    .replace(new RegExp(String.raw`${start}${called}(?=\s*[,:]|\s+${request}\b)`, 'giu'), defaultAssistantName);
}

export const asDefaultAddressedTurns = <T extends { role: string; text: string }>(
  turns: readonly T[],
  name: string | undefined,
): T[] => turns.map(turn => (turn.role === 'user' ? { ...turn, text: asDefaultAddress(turn.text, name) } : turn));
