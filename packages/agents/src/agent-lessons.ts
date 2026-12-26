import { z } from 'zod';
import { keepConfiguration } from '@tulipfarm/config/keep';
import {
  createLazyKeepClient,
  keepAgentScope,
  keepEarlierLessonsPath,
  keepLessonsPath,
  type KeepClient,
  type KeepMemoryEntry,
  type KeepMemoryResult,
} from '@tulipfarm/memory-keep';
import { log } from '@tulipfarm/observability';

import {
  agentLessonLimits,
  lessonKinds,
  suggestionAreas,
  type LessonKind,
  type SuggestionArea,
} from './agent-lesson-contracts.ts';

export { agentLessonLimits, lessonKinds, suggestionAreas, type LessonKind, type SuggestionArea };

const isoSchema = z.string().max(40);
const runIdSchema = z.uuid();
const lessonSchema = z.object({
  id: z.string().regex(/^[a-z0-9]{8,16}$/),
  kind: z.enum(lessonKinds),
  text: z.string().min(1).max(agentLessonLimits.lessonCharacters),
  run: runIdSchema.nullable(),
  at: isoSchema,
});
const suggestionSchema = z.object({
  id: z.string().regex(/^[a-z0-9]{8,16}$/),
  area: z.enum(suggestionAreas),
  text: z.string().min(1).max(agentLessonLimits.suggestionCharacters),
  run: runIdSchema.nullable(),
  at: isoSchema,
});
export type AgentLesson = z.infer<typeof lessonSchema>;
export type AgentSuggestion = z.infer<typeof suggestionSchema>;
export type AgentLessonBook = { lessons: AgentLesson[]; suggestions: AgentSuggestion[] };

const metaPattern = /^<!-- (lesson|suggestion) (\{.*\}) -->$/;

export function cleanLessonText(value: string) {
  return value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^#+\s*/, '');
}

