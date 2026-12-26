import type { CoachState } from './coach-contracts.ts';
import { defaultAssistantName } from '@tulipfarm/conversations/bud-contracts';

export const assistant = '\uE000';
const cardTextLimit = 220;

export function withAssistantName(state: CoachState, name = defaultAssistantName): CoachState {
  const visit = (value: unknown): unknown => {
    if (typeof value === 'string') {
      if (!value.includes(assistant)) return value;
      const text = value.replaceAll(assistant, () => name);
      return text.length > cardTextLimit ? `${text.slice(0, cardTextLimit - 1).trimEnd()}…` : text;
    }
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, visit(entry)]));
  };
  return visit(state) as CoachState;
}
