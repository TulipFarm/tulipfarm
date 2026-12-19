import {
  inferWithTools,
  ToolResultImages,
  type ChatImagePart,
  type ToolInferenceContext,
} from '@tulipfarm/agents/inference';
import type { FrameworkCall } from '@tulipfarm/agents/tools';
import {
  mergeSources,
  sourceDependenciesSchema,
  type ConversationResult,
  type SourceDependency,
} from '@tulipfarm/conversations/results';
import { z } from 'zod';
import { publicWebResultSchema } from '@tulipfarm/conversations/public-web';
import { observeChatDetail } from '@tulipfarm/observability';

const toolResultSchema = z.strictObject({
  result: z.unknown(),
  sources: sourceDependenciesSchema,
  rolledBack: z.literal(true).optional(),
  receiptId: z.uuid().optional(),
  images: z.object({ label: z.string(), images: z.array(z.custom<ChatImagePart>()) }).optional(),
});

export async function respondToConversation(
  route: Parameters<typeof inferWithTools>[0],
  messages: Parameters<typeof inferWithTools>[1],
  execute: (call: FrameworkCall, sources: SourceDependency[], activity: string, narration?: string) => Promise<unknown>,
  meter?: Parameters<typeof inferWithTools>[3],
  authorizeSources?: (sources: SourceDependency[]) => Promise<void>,
  _generateTitle = false,
  timeZone: string | null = null,
  tools?: ToolInferenceContext & {
    sources: () => SourceDependency[];
    checkpoint?: (sources: SourceDependency[]) => Promise<void>;
    mcpDerived?: (sources: SourceDependency[]) => Promise<boolean>;
  },
  retainedSources: SourceDependency[] = [],
  sourceMessages?: Parameters<typeof inferWithTools>[1],
): Promise<ConversationResult> {
  const sources: SourceDependency[] = [...retainedSources];
  let widenedWebSearch = false;
  const checkpoint = tools?.checkpoint;
  const summarise = tools?.compactToolResults;
  const mcpDerived = tools?.mcpDerived;
  let derived: { key: string; value: boolean } | undefined;
  const context = tools && {
    ...tools,
    ...(summarise
      ? {
          compactToolResults: async (input: Parameters<typeof summarise>[0]) => {
            sources.push(...tools.sources());
            await observeChatDetail('authorize', async () => authorizeSources?.(mergeSources(sources)));
            return summarise(input);
          },
        }
      : {}),
    ...(checkpoint
      ? {
          beforeRound: async () => {
            sources.push(...tools.sources());
            await checkpoint(mergeSources(sources));
          },
        }
      : {}),
    ...(mcpDerived
      ? {
          webWithheld: async () => {
            sources.push(...tools.sources());
            const current = mergeSources(sources);
            const key = JSON.stringify(current);
            if (derived?.key !== key) {
              const value = await mcpDerived(current).catch(() => undefined);
              if (value === undefined) return false;
              derived = { key, value };
            }
            return derived.value;
          },
        }
      : {}),
  };
  const answer = await inferWithTools(
    route,
    messages,
    async (call, activity, narration) => {
      sources.push(...(tools?.sources() ?? []));
      const output = await execute(call, mergeSources(sources), activity, narration);
      const captured = toolResultSchema.safeParse(output);
      if (captured.success) {
        const web = publicWebResultSchema.safeParse(captured.data.result);
        if (web.success && (web.data.widened || (call.tool === 'web.search' && call.window === 'week')))
          widenedWebSearch = true;
        sources.push(...captured.data.sources);
        const value = captured.data.result;
        const result = captured.data.receiptId
          ? {
              ...(value !== null && typeof value === 'object' && !Array.isArray(value) ? value : { value }),
              toolReceipt: { callId: captured.data.receiptId },
            }
          : value;
        const shown = captured.data.images;
        return shown ? new ToolResultImages(result, shown.label, shown.images) : result;
      }
      sources.push({ kind: 'unavailable' });
      return output;
    },
    async input => {
      sources.push(...(tools?.sources() ?? []));
      await observeChatDetail('authorize', async () => authorizeSources?.(sources));
      return meter ? meter(input) : async () => {};
    },
    false,
    timeZone,
    context,
    sourceMessages,
  );
  const text = widenedWebSearch ? `${answer.text}\n\nSearch coverage was widened to the past seven days.` : answer.text;
  return {
    ...answer,
    ...(answer.layout ? { layout: { ...answer.layout, summary: text } } : {}),
    text,
    sources: mergeSources([...sources, ...(tools?.sources() ?? [])]),
  };
}
