import { routeCapabilities, inferenceRouteSchema } from '@tulipfarm/agents/inference';
import { pinTurnImageModels } from '@tulipfarm/agents/image-settings';
import { createRowAttachments } from '@tulipfarm/agents/row-attachments';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { fetchPublicFile } from '@tulipfarm/agents/web-fetch';
import { defaultImageInputLimits, modelImageLimits } from '@tulipfarm/config';
import { createAttachments, type AttachmentBytes } from '@tulipfarm/conversations/attachments';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import type { TurnFiles } from '@tulipfarm/conversations/turn-files';
import type { TaskFileReading } from '@tulipfarm/agents/task-files';
import { createRecognitionCache } from '@tulipfarm/knowledge';
import type { MediaRecognizer } from '@tulipfarm/memory-core/parser/media-contracts';
import { chatReplyModel } from './conversation-model.ts';
import {
  createMediaRecognizer,
  recognitionModel,
  workspaceRecognitionModel,
  type WorkspaceRecognitionModel,
} from './media-recognition.ts';

export const turnRecognitionConcurrency = 4;

const turns = new Map<string, { active: number; waiting: (() => void)[] }>();

function turnLimited(turn: string, recognizer: MediaRecognizer): MediaRecognizer {
  return {
    modelId: recognizer.modelId,
    promptVersion: recognizer.promptVersion,
    async recognize(request) {
      let slot = turns.get(turn);
      if (!slot) turns.set(turn, (slot = { active: 0, waiting: [] }));
      if (slot.active < turnRecognitionConcurrency) slot.active += 1;
      else await new Promise<void>(resolve => slot.waiting.push(resolve));
      try {
        return await recognizer.recognize(request);
      } finally {
        const next = slot.waiting.shift();
        if (next) next();
        else if (!(slot.active -= 1)) turns.delete(turn);
      }
    },
  };
}

export function chatTurnFiles(runtime: ConversationRuntime, objects: { attachments: AttachmentBytes }): TurnFiles {
  const attachments = createAttachments(runtime, objects.attachments);
  const rowFiles = createRowAttachments(runtime, commonCompatibility, objects.attachments);
  return {
    rowFiles,
    family(familyId) {
      const model = chatReplyModel(familyId);
      if (!model) throw new Error('conversation-model-unavailable');
      const route = inferenceRouteSchema.parse(model.route);
      return {
        imageInput: routeCapabilities(route).imageInput,
        maxInputTokens: model.price.maxInputTokens,
        ...modelImageLimits(route.provider, route.model),
      };
    },
    recognition(context) {
      const recognizer = createMediaRecognizer(
        runtime,
        {
          workspaceId: context.workspaceId,
          memberId: context.requester.membershipId,
          flowId: `chat:${context.conversationId}:${context.turnId}`,
        },
        () => recognitionModel(context.model),
      );
      return (
        recognizer && {
          recognizer: turnLimited(`chat:${context.conversationId}:${context.turnId}`, recognizer),
          cache: createRecognitionCache(runtime, context.workspaceId),
        }
      );
    },
    attachments,
    pin: (tx, familyId) => pinTurnImageModels(tx, familyId),
    links: { fetch: fetchPublicFile, keep: attachments.keepLink },
    apiFiles: { keep: attachments.keepCallFile },
  };
}

export function taskFileRecognition(
  runtime: ConversationRuntime,
  model: WorkspaceRecognitionModel = workspaceRecognitionModel(runtime),
): TaskFileReading['recognition'] {
  return async scope => {
    const resolved = await model(scope.workspaceId);
    const recognizer = createMediaRecognizer(
      runtime,
      { workspaceId: scope.workspaceId, memberId: scope.membershipId, flowId: `task:${scope.taskId}` },
      () => resolved,
    );
    const route = resolved && inferenceRouteSchema.parse(resolved.route);
    return {
      recognition: recognizer
        ? {
            recognizer: turnLimited(`task:${scope.taskId}`, recognizer),
            cache: createRecognitionCache(runtime, scope.workspaceId),
          }
        : undefined,
      maxImageBytes: route
        ? modelImageLimits(route.provider, route.model).maxImageBytes
        : defaultImageInputLimits.maxImageBytes,
    };
  };
}
