import { toolResultReadName } from './reply-context.ts';

export const nonWorkToolNames: ReadonlySet<string> = new Set([toolResultReadName]);

export function isWorkTool(name: string) {
  return !nonWorkToolNames.has(name);
}
