import { z } from 'zod';
import { knowledgeLimits } from '../document-contracts.js';

export const mediaLimits = Object.freeze({
  minimumSide: 32,
  recognitionsPerRevision: 300,
  recognitionsPerFile: 100,
  imageBytes: 8 * 1024 * 1024,
  batchBytes: 24 * 1024 * 1024,
  batchItems: 20,
  renderSide: 1600,
  altBytes: 4096,
  fallbackBytes: 256 * 1024,
});

export const mediaIdSchema = z.string().regex(/^m[0-9]{1,5}$/);
export type MediaId = z.infer<typeof mediaIdSchema>;

const placeholderStart = '\uE000';
const placeholderEnd = '\uE001';
export const placeholderPattern = /\uE000media:(m[0-9]{1,5})\uE001/g;

export function mediaPlaceholder(id: MediaId): string {
  return `${placeholderStart}media:${id}${placeholderEnd}`;
}

export function stripPlaceholderMarkers(text: string): string {
  return text.replace(/[\uE000\uE001]/g, '');
}

export const locationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('passage') }),
  z.strictObject({ kind: z.literal('page'), page: z.number().int().min(1).max(knowledgeLimits.pages) }),
  z.strictObject({ kind: z.literal('slide'), slide: z.number().int().min(1).max(knowledgeLimits.pages) }),
  z.strictObject({
    kind: z.literal('sheet'),
    sheet: z.number().int().min(1).max(knowledgeLimits.pages),
    name: z.string().max(256),
  }),
]);
export type KnowledgeLocation = z.infer<typeof locationSchema>;

export const mediaRefSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('part'), path: z.string().min(1).max(1024) }),
  z.strictObject({ kind: z.literal('pdf-page'), page: z.number().int().min(1).max(knowledgeLimits.pages) }),
  z.strictObject({ kind: z.literal('rtf-picture'), index: z.number().int().min(0).max(100_000) }),
  z.strictObject({ kind: z.literal('file') }),
]);
export type MediaRef = z.infer<typeof mediaRefSchema>;

export const mediaItemSchema = z.strictObject({
  id: mediaIdSchema,
  kind: z.enum(['image', 'page']),
  ref: mediaRefSchema,
  location: locationSchema,
  alt: z.string().refine(value => Buffer.byteLength(value) <= mediaLimits.altBytes),
  fallback: z.string().refine(value => Buffer.byteLength(value) <= mediaLimits.fallbackBytes),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type MediaItem = z.infer<typeof mediaItemSchema>;

export const gapKindSchema = z.enum(['image', 'video', 'audio', 'object', 'other']);
export const gapReasonSchema = z.enum(['unsupported-media', 'recognition-unavailable', 'refused', 'empty', 'limit']);
export const coverageGapSchema = z.strictObject({
  kind: gapKindSchema,
  reason: gapReasonSchema,
  location: locationSchema,
  label: z.string().max(512),
});
export type CoverageGap = z.infer<typeof coverageGapSchema>;

export const segmentSchema = z.strictObject({
  location: locationSchema,
  markdown: z.string(),
});
export type ExtractionSegment = z.infer<typeof segmentSchema>;

export const extractionSchema = z.strictObject({
  engine: z.enum(['text', 'anydoc', 'image']),
  version: z.string(),
  normalization: z.string(),
  pages: z.number().int().min(0).max(knowledgeLimits.pages),
  segments: z
    .array(segmentSchema)
    .min(1)
    .max(knowledgeLimits.pages + 1),
  media: z.array(mediaItemSchema).max(10_000),
  gaps: z.array(coverageGapSchema).max(10_000),
  fallback: z.enum(['unsupported', 'malformed']).optional(),
});
export type KnowledgeExtraction = z.infer<typeof extractionSchema>;

export const recognizableMediaTypeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export type RecognizableMediaType = z.infer<typeof recognizableMediaTypeSchema>;

export const mediaBatchHeaderSchema = z.strictObject({
  kind: z.literal('media'),
  items: z.array(
    z.discriminatedUnion('status', [
      z.strictObject({
        id: mediaIdSchema,
        status: z.literal('ready'),
        mediaType: recognizableMediaTypeSchema,
        width: z.number().int().min(1),
        height: z.number().int().min(1),
        byteLength: z.number().int().min(1).max(mediaLimits.imageBytes),
      }),
      z.strictObject({ id: mediaIdSchema, status: z.literal('too-small') }),
      z.strictObject({ id: mediaIdSchema, status: z.literal('too-large') }),
      z.strictObject({ id: mediaIdSchema, status: z.literal('unsupported') }),
      z.strictObject({ id: mediaIdSchema, status: z.literal('deferred') }),
    ]),
  ),
});
export type MediaBatchHeader = z.infer<typeof mediaBatchHeaderSchema>;

export interface MediaBytes {
  id: MediaId;
  mediaType: RecognizableMediaType;
  width: number;
  height: number;
  bytes: Uint8Array;
}

export type MediaRecognition =
  | { kind: 'recognized'; text: string; description: string }
  | { kind: 'refused' }
  | { kind: 'empty' };

export const mediaRecognitionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('recognized'), text: z.string(), description: z.string() }),
  z.strictObject({ kind: z.literal('refused') }),
  z.strictObject({ kind: z.literal('empty') }),
]);

export interface MediaRecognitionRequest {
  kind: 'image' | 'page';
  mediaType: RecognizableMediaType;
  bytes: Uint8Array;
  width: number;
  height: number;
  alt: string;
  sha256?: string;
  source?: string;
  signal?: AbortSignal;
}

export class MediaRecognitionUnavailable extends Error {
  constructor(message = 'Media recognition is unavailable') {
    super(message);
    this.name = 'MediaRecognitionUnavailable';
  }
}

export class MediaRecognitionFailed extends Error {
  constructor(message = 'Media recognition failed', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MediaRecognitionFailed';
  }
}

export interface MediaRecognizer {
  readonly modelId: string;
  readonly promptVersion: string;
  recognize(request: MediaRecognitionRequest): Promise<MediaRecognition>;
}

export interface MediaRecognitionCache {
  get(key: string): Promise<MediaRecognition | undefined>;
  set(key: string, value: MediaRecognition): Promise<void>;
}

export interface KnowledgeRecognitionOptions {
  recognizer?: MediaRecognizer;
  cache?: MediaRecognitionCache;
  signal?: AbortSignal;
  failedRecognition?: 'throw' | 'count';
  images?: boolean;
  source?: string;
}

export type RecognitionUnit = Omit<MediaRecognitionRequest, 'signal' | 'source'>;

export type RecognitionOutcome =
  | MediaRecognition
  | { kind: 'limit' }
  | { kind: 'recognition-unavailable' }
  | { kind: 'failed' };

export const recognisedLabel = '[Recognised image]';

export function recognitionCacheKey(sha256: string, recognizer: Pick<MediaRecognizer, 'modelId' | 'promptVersion'>) {
  return `${sha256}:${recognizer.modelId}:${recognizer.promptVersion}`;
}
