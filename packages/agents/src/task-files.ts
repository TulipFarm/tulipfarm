import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, type HumanActor } from '@tulipfarm/access';
import { defaultImageInputLimits } from '@tulipfarm/config';
import { FileError } from '@tulipfarm/files';
import {
  googleFailure,
  sha256,
  type FileContent,
  type GoogleFileReader,
} from '@tulipfarm/conversations/file-references';
import { linkNotice, messageLinks, linkFetchConcurrency, type NoticedLink } from '@tulipfarm/conversations/links';
import type { AttachmentBytes } from '@tulipfarm/conversations/attachments';
import { publicFileFailures, type FetchPublicFile, type PublicFile } from '@tulipfarm/conversations/public-web';
import {
  readFailureText,
  readFile,
  readingSource,
  taskFileBlock,
  taskFileContent,
  type AttachmentReader,
  type FileRecognition,
  type ReadFailure,
  type ReadSelection,
  type TaskFileRead,
} from '@tulipfarm/conversations/turn-files';
import type { taskFileReadResultSchema } from './contracts.ts';
import type { TaskFileContent } from './model.ts';
import type { taskSourcesSchema } from './task-contracts.ts';
import { readableRowAttachment, rowAttachmentsInstalled } from './row-attachments.ts';
import { relation, type AgentTransaction } from './store.ts';

type TaskSource = z.infer<typeof taskSourcesSchema>[number];
type FileSource = Extract<TaskSource, { kind: 'attachment' | 'row-attachment' | 'file' | 'google-drive-file' }>;
type Scope = { workspaceId: string; userId: string; membershipId: string; taskId: string };

export type TaskFileReading = {
  attachments?: AttachmentReader | undefined;
  files?: FileContent | undefined;
  google?: GoogleFileReader | undefined;
  rowFiles?:
    | {
        read(
          workspaceId: string,
          userId: string,
          id: string,
        ): Promise<{ filename: string; mediaType: string; size: number; bytes: Uint8Array } | null>;
      }
    | undefined;
  recognition(scope: Scope): Promise<{ recognition: FileRecognition | undefined; maxImageBytes: number }>;
  links?:
    | {
        fetch: FetchPublicFile;
        objects: AttachmentBytes;
        hasRoom: (workspaceId: string, size: number) => Promise<boolean>;
      }
    | undefined;
};

export type TaskInstruction = { sequence: number; text: string };

export type TaskFileStop =
  | { kind: 'unreadable'; name: string; reason: ReadFailure }
  | { kind: 'omitted'; name: string }
  | { kind: 'unsupported' | 'access' | 'source' | 'provider' };

export type TaskReadingFamily = {
  imageInput: boolean;
  maxInputTokens: number;
  imageInputTokens: number;
  maxImageBytes: number;
};

const representation = (mediaType: string): 'text' | 'extracted' =>
  mediaType.startsWith('text/') || ['application/json', 'application/xml'].includes(mediaType) ? 'text' : 'extracted';

