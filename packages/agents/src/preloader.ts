import type { WorkspaceInventory } from './workspace-inventory.ts';

/** Items of each kind the runtime context carries at most; the counts tell the model when to look further. */
const perKind = 8;

const ignored = new Set(
  'the and for with from into that this then than also please can could would should you your our my me i we us a an of to in on at by it its is are be do does did make create add new show list get find use set run all any some one two my what which how when where who why table row field column record item'.split(
    ' ',
  ),
);

/** Lower-case word stems, so "Leads", "lead" and "LEADS" meet. */
export function words(text: string): Set<string> {
  return new Set(
    (
      text
        .normalize('NFKC')
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? []
    )
      .filter(word => !ignored.has(word))
      .map(word =>
        word.length > 4 && word.endsWith('ies')
          ? `${word.slice(0, -3)}y`
          : word.length > 3 && word.endsWith('s') && !word.endsWith('ss')
            ? word.slice(0, -1)
            : word,
      )
      .filter(word => !ignored.has(word) && (word.length > 1 || /\p{N}/u.test(word))),
  );
}

/**
 * How well a name fits the request, from 0 to 1: 1 when the whole name is in the request, otherwise the share of the
 * name's words the request uses. One shared word is enough to be a candidate; the best fits come first.
 */
export function fit(name: string, request: string, requestWords = words(request)): number {
  const trimmed = name.trim().toLowerCase();
  if (trimmed.length > 1 && request.toLowerCase().includes(trimmed)) return 1;
  const own = [...words(name)];
  return own.length ? own.filter(word => requestWords.has(word)).length / own.length : 0;
}

function best<T>(items: readonly T[], text: (item: T) => string, request: string, requestWords: Set<string>) {
  return items
    .map(item => ({ item, score: fit(text(item), request, requestWords) }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, perKind)
    .map(entry => entry.item);
}

const modelTalk =
  /\b(agents?|models?|llms?|workflows?|gpt|claude|gemini|grok|opus|sonnet|haiku|kimi|deepseek|byok|subscriptions?)\b/i;

/**
 * The part of the workspace inventory this request needs: counts of everything, and only the items whose names match
 * what the person wrote. The model finds anything else with the list tools, so a large workspace costs no more to
 * greet than an empty one.
 */
export function matchInventory(inventory: WorkspaceInventory, request: string) {
  const requestWords = words(request);
  const tables = best(inventory.tables, table => table.name, request, requestWords);
  const agents = best(inventory.agents, agent => agent.name, request, requestWords);
  const workflows = best(inventory.workflows, workflow => workflow.name, request, requestWords);
  const skills = best(inventory.skills, skill => skill.name, request, requestWords);
  return {
    counts: {
      tables: inventory.tables.length,
      agents: inventory.agents.length,
      workflows: inventory.workflows.length,
      skills: inventory.skills.length,
    },
    matched: {
      ...(tables.length && { tables }),
      ...(agents.length && { agents }),
      ...(workflows.length && { workflows }),
      ...(skills.length && { skills: skills.map(({ id, name, revision }) => ({ id, name, revision })) }),
    },
    ...(inventory.availableModels && modelTalk.test(request) ? { availableModels: inventory.availableModels } : {}),
  };
}

export type WorkspaceMatches = ReturnType<typeof matchInventory>;
