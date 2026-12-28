import type { agentDefinitionSchema, scopeSchema } from '@tulipfarm/agents/contracts';
import type { InferenceResult } from '@tulipfarm/agents/inference';
import type { AgentModel } from '@tulipfarm/agents/model';
import { parseModelDecision } from '@tulipfarm/agents/model';
import type { z } from 'zod';
import type { CompletionStatus, EvalCase } from './contracts.ts';
import { createEffects, message, type EvalToolCall } from './effects.ts';
import type { DriverTranscript, EvalDriver } from './runner.ts';

type ModelInput = Parameters<AgentModel>[0];
type Decision = ReturnType<typeof parseModelDecision>;

export interface AgentPromptParts {
  [part: string]: unknown;
  results: readonly { call: EvalToolCall; status: string; result: unknown }[];
}

export interface AgentDriverOptions {
  definition: z.infer<typeof agentDefinitionSchema>;
  scope: z.infer<typeof scopeSchema>;
  procedures?: ModelInput['procedures'];
  instructions: string;
  decide(model: string, input: ModelInput, signal?: AbortSignal): Promise<InferenceResult>;
  price(model: string, usage: InferenceResult['usage']): number;
  isRead(call: EvalToolCall): boolean;
  live(call: EvalToolCall): Promise<unknown>;
  liveWrites?: ReadonlySet<string>;
  serializePrompt?(parts: AgentPromptParts): string;
  maxSteps?: number;
}

const historyOf = (evalCase: EvalCase) =>
  [...evalCase.priorTurns, { role: 'user' as const, text: evalCase.message }].map((turn, sequence) => ({
    sequence,
    generation: 0,
    role: turn.role === 'user' ? ('owner' as const) : ('agent' as const),
    text: turn.text,
    sources: [],
    createdAt: new Date(0).toISOString(),
  }));

const callsOf = (decision: Decision): EvalToolCall[] =>
  decision.kind === 'tool'
    ? [decision.call as EvalToolCall]
    : decision.kind === 'tools'
      ? decision.calls.map(item => item.call as EvalToolCall)
      : [];

export function createAgentDriver(options: AgentDriverOptions): EvalDriver {
  const maxSteps = options.maxSteps ?? 12;
  const serializePrompt = options.serializePrompt ?? (parts => JSON.stringify(parts).slice(0, 32000));
  return async ({ evalCase, model, meter, signal }): Promise<DriverTranscript> => {
    const effects = createEffects({
      isRead: options.isRead,
      live: options.live,
      pinnedReads: evalCase.pinnedReads,
      effectOverrides: evalCase.effectOverrides,
      ...(options.liveWrites ? { liveWrites: options.liveWrites } : {}),
    });
    const history = historyOf(evalCase);
    const results: { call: EvalToolCall; status: string; result: unknown }[] = [];
    const rejected: string[] = [];
    const finish = (text: string, status: CompletionStatus | null): DriverTranscript => ({
      text,
      status,
      calls: effects.calls,
    });
    for (let step = 0; step < maxSteps; step++) {
      signal?.throwIfAborted();
      const input: ModelInput = {
        prompt: serializePrompt({
          instructions: options.instructions,
          ...(rejected.length
            ? {
                rejectedSteps: {
                  notice:
                    'Your latest steps could not be used, so the task did not take them. Choose a step that avoids them.',
                  reasons: rejected.slice(-3),
                },
              }
            : {}),
          history,
          results,
          references: [],
          files: [],
          destinations: [],
        }),
        definition: options.definition,
        scope: options.scope,
        ...(options.procedures ? { procedures: options.procedures } : {}),
        task: true,
      };
      meter.request();
      const result = await options.decide(model, input, signal);
      const picoUsd = options.price(model, result.usage);
      meter.usage({
        inputTokens: result.usage.kind === 'known' ? result.usage.input + result.usage.cacheRead : 0,
        outputTokens: result.usage.kind === 'known' ? result.usage.output : 0,
        picoUsd,
      });
      if (result.kind === 'failure') {
        if (result.reason === 'refusal') return finish('', 'refused');
        throw new Error(`The agent's model failed: ${result.reason}`);
      }
      let decision: Decision;
      try {
        decision = parseModelDecision(result.decision, input);
      } catch (error) {
        rejected.push(message(error));
        continue;
      }
      if (decision.kind === 'answer') return finish(decision.text, decision.incomplete ? 'blocked' : null);
      if (decision.kind === 'clarify') return finish(decision.text, 'waiting');
      for (const call of callsOf(decision)) {
        try {
          results.push({ call, status: 'completed', result: await effects.call(call) });
        } catch (error) {
          results.push({ call, status: 'failed', result: { error: message(error) } });
        }
      }
    }
    return finish('The agent did not finish within the eval step limit.', 'blocked');
  };
}