async function readSource(
  reading: TaskFileReading,
  scope: Scope,
  source: FileSource,
  options: { imageInput: boolean; maxImageBytes: number; recognition: FileRecognition | undefined },
): Promise<{ read: TaskFileRead; receipt: TaskSource | null } | TaskFileStop> {
  if (source.kind === 'attachment') {
    if (!reading.attachments) return { kind: 'unsupported' };
    const file = await reading.attachments.download(
      scope.workspaceId,
      scope.userId,
      source.conversationId,
      source.attachmentId,
    );
    const result = await readFile(
      { name: file.filename, mediaType: file.mediaType, bytes: file.bytes },
      readingSource(options, `attachment:${source.attachmentId}`),
    );
    return {
      read: {
        origin: 'attachment',
        id: source.attachmentId,
        name: file.filename,
        mediaType: file.mediaType,
        size: file.size,
        reading: result,
      },
      receipt: null,
    };
  }
  if (source.kind === 'row-attachment') {
    const file = await reading.rowFiles?.read(scope.workspaceId, scope.userId, source.attachmentId);
    if (!file) return { kind: 'unsupported' };
    const result = await readFile(
      { name: file.filename, mediaType: file.mediaType, bytes: file.bytes },
      readingSource(options, `row-attachment:${source.attachmentId}`),
    );
    return {
      read: {
        origin: 'attachment',
        id: source.attachmentId,
        name: file.filename,
        mediaType: file.mediaType,
        size: file.size,
        reading: result,
      },
      receipt: null,
    };
  }
  if (source.kind === 'file') {
    if (!reading.files) return { kind: 'unsupported' };
    const file = await reading.files
      .download(scope.workspaceId, scope.userId, source.fileId)
      .catch((error: unknown) => {
        throw error instanceof FileError && error.code === 'integrity' ? new AccessDenied() : error;
      });
    const mediaType = file.mediaType ?? 'application/octet-stream';
    const result = await readFile(
      { name: file.name, mediaType, bytes: file.bytes },
      readingSource(options, `file:${source.fileId}`),
    );
    const read = {
      readAt: new Date().toISOString(),
      sha256: sha256(file.bytes),
      representation: representation(mediaType),
    };
    return {
      read: {
        origin: 'tulipfarm',
        id: source.fileId,
        name: file.name,
        mediaType,
        size: file.bytes.byteLength,
        reading: result,
      },
      receipt: { kind: 'file', fileId: source.fileId, read },
    };
  }
  const google = reading.google;
  if (!google) return { kind: 'unsupported' };
  const { fileId, integrationId, accountId, generation } = source;
  const request = { fileId, expectedIntegration: { integrationId, accountId, generation } };
  let file;
  try {
    file = await (google.fileDocument
      ? google.fileDocument(scope.workspaceId, scope.userId, request)
      : google.fileText(scope.workspaceId, scope.userId, request));
  } catch (error) {
    const failure = googleFailure(error);
    if (!failure) throw error;
    if (failure.kind === 'unreadable')
      return { kind: 'unreadable', name: `Google Drive file ${fileId}`, reason: failure.reason };
    if (failure.cause === 'busy') throw new Error('task-google-file-busy');
    return { kind: failure.cause };
  }
  const result = await readFile(
    { name: file.metadata.name, mediaType: file.contentType, bytes: file.bytes },
    readingSource(options, `google:${fileId}`),
  );
  return {
    read: {
      origin: 'google',
      id: fileId,
      name: file.metadata.name,
      mediaType: file.metadata.mimeType,
      size: file.bytes.byteLength,
      reading: result,
    },
    receipt: {
      ...source,
      read: {
        readAt: new Date().toISOString(),
        sha256: sha256(file.bytes),
        ...(file.metadata.version ? { version: file.metadata.version } : {}),
        ...(file.metadata.modifiedTime ? { modifiedTime: file.metadata.modifiedTime } : {}),
        representation: file.representation === 'export' ? 'export' : representation(file.contentType),
      },
    },
  };
}

const linkDeadlineMs = 25_000;
const keptRecordBytes = 8192;
const keptLinkSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    url: z.string(),
    outcome: z.literal('file'),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    filename: z.string(),
    mediaType: z.string(),
    size: z.number().int().positive(),
    objectKey: z.string(),
  }),
  z.strictObject({ url: z.string(), outcome: z.literal('page') }),
  z.strictObject({ url: z.string(), outcome: z.literal('failed'), reason: z.enum(publicFileFailures) }),
]);
type KeptLink = z.infer<typeof keptLinkSchema>;

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

async function keptLink(objects: AttachmentBytes, key: string): Promise<KeptLink | null> {
  let body: Uint8Array;
  try {
    body = await objects.read(key, keptRecordBytes);
  } catch {
    return null;
  }
  return keptLinkSchema.parse(JSON.parse(Buffer.from(body).toString('utf8')));
}