function parseEarlierLessons(text: string): AgentLessonBook {
  const book: AgentLessonBook = { lessons: [], suggestions: [] };
  for (const section of text.split(/^## /m).slice(1)) {
    const [idLine = '', metaLine = '', ...body] = section.split('\n');
    const match = metaPattern.exec(metaLine.trim());
    if (!match) continue;
    let meta: unknown;
    try {
      meta = JSON.parse(match[2]!);
    } catch {
      continue;
    }
    const candidate = { ...(meta as object), id: idLine.trim(), text: cleanLessonText(body.join(' ')) };
    if (match[1] === 'lesson') {
      const parsed = lessonSchema.safeParse(candidate);
      if (parsed.success) book.lessons.push(parsed.data);
    } else {
      const parsed = suggestionSchema.safeParse(candidate);
      if (parsed.success) book.suggestions.push(parsed.data);
    }
  }
  return book;
}

const words = (value: string) => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

const newestFirst = <T extends { at: string }>(items: readonly T[]) =>
  [...items].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

export function lessonsForContext(book: AgentLessonBook) {
  const chosen: { text: string }[] = [];
  let used = 0;
  for (const lesson of newestFirst(book.lessons)) {
    if (used + lesson.text.length > agentLessonLimits.contextCharacters) break;
    used += lesson.text.length;
    chosen.push({ text: lesson.text });
  }
  return chosen;
}

const contactOrIdentifier = [
  /[^\s@]+@[^\s@]+\.[^\s@]+/,
  /\bhttps?:\/\//i,
  /\bwww\./i,
  /\b[\w-]+\.(?:com|org|net|io|ai|co|dev|app)\b/i,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /\b[0-9a-f]{16,}\b/i,
  /\d[\d\s,.-]{4,}\d/,
  /\+\d{6,}/,
  /["“”«»]|(?:^|\s)'[^']+'/,
];

const commonNames = new Set(
  'i ok tulipfarm slack google gmail github jira confluence notion markdown json csv pdf api url mcp ai'.split(' '),
);

function distinctiveWords(text: string) {
  const found = new Set<string>();
  for (const sentence of text.split(/(?<=[.!?:;])\s+|\n+/)) {
    const tokens = sentence.match(/[\p{L}\p{N}]+/gu) ?? [];
    tokens.forEach((token, index) => {
      if (/\d/.test(token) || (index > 0 && /^\p{Lu}/u.test(token))) found.add(token.toLowerCase());
    });
  }
  return found;
}

export function lessonLeak(text: string, context: { evidence?: readonly string[]; definition?: string } = {}) {
  if (contactOrIdentifier.some(pattern => pattern.test(text))) return 'identifier';
  if (!context.evidence?.length) return null;
  const allowed = new Set(words(context.definition ?? ''));
  const evidenceWords = new Set(context.evidence.flatMap(item => words(item)));
  const evidenceNames = new Set(context.evidence.flatMap(item => [...distinctiveWords(item)]));
  const lessonNames = distinctiveWords(text);
  for (const word of new Set(words(text))) {
    if (commonNames.has(word) || allowed.has(word)) continue;
    if (evidenceNames.has(word) || (lessonNames.has(word) && evidenceWords.has(word))) return 'private-name';
  }
  return null;
}

export function definitionVocabulary(definition: {
  name: string;
  instructions?: string | undefined;
  tools?: readonly string[] | undefined;
  skills?: readonly unknown[] | undefined;
}) {
  return [
    definition.name,
    definition.instructions ?? '',
    ...(definition.tools ?? []),
    JSON.stringify(definition.skills ?? []),
  ].join('\n');
}

type Dependencies = { readonly client: () => KeepClient | undefined };

function defaults(): Dependencies {
  return { client: createLazyKeepClient(keepConfiguration, 3000) };
}
let dependencies = defaults();

export function configureAgentLessons(options: { client?: KeepClient | undefined }) {
  dependencies = { client: 'client' in options ? () => options.client : dependencies.client };
  return () => {
    dependencies = defaults();
  };
}

export class AgentLessonsUnavailable extends Error {
  constructor() {
    super('agent-lessons-unavailable');
    this.name = 'AgentLessonsUnavailable';
  }
}

function failed(result: Exclude<KeepMemoryResult<unknown>, { status: 'ok' }>, operation: string): never {
  log('warn', 'dependency', 'call_failed', {
    operation: `keep.agent-lessons.${operation}`,
    outcome: result.status,
    ...('code' in result && result.code ? { code: result.code } : {}),
  });
  throw new AgentLessonsUnavailable();
}

type EntryKind = 'lesson' | 'suggestion';
const entryLimits = { lesson: agentLessonLimits.lessons, suggestion: agentLessonLimits.suggestions };

const publicId = (entry: KeepMemoryEntry) => entry.fields.id ?? entry.entryId.slice(-16);
const learnedAt = (entry: KeepMemoryEntry) => entry.fields.at ?? entry.updatedAt ?? '';

function bookOf(entries: readonly KeepMemoryEntry[]): AgentLessonBook {
  const candidates = (kind: EntryKind) =>
    entries
      .filter(entry => entry.kind === kind)
      .map(entry => ({
        ...entry.fields,
        id: publicId(entry),
        text: entry.text,
        run: entry.fields.run ?? null,
        at: learnedAt(entry),
      }));
  return {
    lessons: candidates('lesson').flatMap(item => lessonSchema.safeParse(item).data ?? []),
    suggestions: candidates('suggestion').flatMap(item => suggestionSchema.safeParse(item).data ?? []),
  };
}

export function agentLessonsStore(workspaceId: string, agentId: string) {
  const configured = dependencies.client();
  const scope = keepAgentScope(workspaceId, agentId);
  const file = { scope, path: keepLessonsPath };
  const earlierFile = { scope, path: keepEarlierLessonsPath };

  function keep() {
    if (!configured) throw new AgentLessonsUnavailable();
    return configured;
  }

  async function load() {
    const [listed, earlier] = await Promise.all([keep().listEntries(file), keep().read(earlierFile)]);
    if (listed.status !== 'ok' && listed.status !== 'not_found') failed(listed, 'list');
    if (earlier.status !== 'ok' && earlier.status !== 'not_found') failed(earlier, 'read');
    return {
      entries: listed.status === 'ok' ? listed.value : [],
      earlier:
        earlier.status === 'ok'
          ? { book: parseEarlierLessons(earlier.value.text), revisionId: earlier.value.head.revisionId }
          : null,
    };
  }

  async function removeOldest(keptEntryId?: string) {
    const listed = await keep().listEntries(file);
    if (listed.status !== 'ok') return false;
    const oldest = listed.value
      .filter(entry => entry.entryId !== keptEntryId)
      .sort((a, b) => learnedAt(a).localeCompare(learnedAt(b)))[0];
    if (!oldest) return false;
    const removed = await keep().removeEntries({ ...file, entryIds: [oldest.entryId] });
    return removed.status === 'ok' || removed.status === 'not_found';
  }

  async function makingRoom<T>(write: () => Promise<KeepMemoryResult<T>>, keptEntryId?: string) {
    for (;;) {
      const result = await write();
      const full = result.status === 'rejected' && result.code === 'limit_exceeded';
      if (!full || !(await removeOldest(keptEntryId))) return result;
    }
  }

  async function save(kind: EntryKind, text: string, fields: Record<string, string>, idempotencyKey?: string) {
    const added = await makingRoom(() =>
      keep().addEntry({
        ...file,
        text,
        kind,
        fields,
        keepNewest: entryLimits[kind],
        description: 'Lessons this agent learned from earlier runs',
        idempotencyKey,
      }),
    );
    if (added.status !== 'ok') failed(added, 'add');
  }

  async function moveEarlierLessons() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { entries, earlier } = await load();
      if (!earlier) return entries;
      const saved = new Set(entries.map(publicId));
      const items = [
        ...earlier.book.lessons.map(({ text, ...item }) => ({ type: 'lesson' as const, text, item })),
        ...earlier.book.suggestions.map(({ text, ...item }) => ({ type: 'suggestion' as const, text, item })),
      ]
        .filter(({ item }) => !saved.has(item.id))
        .sort((a, b) => a.item.at.localeCompare(b.item.at));
      for (const { type, text, item } of items) {
        const { run, ...fields } = item;
        await save(type, text, { ...fields, ...(run ? { run } : {}) }, `earlier-lesson:${item.id}:${item.at}`);
      }
      const removed = await keep().delete({ ...earlierFile, expectedRevisionId: earlier.revisionId });
      if (removed.status !== 'ok' && removed.status !== 'not_found' && removed.status !== 'conflict')
        failed(removed, 'delete');
    }
    throw new AgentLessonsUnavailable();
  }

  return {
    async read(): Promise<AgentLessonBook> {
      const { entries, earlier } = await load();
      const book = bookOf(entries);
      const saved = new Set(entries.map(publicId));
      const unsaved = <T extends { id: string }>(items: readonly T[] = []) => items.filter(item => !saved.has(item.id));
      return {
        lessons: newestFirst([...book.lessons, ...unsaved(earlier?.book.lessons)]),
        suggestions: newestFirst([...book.suggestions, ...unsaved(earlier?.book.suggestions)]),
      };
    },

    async add(
      learned: {
        lessons?: readonly { kind: LessonKind; text: string }[];
        suggestions?: readonly { area: SuggestionArea; text: string }[];
      },
      source: { run: string | null; at: string },
    ) {
      await moveEarlierLessons();
      const origin = { at: source.at, ...(source.run ? { run: source.run } : {}) };
      for (const item of learned.lessons ?? []) {
        const text = cleanLessonText(item.text).slice(0, agentLessonLimits.lessonCharacters);
        if (text) await save('lesson', text, { kind: item.kind, ...origin });
      }
      for (const item of learned.suggestions ?? []) {
        const text = cleanLessonText(item.text).slice(0, agentLessonLimits.suggestionCharacters);
        if (text) await save('suggestion', text, { area: item.area, ...origin });
      }
    },

    async edit(id: string, text: string) {
      const entry = (await moveEarlierLessons()).find(item => item.kind === 'lesson' && publicId(item) === id);
      if (!entry) return false;
      const fields = { ...entry.fields, at: new Date().toISOString() };
      const updated = await makingRoom(
        () => keep().updateEntry({ ...file, entryId: entry.entryId, text, fields }),
        entry.entryId,
      );
      if (updated.status === 'not_found') return false;
      if (updated.status !== 'ok') failed(updated, 'edit');
      return true;
    },

    async remove(kind: EntryKind, id?: string) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const entryIds = (await moveEarlierLessons())
          .filter(entry => entry.kind === kind && (id === undefined || publicId(entry) === id))
          .map(entry => entry.entryId);
        if (!entryIds.length) return;
        const removed = await keep().removeEntries({ ...file, entryIds });
        if (removed.status === 'ok') return;
        if (removed.status !== 'not_found') failed(removed, 'remove');
      }
      throw new AgentLessonsUnavailable();
    },
  };
}

export async function readAgentLessonsContext(workspaceId: string, agentId: string) {
  if (!dependencies.client()) return undefined;
  try {
    const lessons = lessonsForContext(await agentLessonsStore(workspaceId, agentId).read());
    return lessons.length ? lessons : undefined;
  } catch (error) {
    if (error instanceof AgentLessonsUnavailable) return undefined;
    throw error;
  }
}
