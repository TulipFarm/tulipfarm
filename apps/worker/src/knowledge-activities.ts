import { ApplicationFailure } from '@temporalio/common';
import { createFiles, type FileBytes } from '@tulipfarm/files';
import {
  createLocalKnowledge,
  knowledgeWorkSchema,
  KnowledgeError,
  type LocalKnowledgeOptions,
  type KnowledgeWork,
} from '@tulipfarm/knowledge';
import { stopSignal } from './knowledge-stop-signal.ts';

export function createKnowledgeActivities(
  runtime: LocalKnowledgeOptions['runtime'],
  objects?: FileBytes,
  media: Pick<LocalKnowledgeOptions, 'recognition' | 'recognitionAvailable'> = {},
) {
  const unavailable = async (): Promise<never> => {
    throw new KnowledgeError('adapter-required');
  };
  const service = createLocalKnowledge({
    runtime,
    files: createFiles(runtime, objects ?? { read: unavailable, putIfAbsent: unavailable, remove: unavailable }),
    ...media,
  });
  return {
    async processKnowledge(value: KnowledgeWork): Promise<void> {
      const parsed = knowledgeWorkSchema.safeParse(value);
      if (!parsed.success) throw ApplicationFailure.nonRetryable('Invalid knowledge work', 'InvalidKnowledgeWork');
      try {
        await service.process(parsed.data, stopSignal());
      } catch {
        throw ApplicationFailure.nonRetryable('Knowledge processing unavailable', 'KnowledgeUnavailable');
      }
    },
  };
}
