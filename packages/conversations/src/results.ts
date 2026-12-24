import { z } from 'zod';
import { sourceDependencySchema, type SourceDependency } from '@tulipfarm/access';
import { modelFamilyIdSchema } from '@tulipfarm/config/model-identifier';
import { modelFallbackReasons } from '@tulipfarm/config/model-fallback';
import { replyRenderInputSchema } from './layout-contracts.ts';
export { sourceDependencySchema, sourceDependenciesSchema, type SourceDependency } from '@tulipfarm/access';
export const conversationResultSchema = z.strictObject({
  text: z.string().max(2097152),
  sources: z.array(sourceDependencySchema).max(1000),
  fallback: modelFamilyIdSchema.optional(),
  fallbackReason: z.enum(modelFallbackReasons).optional(),
  fallbackOwnPlan: z.literal(true).optional(),
  layout: replyRenderInputSchema.optional(),
  layoutFailed: z.literal(true).optional(),
  savingTables: z.array(z.string()).optional(),
});
export type ConversationResult = z.infer<typeof conversationResultSchema>;

export type ReviewCardReference = { kind: 'table' | 'row'; id: string };
export type ReviewCardState = {
  reference: ReviewCardReference;
  status: string;
  summary?: string;
  createsTable?: true;
};

export function reviewCardReference(tool: string, value: unknown): ReviewCardReference | undefined {
  if (!value || typeof value !== 'object' || 'error' in value) return undefined;
  const parsed = z
    .object({
      status: z.string(),
      id: z.string().min(1).optional(),
      draftId: z.string().min(1).optional(),
    })
    .safeParse(value);
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  if (tool === 'tables.propose' && receipt.status === 'pending' && receipt.id) return { kind: 'table', id: receipt.id };
  if (
    /^rows\.(?:(?:create|update)(?:\.batch)?|delete)$/.test(tool) &&
    receipt.status === 'review-required' &&
    receipt.draftId
  )
    return { kind: 'row', id: receipt.draftId };
  return undefined;
}

export function conversationResult(value: string | ConversationResult): ConversationResult {
  return conversationResultSchema.parse(
    typeof value === 'string' ? { text: value, sources: [{ kind: 'unknown' }] } : value,
  );
}

export const tableChangeUpdatePrefix = 'Update: the table change';

export function tableChangeUpdate(statuses: readonly string[]) {
  if (statuses.includes('retrying'))
    return `${tableChangeUpdatePrefix} did not finish on this attempt and will be tried again. Check its card for the latest status.`;
  if (statuses.every(status => status === 'completed')) return `${tableChangeUpdatePrefix} has now finished.`;
  if (statuses.some(status => status === 'completed' || status === 'partial'))
    return `${tableChangeUpdatePrefix} only partly finished. Check its card for details.`;
  if (statuses.includes('failed')) return `${tableChangeUpdatePrefix} failed. Check its card for details.`;
  return `${tableChangeUpdatePrefix} did not finish. Check its card for details.`;
}

export function mergeSources(sources: readonly SourceDependency[]): SourceDependency[] {
  const unique = [...new Map(sources.map(source => [JSON.stringify(source), source])).values()];
  return unique.length <= 1000 ? unique : [{ kind: 'unknown' }];
}
