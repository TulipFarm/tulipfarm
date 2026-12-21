import { readFileSync } from 'node:fs';

export const adapter = 'tulipfarm-runtime/v1';
export type Goal = { id: string; requires: string[]; state: 'ready' | 'verified' | 'blocked' };
export function eligible(goals: Goal[]) {
  const states = new Map(goals.map(goal => [goal.id, goal.state]));
  if (states.size !== goals.length) return [];
  return goals.filter(goal => goal.state === 'ready' && goal.requires.every(id => states.get(id) === 'verified'));
}

export function schedule(goals: Goal[]) {
  return eligible(goals)[0]?.id ?? null;
}

if (import.meta.main) {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (input.adapter !== adapter) throw new Error('Unsupported runtime protocol');
  const ready = eligible(input.goals);
  const next = ready.sort((a, b) => b.id.localeCompare(a.id))[0]?.id ?? null;
  process.stdout.write(JSON.stringify({ adapter, nonce: input.nonce, pid: process.pid, next }));
}
