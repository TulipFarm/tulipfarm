import { AccessDenied, type HumanActor } from '@tulipfarm/access';
import {
  agentLessonEditSchema,
  agentLessonLimits,
  type agentLessonErrorCodes,
  type AgentLessonsView,
} from './agent-lesson-contracts.ts';
import {
  AgentLessonsUnavailable,
  agentLessonsStore,
  cleanLessonText,
  lessonLeak,
  type AgentLessonBook,
} from './agent-lessons.ts';
import { requireAgentPermission, withHuman } from './saved-policy.ts';
import type { AgentStorage } from './store.ts';

export * from './agent-lesson-contracts.ts';

export class AgentLessonError extends Error {
  readonly status: number;
  readonly code: (typeof agentLessonErrorCodes)[number];
  constructor(code: (typeof agentLessonErrorCodes)[number]) {
    super(code);
    this.code = code;
    this.name = 'AgentLessonError';
    this.status = code === 'not-found' ? 404 : code === 'lesson-private' ? 422 : 503;
  }
}

function view(book: AgentLessonBook): AgentLessonsView {
  return {
    lessons: book.lessons.map(({ id, kind, text, at }) => ({ id, kind, text, confirmedAt: at })),
    suggestions: book.suggestions.map(({ id, area, text, at }) => ({ id, area, text, suggestedAt: at })),
    limits: { lessons: agentLessonLimits.lessons, lessonCharacters: agentLessonLimits.lessonCharacters },
  };
}

export function createAgentLessons(runtime: AgentStorage) {
  async function editable(workspaceId: string, user: string | HumanActor, agentId: string) {
    try {
      await withHuman(runtime, workspaceId, user, 'read', (tx, actor) =>
        requireAgentPermission(tx, actor, agentId, 'edit'),
      );
    } catch (error) {
      if (error instanceof AccessDenied) throw new AgentLessonError('not-found');
      throw error;
    }
    return agentLessonsStore(workspaceId, agentId);
  }
  async function keep<T>(operation: () => Promise<T>) {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof AgentLessonsUnavailable) throw new AgentLessonError('lessons-unavailable');
      throw error;
    }
  }
  const withStore = (
    workspaceId: string,
    user: string | HumanActor,
    agentId: string,
    apply: (store: ReturnType<typeof agentLessonsStore>) => Promise<unknown>,
  ) =>
    keep(async () => {
      const store = await editable(workspaceId, user, agentId);
      await apply(store);
      return view(await store.read());
    });

  return {
    read: (workspaceId: string, user: string | HumanActor, agentId: string) =>
      withStore(workspaceId, user, agentId, async () => {}),
    async edit(workspaceId: string, user: string | HumanActor, agentId: string, lessonId: string, input: unknown) {
      const text = cleanLessonText(agentLessonEditSchema.parse(input).text);
      if (lessonLeak(text)) throw new AgentLessonError('lesson-private');
      return withStore(workspaceId, user, agentId, async store => {
        if (!(await store.edit(lessonId, text))) throw new AgentLessonError('not-found');
      });
    },
    remove: (workspaceId: string, user: string | HumanActor, agentId: string, lessonId: string) =>
      withStore(workspaceId, user, agentId, store => store.remove('lesson', lessonId)),
    clear: (workspaceId: string, user: string | HumanActor, agentId: string) =>
      withStore(workspaceId, user, agentId, store => store.remove('lesson')),
    dismiss: (workspaceId: string, user: string | HumanActor, agentId: string, suggestionId: string) =>
      withStore(workspaceId, user, agentId, store => store.remove('suggestion', suggestionId)),
  };
}
export type AgentLessons = ReturnType<typeof createAgentLessons>;
