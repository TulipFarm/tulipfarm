import type { WorkspaceInventory } from './workspace-inventory.ts';

const perKind = 8;

const ignored = new Set(
  'the and for with from into that this then than also please can could would should you your our my me i we us a an of to in on at by it its is are be do does did make create add new show list get find use set run all any some one two my what which how when where who why table row field column record item'.split(
    ' ',
  ),
);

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

const modelTalk = /\b(agents?|models?|llms?|workflows?|byok|subscriptions?)\b/i;

function mentionsAvailableModel(
  availableModels: NonNullable<WorkspaceInventory['availableModels']>,
  request: string,
  requestWords: Set<string>,
) {
  const models = Array.isArray(availableModels) ? availableModels : (availableModels.models ?? []);
  return models.some(
    model =>
      (model.name && fit(model.name, request, requestWords) > 0) ||
      (model.id && fit(model.id, request, requestWords) > 0) ||
      (model.vendor && fit(model.vendor, request, requestWords) > 0),
  );
}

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
    ...(inventory.unchecked?.length && {
      unchecked: {
        kinds: inventory.unchecked,
        instruction: `Access to some ${inventory.unchecked.join(' and ')} could not be checked just now, so they are missing from this context and its counts. If the user asks about one you cannot find, say you could not check it right now and to try again shortly. Do not say it does not exist or that access was denied.`,
      },
    }),
    ...(inventory.capabilities ? { capabilities: inventory.capabilities } : {}),
    ...(inventory.availableModels &&
    (modelTalk.test(request) || mentionsAvailableModel(inventory.availableModels, request, requestWords))
      ? { availableModels: inventory.availableModels }
      : {}),
  };
}

export type WorkspaceMatches = ReturnType<typeof matchInventory>;