async function keepLink(objects: AttachmentBytes, key: string, result: PublicFile) {
  let record: KeptLink;
  if (result.kind === 'file') {
    const objectKey = `${key}-${result.sha256}`;
    await objects.putIfAbsent(objectKey, result.bytes);
    record = {
      url: result.url,
      outcome: 'file',
      sha256: result.sha256,
      filename: result.filename,
      mediaType: result.mediaType,
      size: result.bytes.byteLength,
      objectKey,
    };
  } else
    record =
      result.kind === 'page'
        ? { url: result.url, outcome: 'page' }
        : { url: result.url, outcome: 'failed', reason: result.reason };
  const json = Buffer.from(JSON.stringify(keptLinkSchema.parse(record)));
  if (json.byteLength > keptRecordBytes) throw new Error('task-link-record-too-large');
  await objects.putIfAbsent(key, Buffer.concat([json, Buffer.alloc(keptRecordBytes - json.byteLength, ' ')]));
  return (await keptLink(objects, key)) ?? record;
}

async function readLinks(
  links: NonNullable<TaskFileReading['links']>,
  scope: Scope,
  messages: readonly TaskInstruction[],
  options: { imageInput: boolean; maxImageBytes: number; recognition: FileRecognition | undefined },
  withinAllowance: () => boolean,
) {
  const found = messages.map(message => ({ sequence: message.sequence, ...messageLinks(message.text) }));
  const jobs: { sequence: number; url: string }[] = [];
  for (const message of found)
    for (const url of message.read)
      if (!jobs.some(job => job.url === url)) jobs.push({ sequence: message.sequence, url });
  const extra = [...new Set(found.flatMap(message => message.extra))].filter(url => !jobs.some(job => job.url === url));
  const notices: (NoticedLink | undefined)[] = [];
  const files: (TaskFileRead | undefined)[] = [];
  let webOff = false;
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const index = next++;
      const { sequence, url } = jobs[index]!;
      if (!withinAllowance()) {
        notices[index] = { url, outcome: 'failed', reason: 'timed-out' };
        continue;
      }
      const signal = AbortSignal.timeout(linkDeadlineMs);
      const key = `${scope.workspaceId}/task-links/${scope.taskId}/${sequence}-${hash(url)}`;
      let kept = await keptLink(links.objects, key);
      let bytes: Uint8Array | null = null;
      if (!kept) {
        let result: PublicFile = await links.fetch(url, signal).catch(() => ({
          kind: 'failed' as const,
          url,
          reason: 'unavailable' as const,
        }));
        if (result.kind === 'file' && !(await links.hasRoom(scope.workspaceId, result.bytes.byteLength)))
          result = { kind: 'failed', url, reason: 'storage-full' };
        if (result.kind === 'failed' && result.reason === 'web-off') {
          webOff = true;
          notices[index] = { url, outcome: 'failed', reason: result.reason };
          continue;
        }
        kept = await keepLink(links.objects, key, result);
        if (result.kind === 'file' && kept.outcome === 'file' && kept.sha256 === result.sha256) bytes = result.bytes;
      }
      if (kept.outcome !== 'file') {
        notices[index] = kept;
        continue;
      }
      bytes ??= await links.objects.read(kept.objectKey, kept.size, signal);
      if (hash(bytes) !== kept.sha256) throw new Error('task-link-integrity');
      const reading = await readFile(
        { name: kept.filename, mediaType: kept.mediaType, bytes },
        readingSource({ ...options, signal }, `link:${kept.sha256}`),
      );
      notices[index] = { url, outcome: 'file', filename: kept.filename };
      files[index] = {
        origin: 'web',
        id: url,
        name: kept.filename,
        mediaType: kept.mediaType,
        size: kept.size,
        reading,
      };
    }
  };
  await Promise.all(Array.from({ length: Math.min(linkFetchConcurrency, jobs.length) }, worker));
  return {
    files: files.filter(file => file !== undefined),
    notice: linkNotice(
      notices.filter(notice => notice !== undefined),
      extra,
      webOff,
      'the fetched-file block with this url',
    ),
  };
}

