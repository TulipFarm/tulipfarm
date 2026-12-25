import { z } from 'zod';
import type { FastifyBaseLogger } from 'fastify';
import { createFiles, type FileBytes } from '@tulipfarm/files';
import type { chatObjectStore } from '@tulipfarm/workspaces/chat-objects';
import { attachmentLimit } from '@tulipfarm/conversations/attachments';
import { imageGenerationDetails } from '@tulipfarm/conversations/image-outputs';

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const ownedKey = z.string().regex(new RegExp(`^${uuid}/files/${uuid}$`));
const objectKey = z.string().regex(new RegExp(`^${uuid}/(?:files/)?${uuid}$`));
const uploadLength = z.number().int().min(1).max(attachmentLimit);
const storedLength = z
  .number()
  .int()
  .min(1)
  .max(100 * 1024 * 1024);

export function filesObjectAdapter(
  objects: Pick<NonNullable<ReturnType<typeof chatObjectStore>>, 'putIfAbsent' | 'read' | 'remove'> &
    Pick<FileBytes, 'stream'>,
): FileBytes {
  return {
    async *stream(key, maximumBytes, signal) {
      objectKey.parse(key);
      storedLength.parse(maximumBytes);
      if (!objects.stream) throw new Error('Streaming storage unavailable');
      yield* objects.stream(key, maximumBytes, signal);
    },
    async putIfAbsent(key, bytes, signal) {
      ownedKey.parse(key);
      uploadLength.parse(bytes.byteLength);
      await objects.putIfAbsent(key, bytes, signal);
    },
    async read(key, maximumBytes, signal) {
      objectKey.parse(key);
      storedLength.parse(maximumBytes);
      return objects.read(key, maximumBytes, signal);
    },
    async remove(key) {
      objectKey.parse(key);
      await objects.remove(key);
    },
  };
}

export function createFilesService(
  log: FastifyBaseLogger,
  dependencies: {
    runtime: Parameters<typeof createFiles>[0];
    objects: Parameters<typeof filesObjectAdapter>[0];
    quotaBytes?: number | undefined;
  },
) {
  return createFiles(dependencies.runtime, filesObjectAdapter(dependencies.objects), {
    log,
    generation: (tx, actor, _workspaceId, fileId) => imageGenerationDetails(tx, actor, fileId),
    ...(dependencies.quotaBytes === undefined ? {} : { quotaBytes: dependencies.quotaBytes }),
  });
}
