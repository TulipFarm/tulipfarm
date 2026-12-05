import { createAgentLessonLearning, meteredLessonModel } from '@tulipfarm/agents/agent-lesson-learning';
import { modelEnvironment } from '@tulipfarm/agents/model-environment';
import { catalogEligibility } from '@tulipfarm/evals/workspace';
import { createBackgroundJob } from '@tulipfarm/observability';
import { workspaceSchemaPending } from '@tulipfarm/workspace-storage/runtime';
import { learnedKnowledge } from './conversation-maintenance-activities.ts';

export function createAgentLessonComposition(options: {
  runtime: Parameters<typeof createAgentLessonLearning>[0]['runtime'];
  discover(after: string | null): Promise<string[]>;
}) {
  const environment = modelEnvironment();
  const learning = createAgentLessonLearning({
    runtime: options.runtime,
    model: meteredLessonModel({ runtime: options.runtime, environment, eligible: catalogEligibility(environment) }),
    learned: learnedKnowledge(options.runtime),
  });
  const job = createBackgroundJob('agent-lessons', 120);
  let after: string | null = null;
  let running: Promise<void> | undefined;

  async function sweep() {
    const workspaces = await options.discover(after);
    const failures: unknown[] = [];
    for (const workspaceId of workspaces) {
      try {
        await learning.sweep(workspaceId);
      } catch (error) {
        if (!workspaceSchemaPending(error)) failures.push(error);
      }
      after = workspaceId;
    }
    if (workspaces.length < 10) after = null;
    if (failures.length) throw new AggregateError(failures, 'Agent lessons incomplete');
  }

  function tick() {
    if (running) return;
    running = job
      .run(sweep)
      .catch(() => {})
      .finally(() => {
        running = undefined;
      });
  }
  const timer = setInterval(tick, 120_000);
  timer.unref();
  return {
    async close() {
      clearInterval(timer);
      await running;
      job.close();
    },
  };
}