export async function readTaskFiles(input: {
  reading: TaskFileReading;
  scope: Scope;
  family: TaskReadingFamily;
  sources: readonly FileSource[];
  instructions: readonly TaskInstruction[];
  uploadable?: readonly string[] | undefined;
  withinAllowance: () => boolean;
}): Promise<{ stop: TaskFileStop } | { content: TaskFileContent | null; receipts: TaskSource[] }> {
  const { reading, scope, family } = input;
  const recognised = await reading.recognition(scope);
  const options = {
    imageInput: family.imageInput,
    maxImageBytes: family.imageInput ? family.maxImageBytes : recognised.maxImageBytes,
    recognition: recognised.recognition,
  };
  const reads: TaskFileRead[] = [];
  const receipts: TaskSource[] = [];
  let uploadOnly = false;
  for (const source of input.sources) {
    if (!input.withinAllowance()) break;
    const result = await readSource(reading, scope, source, options);
    const optional = source.kind === 'row-attachment';
    if ('kind' in result) {
      if (optional) continue;
      return { stop: result };
    }
    if (result.read.reading.kind === 'unreadable') {
      if (optional) continue;
      if (!(source.kind === 'file' && input.uploadable?.includes(source.fileId) && result.read.origin === 'tulipfarm'))
        return { stop: { kind: 'unreadable', name: result.read.name, reason: result.read.reading.reason } };
      uploadOnly = true;
      reads.push(result.read);
      continue;
    }
    reads.push(result.read);
    if (result.receipt) receipts.push(result.receipt);
  }
  const links =
    reading.links && input.instructions.length
      ? await readLinks(reading.links, scope, input.instructions, options, input.withinAllowance)
      : { files: [], notice: '' };
  if (!reads.length && !links.files.length && !links.notice) return { content: null, receipts };
  const notice = [uploadOnly ? uploadOnlyNotice : '', links.notice].filter(Boolean).join('\n\n');
  const { content, omitted } = taskFileContent([...reads, ...links.files], family, notice);
  const skippable = new Set(
    input.sources.flatMap(source => (source.kind === 'row-attachment' ? [source.attachmentId] : [])),
  );
  const named = omitted.find(file => file.origin !== 'web' && !skippable.has(file.id));
  if (named) return { stop: { kind: 'omitted', name: named.name } };
  return { content: [...content], receipts };
}

export const uploadOnlyFile =
  'Its contents could not be read, so do not describe or guess them. It is attached to this run: upload it into a website with browser.upload and its fileId.';
const uploadOnlyNotice =
  'An unreadable file with a file-id is still attached to this run: you cannot read its contents, but you can upload it into a website with browser.upload and that file id.';

export function taskFileStopMessage(stop: Extract<TaskFileStop, { name: string }>): string {
  return stop.kind === 'unreadable'
    ? `The file ${JSON.stringify(stop.name)} could not be read. ${readFailureText(stop.reason)} Remove it or attach a readable copy, then continue the task.`
    : `The file ${JSON.stringify(stop.name)} was not read: the task's other files fill the model's reading budget. Its contents were not read. Remove some files, then continue the task.`;
}

const apiFileSchema = z.strictObject({
  name: z.string(),
  mediaType: z.string(),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  objectKey: z.string(),
  url: z.string().nullable(),
  private: z.boolean(),
});

export const taskFileResultChars = 16_000;

type ApiFileScope = { workspaceId: string; taskId: string };
const apiFileKey = (scope: ApiFileScope, callId: string) => `${scope.workspaceId}/task-api/${scope.taskId}/${callId}`;

export async function keepTaskApiFile(
  links: NonNullable<TaskFileReading['links']>,
  scope: ApiFileScope & { callId: string },
  file: { name: string; mediaType: string; bytes: Uint8Array; url: string; private: boolean },
) {
  if (!(await links.hasRoom(scope.workspaceId, file.bytes.byteLength))) return false;
  const key = apiFileKey(scope, scope.callId);
  const digest = hash(file.bytes);
  const objectKey = `${key}-${digest}`;
  await links.objects.putIfAbsent(objectKey, file.bytes);
  const json = Buffer.from(
    JSON.stringify(
      apiFileSchema.parse({
        name: file.name,
        mediaType: file.mediaType,
        size: file.bytes.byteLength,
        sha256: digest,
        objectKey,
        url: file.private ? null : file.url,
        private: file.private,
      }),
    ),
  );
  if (json.byteLength > keptRecordBytes) throw new Error('task-api-record-too-large');
  await links.objects.putIfAbsent(key, Buffer.concat([json, Buffer.alloc(keptRecordBytes - json.byteLength, ' ')]));
  return true;
}

export async function readTaskApiFile(
  objects: AttachmentBytes | undefined,
  scope: ApiFileScope,
  call: { source: string } & ReadSelection,
  maxChars: number,
): Promise<z.infer<typeof taskFileReadResultSchema>> {
  const notFound = {
    error: 'file-not-found' as const,
    instruction:
      'This task kept no file with that source. Use the source an api.request result of this task names, or the id of a file on a task you work on.',
  };
  if (!objects || !z.uuid().safeParse(call.source).success) return notFound;
  let record: z.infer<typeof apiFileSchema>;
  try {
    const body = await objects.read(apiFileKey(scope, call.source), keptRecordBytes);
    record = apiFileSchema.parse(JSON.parse(Buffer.from(body).toString('utf8')));
  } catch {
    return notFound;
  }
  const bytes = await objects.read(record.objectKey, record.size);
  if (hash(bytes) !== record.sha256) throw new Error('task-api-file-integrity');
  const result = await readFile(
    { name: record.name, mediaType: record.mediaType, bytes },
    { imageInput: false, maxImageBytes: defaultImageInputLimits.maxImageBytes, selection: call },
  );
  const read = {
    origin: 'attachment' as const,
    id: call.source,
    name: record.name,
    mediaType: record.mediaType,
    size: record.size,
    reading: result,
  };
  const shell = { source: call.source, file: '', url: record.url, private: record.private };
  return { ...shell, file: taskFileBlock(read, { imageInputTokens: 0 }, maxChars - JSON.stringify(shell).length) };
}

export async function readTaskRowFile(
  tx: AgentTransaction,
  owner: HumanActor,
  objects: AttachmentBytes | undefined,
  workspaceId: string,
  call: { source: string } & ReadSelection,
  maxChars: number,
): Promise<z.infer<typeof taskFileReadResultSchema> | null> {
  if (!objects || !z.uuid().safeParse(call.source).success || !(await rowAttachmentsInstalled(tx))) return null;
  const at = (
    await tx.client.query<{ table_id: string; row_id: string }>(
      `SELECT table_id,row_id FROM ${relation(tx, 'tf_row_attachments')} WHERE id=$1 AND row_id IS NOT NULL`,
      [call.source],
    )
  ).rows[0];
  if (!at) return null;
  let file;
  try {
    file = await readableRowAttachment(tx, owner, at.table_id, at.row_id, call.source);
  } catch (error) {
    if (error instanceof AccessDenied) return null;
    throw error;
  }
  const bytes = await objects.read(`${workspaceId}/${file.objectKey}`, file.size);
  if (hash(bytes) !== file.sha256) throw new Error('task-row-file-integrity');
  const read = {
    origin: 'attachment' as const,
    id: call.source,
    name: file.filename,
    mediaType: file.mediaType,
    size: file.size,
    reading: await readFile(
      { name: file.filename, mediaType: file.mediaType, bytes },
      { imageInput: false, maxImageBytes: defaultImageInputLimits.maxImageBytes, selection: call },
    ),
  };
  const shell = { source: call.source, file: '', url: null, private: true };
  return { ...shell, file: taskFileBlock(read, { imageInputTokens: 0 }, maxChars - JSON.stringify(shell).length) };
}
